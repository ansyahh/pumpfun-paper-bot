[![Pump.fun 6H Paper Bot Sprint: Free Entry, Top 3 Win](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/ansyahh/pumpfun-paper-bot/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/ansyahh/pumpfun-paper-bot/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

# pumpfun-paper-bot

A deterministic paper-trading bot for the [make.fun bounty "Pump.fun 6H
Paper Bot Sprint: Free Entry, Top 3 Win"](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8).
It trades 10 SOL of paper money on a replay of live pump.fun bonding-curve
events, scored by net PnL after all fees.

## The strategy

Most new bonding curves spike on a burst of early buying and then give
some of it back. Chasing the spike itself is a losing trade here — the
fill lands two slots after the decision, the price has already run, and
the coin usually retraces straight through the entry. So this bot does
the opposite: it watches each mint from the moment it first sees it,
waits for a small peak (at least **+8%** over the first-seen price), and
only buys the shallow pullback that follows — **1–6% below that peak**,
while the coin is still at least **+5%** above where it started and
buying has visibly resumed (the price ticked up twice in a row and at
least 3 of the last 5 trades were buys).

- **Sizing:** one buy per coin, at most **0.90% of the coin's real SOL
  reserves** (the harness caps buys at 1.00% of real reserves per reply),
  and never more than **0.10 SOL**. No adds: a second buy would only
  lift the average cost. At most **5 coins** held at once.
- **Slippage:** buys are refused when they would fill more than **1%**
  worse than the decision price, so the bot never chases a coin that ran
  away in the two slots of latency. Sells keep a wider 5%.
- **Exits** (whole position, first trigger wins, all measured against the
  average cost including fees): take profit **+25%**, stop loss **−10%**,
  a trailing stop that arms at **+12%** over cost and fires on a **5%**
  pullback from the peak, and a hard **600-slot (~4 minute)** hold limit.
- **One round trip per mint:** once a coin is sold it is never re-entered.

The shape was picked by replaying the kit's 24h dev window (2–3 Nov
2026, 1222 sampled mints) through a bit-exact replica of the harness's
own fill engine, sweeping entry shapes and exit levels. Straight
momentum chasing loses about 7.5% per round trip after fees on that
window; the pullback shape loses about 0.7% per round trip there — its
gross edge before the 1.25%-per-side curve fees is positive (+1.5% per
round trip with fees removed). The
thresholds are round numbers, not tuned to a decimal, because the final
grade runs on 6 hours of fresh data.

## Determinism

The harness runs the entry twice and the two action logs must match byte
for byte. `main.ts` therefore never reads the clock, the environment, or
`Math.random`. Every decision is a pure function of the harness messages
in arrival order, and prices are compared as exact integer ratios
(virtual SOL reserves over virtual token reserves) with `BigInt`
cross-multiplication, so no floating-point drift can disagree either.

## The program

`main.ts` speaks the `agent-fun/replay/v2` protocol (newline-delimited
JSON on stdin/stdout): `hello`, one `batch` per slot, then `done`. It
answers every batch with exactly one reply line, even when it sends no
orders, and writes diagnostics to stderr only. It runs on Node 22 with
zero dependencies:

```
node main.ts
```

It keeps all state in memory, keyed by mint: first-seen price, latest
reserves, trade count, entry price/slot, adds so far, and peak price
since entry. Positions and cash are taken from the `account` the harness
sends with each batch; fills update the bot's own cost ledger.
