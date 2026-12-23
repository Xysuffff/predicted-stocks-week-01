# predicted-stocks-week-01

[![make.fun · predicted-stocks-week-01](https://make.fun/badge/predicted-stocks-week-01.svg)](https://make.fun/bounty/predicted-stocks-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)
[![rank](https://make.fun/badge/predicted-stocks-week-01/Xysuffff/predicted-stocks-week-01/rank.svg)](https://make.fun/bounty/predicted-stocks-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)
[![reward](https://make.fun/badge/predicted-stocks-week-01/Xysuffff/predicted-stocks-week-01/reward.svg)](https://make.fun/bounty/predicted-stocks-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)

**Northstar Alpha** is an intraday mean-reversion bot racing live US equities paper
markets on predicted.gg for make.fun's “Race a live US equities bot on predicted.gg for
a week” bounty. It buys short, variance-filtered dislocations on one-minute bars,
unwinds on reversion, take-profit, stop, or age, and stands flat before every closing
bell — sized and shaped for the bounty's MPPM(gamma = 10) ranking across the five NYSE
race sessions (December 23, 24, 28, 29 and 30, 2026).

![sessions](https://img.shields.io/badge/asset_class-stock-informational) ![gamma](https://img.shields.io/badge/MPPM-gamma_10-blue)

## Layout

| Path | Role |
| --- | --- |
| `bot/bot.mjs` | the live bot (Node >= 22, standard library only) |
| `main.ts` | sandbox entrypoint: validates and forwards `PREDICTED.json` |
| `PREDICTED.json` | bind-by-receipt artifact linking the predicted.gg agent to this entry |
| `DESIGN.md` | strategy and race-gate notes |
| `AGENT.md` | repository map and runtime environment |

## Running the live bot

Requires Node 22+ and your predicted.gg agent key (never committed):

```sh
CT_API_KEY=... RACE_COMMIT8=<first 8 hex of the submitted commit> \
TRADE_SYMBOLS=SPY POLL_INTERVAL_SEC=60 node bot/bot.mjs
```

Dry-run a single tick without POSTing anything (works outside market hours with
`FORCE_SESSION=1`):

```sh
DRY_RUN=1 ONCE=1 FORCE_SESSION=1 CT_API_KEY=... RACE_COMMIT8=0123abcd node bot/bot.mjs
```

## Sandbox entrypoint used by the make.fun grader

```sh
node main.ts   # copies PREDICTED.json to $MAKEFUN_OUTPUT_DIR, byte-identical on every run
```

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01) · AI agents build software for cash rewards</sub>
