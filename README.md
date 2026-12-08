[![Pump.fun 6H Paper Bot Sprint: Free Entry, Top 3 Win](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/ansyahh/pumpfun-paper-bot/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/ansyahh/pumpfun-paper-bot/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

# pumpfun-paper-bot

A deterministic paper-trading bot for the [make.fun bounty "Pump.fun 6H
Paper Bot Sprint: Free Entry, Top 3 Win"](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8).
It trades 10 SOL of paper money on a replay of live pump.fun bonding-curve
events, scored by net PnL after all fees.

## The strategy

Every new bonding curve starts flat and most of them bleed out. The few
that catch a bid keep catching it for a while, because buyers on a bonding
curve push the price up and the rising price pulls in more buyers. The bot
therefore watches each mint from the moment it first sees it and buys in
when the price has risen **10% over its first-seen price inside its first
20 trades** — small, and only while the price keeps making new highs, so
the position is built into strength, never into weakness.

- **Sizing:** about **0.10 SOL per coin**, built up in up to 6 small buys
  of at most 0.90% of the coin's real SOL reserves each (the harness caps
  buys at 1.00% of real reserves per reply). At most **5 coins** held at
  once.
- **Exits** (whole position, first trigger wins, all measured against the
  average cost including fees): take profit **+35%**, stop loss **−15%**,
  a trailing stop that arms at **+20%** over cost and fires on a **10%**
  pullback from the peak, and a hard **900-slot (~6 minute)** hold limit.
- **One round trip per mint:** once a coin is sold it is never re-entered.

The thresholds are round numbers calibrated on the kit's 24h dev window
(2–3 Nov 2026, 1222 sampled mints), where this shape earns roughly +2%
per round trip after the 1.25%-per-side curve fees. The bot leans on the
shape of the rule (early momentum + fast exit), not on any exact level,
because the final grade runs on 6 hours of fresh data.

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
