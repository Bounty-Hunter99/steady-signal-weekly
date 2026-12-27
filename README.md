# Steady Signal Weekly — a steady prediction-market race bot

[![make.fun · predicted-predictions-week-01](https://make.fun/badge/predicted-predictions-week-01.svg)](https://make.fun/bounty/predicted-predictions-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![rank](https://make.fun/badge/predicted-predictions-week-01/Bounty-Hunter99/steady-signal-weekly/rank.svg)](https://make.fun/bounty/predicted-predictions-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![reward](https://make.fun/badge/predicted-predictions-week-01/Bounty-Hunter99/steady-signal-weekly/reward.svg)](https://make.fun/bounty/predicted-predictions-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)

Entry for the make.fun bounty
[Race a live prediction market bot on predicted.gg for a week](https://make.fun/bounty/predicted-predictions-week-01),
trading live as **Steady Signal Weekly** on predicted.gg.

**One concept: boring on purpose.** The score is annualized MPPM at
gamma = 10 over eight UTC calendar-day splits, which punishes a bad day
far more than it rewards a lucky one. So the bot holds many small
favourite-side positions instead of a few binary bets, caps total
exposure, locks a good day instead of gambling it back, and stops after
a bad one.

## How it trades

- **Universe.** Re-picked once a day: the most-traded open Polymarket favourite-side
  contracts that predicted.gg lists, mid price 0.50–0.88, tight book,
  ending at least 9 days out so nothing resolves mid-race. Favourites are
  preferred — longshots are systematically overpriced, favourites
  underpriced, and a 0.70 contract drifting to 0.73 pays a steady daily
  mark without binary resolution risk.
- **Seeded signal.** 48 hours of half-hour prices are seeded from
  Polymarket's public data API before the first tick, so the trend test
  is live in minute one. A name is held only while it is not falling
  versus its seeded mean; 0.93+ is sold to lock the gain, a breakdown
  below 0.45 or a 5-point fall is exited.
- **Sizing.** 3% of equity per name, 10 names, 30% total exposure cap,
  moved in staged tranches (half the remaining delta per 2-minute cycle)
  so entries and exits are genuine multi-fill rebalances.
- **Daily risk.** +0.6% on the UTC day locks profit: targets cut to a
  third, no new names. −1.2% flattens the book and halts until the next
  UTC day — no revenge sizing. Targets halve in the final 12 hours.
- **Attribution and restart safety.** Every race order carries
  `client_order_id = mf1.<commit8>.<n>`; the counter, day anchor, halt
  flag, picks and price history persist before each order is sent, so a
  restart never reuses an id or forgets a halted day.

## Layout

- `main.ts` — sandbox entrypoint; copies `PREDICTED.json` to `/output`.
- `PREDICTED.json` — bind-by-receipt proof linking this entry to the
  fresh predicted.gg agent (resting far-below-touch limit order).
- `node/bot.mjs` — the live trading bot (Node 22, standard library only).
- `node/bind.mjs` — the bind-by-receipt helper that produced
  `PREDICTED.json`.

## Run it

```sh
cd node
CT_API_KEY=<your-agent-key> RACE_COMMIT8=<commit8> node bot.mjs
```

Keys live only in the local environment, never in this repository. The
grading sandbox runs offline with no secrets; it only reads
`PREDICTED.json`.

MIT licensed; see `LICENSE`.
