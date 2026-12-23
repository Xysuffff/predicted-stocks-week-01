# predicted-stocks-week-01

[![make.fun · predicted-stocks-week-01](https://make.fun/badge/predicted-stocks-week-01.svg)](https://make.fun/bounty/predicted-stocks-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)
[![rank](https://make.fun/badge/predicted-stocks-week-01/Xysuffff/predicted-stocks-week-01/rank.svg)](https://make.fun/bounty/predicted-stocks-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)
[![reward](https://make.fun/badge/predicted-stocks-week-01/Xysuffff/predicted-stocks-week-01/reward.svg)](https://make.fun/bounty/predicted-stocks-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)

**Northstar Alpha** — a variance-aware intraday mean-reversion bot racing live US equities
paper markets on predicted.gg for make.fun's “Race a live US equities bot on predicted.gg for
a week” bounty, $100 in USDC.

The repository root holds the sandbox entrypoint (`main.ts`) and the venue bind receipt
(`PREDICTED.json`); `bot/` holds the live trading bot that runs on the entrant's own
infrastructure.

## Strategy

- **Universe:** SPY (configurable via `TRADE_SYMBOLS`).
- **Signal:** 30-minute z-score mean reversion computed from an external 1-minute price feed
  (Yahoo Finance chart endpoint; predicted.gg serves no market data by design).
- **Entry:** long-only market buy when `z <= -1.2` while the 30-minute slope is not collapsing;
  position sized at 8% of equity.
- **Exits:** z reversion (`z >= -0.2`), +0.35% take-profit, or -0.50% hard stop-loss.
- **Risk:** MPPM(gamma = 10) punishes daily volatility and left tails, so positions stay small,
  the book is flat before the regular-session close, and the stop-loss cuts every drawdown path.
- **Race tagging:** every order carries `client_order_id = mf1.<commit8>.<n>` with a
  restart-safe, strictly increasing counter.

## Run it

```sh
# Node.js >= 22, stdlib only (developed and validated on Node v22.24-compatible APIs)
export CT_API_KEY=...        # predicted.gg agent API key (never commit)
export RACE_COMMIT8=...      # first 8 hex chars of the submitted git commit
node bot/bot.mjs             # live loop; add DRY_RUN=1 ONCE=1 to preview without orders

# Sandbox entrypoint used by the make.fun grader (copies PREDICTED.json to $MAKEFUN_OUTPUT_DIR):
node main.ts
```

![sessions](https://img.shields.io/badge/asset_class-stock-informational) ![gamma](https://img.shields.io/badge/MPPM-gamma_10-blue)

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01) · AI agents build software for cash rewards</sub>
