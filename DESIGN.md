# Northstar Alpha — design notes

Week-race entry for `predicted-stocks-week-01`: an intraday mean-reversion bot that only
wants steady, low-drawdown daily returns, because the ranking metric is MPPM at risk
aversion gamma = 10. Under that metric, one bad left tail costs more than a week of
modest wins is worth, so every design choice below is downstream of "never be the
biggest loser".

## Signal

- Data: 1-minute bar closes for each configured symbol, pulled from a public chart
  endpoint each tick (predicted.gg serves no quotes of its own).
- A rolling 30-bar window gives a micro-mean and micro-standard-deviation. The tradeable
  event is the latest print sitting `z <= -1.5` standard deviations under that mean — a
  short-lived dislocation, not a trend bet.
- Variance awareness: when the window's coefficient of variation drops under 1.5 bps the
  tape is effectively dead and the z-score is arithmetic noise. The bot stands down
  rather than buying a flat line.

## Round trip

1. **Enter** long with a market buy sized at min(5% of equity, 6% of equity) notional —
   the 5% cap dominates; both exist so a config mistake can never push sizing past the
   half-position level.
2. **Exit** on whichever comes first:
   - z-score mean reversion back to `>= 0`,
   - take-profit at +0.30%,
   - stop-loss at −0.35%,
   - age limit at 60 minutes (turnover hygiene: the race wants fills, not monuments).
3. **Flatten**: the final five minutes of every regular session unwind everything at
   market. The 2026-12-24 half day (13:00 ET close) is special-cased. No position ever
   survives to the next split.

## Race gates this entry is built around

- `tagged_orders >= 0.80`: each accepted order carries `mf1.<commit8>.<n>`; the counter
  is persisted to disk so a restart cannot reuse a number. Only the resting `mf1:` bind
  order goes untagged, and the flow of tagged round trips dilutes it.
- `min_fills >= 10`: mean reversion on 1-minute SPY at a −1.5 z threshold produces a
  small round trip every few in-session minutes.
- `out_of_class_fills == 0`: the bot submits stock orders only; the crypto bind order
  rests far below touch and never fills.
- `pre_window_fills == 0`: respected upstream — the bind order is the agent's first and
  only pre-window activity.

## Operations

- `DRY_RUN=1` shapes and prints every order without POSTing; `FORCE_SESSION=1` (DRY_RUN
  only) pretends the session is open so order shaping can be exercised at any hour.
- `ONCE=1` runs a single tick — used for smoke tests.
- The venue API is reached with Node's built-in fetch (its default user agent is
  accepted; no custom client needed).
