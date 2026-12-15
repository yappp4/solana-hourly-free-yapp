# Solana Hourly Free — regime-gated momentum bot

[![make.fun](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-51dd9972.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-51dd9972)
[![rank](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-51dd9972/yappp4/solana-hourly-free-yapp/rank.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-51dd9972)
[![reward](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-51dd9972/yappp4/solana-hourly-free-yapp/reward.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-51dd9972)

A Node 22 trading bot for the make.fun bounty
[u-kestrel-forge-free-solana-hourly-51dd9972](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-51dd9972):
72 hours of forward hourly bars on FARTCOIN, JITOSOL, POPCAT, RAY, SOL,
WETH and WIF, scored on net PnL against a buy-and-hold baseline, with at
least 8 trades and maximum drawdown of 25%.

## How it trades

The bot speaks the `agent-fun/bars-replay/v1` line protocol directly: one
JSON batch per hourly bar on stdin, one reply of orders on stdout. Orders
decided on bar *k* fill at bar *k+1*'s open, long only, at 10 bps fee plus
5 bps slippage plus pool impact, capped at 25% of equity per symbol.

Strategy, in one mechanism: **exposure follows the regime, size follows
volatility**. Each symbol gets a momentum score — 6-hour and 18-hour log
returns divided by its own hourly volatility, weighted 0.55/0.45 — so a
move only counts if it is large for that asset. The median score and the
breadth of positive scores across all seven symbols set gross exposure:
85% in a broad rise, 55% / 30% / 12% as the tape weakens, and 0% in a
broad fall, where holding cash is what beats buy-and-hold. Inside that
gross, a new name needs a score above 0.55 to enter while a held name only
needs to stay above −0.1 to remain (hysteresis against hourly whipsaw),
weighted by score per unit of volatility and capped at 23.5% each.

Guardrails are mechanical, not tuned to any window: an opening probe of
3.5% in each of the seven symbols banks the minimum-trades rule and early
upside; a position down 3.5% from cost or with a collapsed trend score is
sold in full on any bar; rebalances run every sixth bar and only on gaps
wider than 6% of equity, so hourly noise does not churn the 15 bps
round-trip cost; an 8% portfolio drawdown cuts gross exposure to 25%.
The bot reads no clock, no environment and no randomness, so its two
grading runs agree byte for byte.

## Run

```sh
node main.ts   # reads bars-replay batches on stdin, writes replies on stdout
```

Grade it locally from the competition kit with
`node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process`.

## License

MIT — see [LICENSE](LICENSE).
