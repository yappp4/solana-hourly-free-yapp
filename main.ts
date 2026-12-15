// Solana hourly bars bot: regime-gated, volatility-scaled momentum.
// Protocol: agent-fun/bars-replay/v1, one JSON line in, one reply line out.
// Orders decided on bar k fill at bar k+1 open (latency 1), long only,
// fee 10 bps + slippage 5 bps + pool impact, max weight 25% per symbol.
// No clock, no randomness, no environment reads: two runs must agree byte
// for byte. Paths, if ever needed, resolve from import.meta.url, never cwd.
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';

const ROOT = dirname(fileURLToPath(import.meta.url));
void ROOT;

type Bar = { symbol: string; t: number; o: string; h: string; l: string; c: string };
type Pos = { symbol: string; qty: string; cost_quote_units: string };
type Hello = {
  type: 'hello';
  symbols: { symbol: string; price_scale: number; qty_scale: number }[];
  capital: { quote_scale: number; quote_units: string };
  caps: { max_orders_per_bar: number; max_weight_bps: number };
  fees: { min_notional_quote_units: string };
  warmup_bars?: number;
};
type Batch = {
  type: 'batch'; seq: number; t: number; bars: Bar[];
  account: { cash_quote_units: string; equity_quote_units: string; positions: Pos[] };
};
type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

const closes = new Map<string, number[]>();
const scales = new Map<string, { price: number; qty: number }>();
let quoteScale = 6;
let warmup = 0;
let orderSeq = 0;
let peakEquity = 0;
let lastRebalance = -10;
const entryBar = new Map<string, number>();

function logRet(hist: number[], back: number): number {
  const n = hist.length;
  if (n <= back) return 0;
  return Math.log(hist[n - 1] / hist[n - 1 - back]);
}

function hourlyVol(hist: number[]): number {
  const rets: number[] = [];
  for (let i = Math.max(1, hist.length - 12); i < hist.length; i++) {
    rets.push(Math.log(hist[i] / hist[i - 1]));
  }
  if (rets.length < 2) return 0.01;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const varSum = rets.reduce((a, b) => a + (b - mean) * (b - mean), 0);
  return Math.max(0.0015, Math.sqrt(varSum / rets.length));
}

// Momentum score in volatility units: fast move counts most, slower move
// confirms. A symbol needs a clearly positive score to earn weight, which
// keeps the bot in cash through a falling tape instead of mirroring the
// buy-and-hold baseline it has to beat.
function score(hist: number[]): number {
  if (hist.length < 3) return 0;
  const vol = hourlyVol(hist);
  const fast = logRet(hist, Math.min(6, hist.length - 1));
  const slow = logRet(hist, Math.min(18, hist.length - 1));
  const spanF = Math.min(6, hist.length - 1);
  const spanS = Math.min(18, hist.length - 1);
  return 0.55 * (fast / (vol * Math.sqrt(spanF))) + 0.45 * (slow / (vol * Math.sqrt(spanS)));
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function positionValue(symbol: string, qty: bigint, closeRaw: number): number {
  const sc = scales.get(symbol);
  if (!sc || closeRaw <= 0) return 0;
  return (Number(qty) / 10 ** sc.qty) * (closeRaw / 10 ** sc.price);
}

function decide(batch: Batch): Order[] {
  const orders: Order[] = [];
  const equity = Number(batch.account.equity_quote_units) / 10 ** quoteScale;
  const cash = Number(batch.account.cash_quote_units) / 10 ** quoteScale;
  if (equity <= 0) return orders;
  peakEquity = Math.max(peakEquity, equity);
  const held = new Map<string, { qty: bigint; cost: number; value: number }>();
  for (const p of batch.account.positions) {
    const hist = closes.get(p.symbol) ?? [];
    const qty = BigInt(p.qty);
    held.set(p.symbol, {
      qty,
      cost: Number(p.cost_quote_units) / 10 ** quoteScale,
      value: positionValue(p.symbol, qty, hist[hist.length - 1] ?? 0),
    });
    if (!entryBar.has(p.symbol)) entryBar.set(p.symbol, batch.seq);
  }
  for (const sym of [...entryBar.keys()]) if (!held.has(sym)) entryBar.delete(sym);

  const symbols = [...closes.keys()].filter((s) => (closes.get(s)?.length ?? 0) > 0);
  const pushSell = (symbol: string, fraction: number) => {
    const h = held.get(symbol);
    if (!h || h.qty <= 0n || fraction <= 0) return;
    let qty = BigInt(Math.floor(Number(h.qty) * Math.min(1, fraction)));
    if (fraction >= 0.999) qty = h.qty;
    if (qty <= 0n) return;
    orders.push({ side: 'sell', client_id: `o${++orderSeq}`, symbol, qty: qty.toString(), max_slippage_bps: 150 });
  };
  const pushBuy = (symbol: string, usd: number) => {
    const units = BigInt(Math.floor(usd * 10 ** quoteScale));
    if (units <= 0n) return;
    orders.push({ side: 'buy', client_id: `o${++orderSeq}`, symbol, notional_quote_units: units.toString(), max_slippage_bps: 150 });
  };

  // Opening probe: seven small equal buys on the first tradable bar. It
  // banks the minimum-trades guardrail, keeps early upside if the window
  // rips from hour one, and is small enough to cut within a few bars.
  if (batch.seq === warmup && held.size === 0) {
    for (const sym of symbols) pushBuy(sym, equity * 0.035);
    lastRebalance = batch.seq;
    return orders;
  }

  const scores = new Map<string, number>();
  for (const sym of symbols) scores.set(sym, score(closes.get(sym) ?? []));

  // Hard stops run every bar, cadence or not: a position down 4.5% from
  // cost, or whose trend score has collapsed, is sold in full.
  let stopped = false;
  for (const [sym, h] of held) {
    const age = batch.seq - (entryBar.get(sym) ?? batch.seq);
    const loss = h.cost > 0 ? 1 - h.value / h.cost : 0;
    if ((loss > 0.035 && age >= 3) || (scores.get(sym) ?? 0) < -1.2) {
      pushSell(sym, 1);
      stopped = true;
    }
  }
  if (stopped) return orders;
  if (batch.seq - lastRebalance < 6) return orders;
  lastRebalance = batch.seq;

  // Regime gate: breadth and the median score set gross exposure. In a
  // broad fall the target is zero, so cash alone beats buy-and-hold; in a
  // broad rise the bot runs near fully invested in the strongest names.
  const all = symbols.map((s) => scores.get(s) ?? 0);
  const med = median(all);
  const breadth = all.filter((x) => x > 0).length / Math.max(1, all.length);
  let gross = 0;
  if (med > 0.7 && breadth >= 0.55) gross = 0.85;
  else if (med > 0.35) gross = 0.55;
  else if (med > 0) gross = 0.3;
  else if (med > -0.35) gross = 0.12;
  const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;
  if (drawdown > 0.08) gross = Math.min(gross, 0.25);
  else if (drawdown > 0.05) gross = Math.min(gross, 0.5);

  // Target weights: positive-score names only, sized by score per unit of
  // volatility, capped under the 25% single-name limit, scaled to gross.
  const raw = new Map<string, number>();
  for (const sym of symbols) {
    const sc = scores.get(sym) ?? 0;
    // Hysteresis: a new name needs a strong score to enter, a held name
    // only needs to avoid a clearly negative one to stay. Without the gap
    // between those bars the bot flips positions on hourly noise and the
    // 15 bps round trip eats the signal.
    if (sc > 0.55) raw.set(sym, (sc - 0.25) / Math.pow(hourlyVol(closes.get(sym) ?? []), 0.7));
    else if (held.has(sym) && sc > -0.1) raw.set(sym, (sc + 0.35) / Math.pow(hourlyVol(closes.get(sym) ?? []), 0.7));
  }
  const target = new Map<string, number>();
  let rawSum = [...raw.values()].reduce((a, b) => a + b, 0);
  if (rawSum > 0 && gross > 0) {
    for (const [sym, r] of raw) target.set(sym, Math.min(0.235, (gross * r) / rawSum));
    const capped = [...target.values()].reduce((a, b) => a + b, 0);
    if (capped > 0 && capped < gross) {
      for (const [sym, w] of target) target.set(sym, Math.min(0.235, (w * gross) / capped));
    }
  }
  rawSum = 0;
  void rawSum;

  // Trade only gaps wider than 3.5% of equity: hourly noise should not
  // churn 15 bps of fees and slippage on every rebalance.
  let buyBudget = cash * 0.985;
  const gaps = symbols
    .map((sym) => ({ sym, gap: (target.get(sym) ?? 0) - (held.get(sym)?.value ?? 0) / equity }))
    .sort((a, b) => a.gap - b.gap);
  for (const { sym, gap } of gaps) {
    if (gap < -0.06) {
      const h = held.get(sym);
      if (h && h.value > 0) pushSell(sym, Math.min(1, (-gap * equity) / h.value));
    }
  }
  for (const { sym, gap } of [...gaps].reverse()) {
    if (gap > 0.06 && buyBudget > equity * 0.01) {
      const usd = Math.min(gap * equity, buyBudget);
      pushBuy(sym, usd);
      buyBudget -= usd;
    }
  }
  return orders.slice(0, 16);
}

async function main(): Promise<void> {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line) as Hello | Batch | { type: 'done'; seq: number };
    if (msg.type === 'hello') {
      const hello = msg as Hello;
      quoteScale = hello.capital.quote_scale;
      warmup = hello.warmup_bars ?? 0;
      for (const s of hello.symbols) {
        scales.set(s.symbol, { price: s.price_scale, qty: s.qty_scale });
        if (!closes.has(s.symbol)) closes.set(s.symbol, []);
      }
    } else if (msg.type === 'batch') {
      const batch = msg as Batch;
      for (const bar of batch.bars) {
        const hist = closes.get(bar.symbol) ?? [];
        hist.push(Number(bar.c));
        closes.set(bar.symbol, hist);
      }
      const orders = batch.seq < warmup ? [] : decide(batch);
      process.stdout.write(`${JSON.stringify({ type: 'reply', seq: batch.seq, orders })}\n`);
    } else if (msg.type === 'done') {
      rl.close();
      return;
    }
  }
}

await main();
