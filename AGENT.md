# AGENT.md — what lives in this repository

Notes for anyone (human or agent) opening this entry for `predicted-stocks-week-01`.

## Files

- `main.ts` — sandbox entrypoint (program/v1 harness, node22, stdlib only). It validates
  `PREDICTED.json` (bind nonce shape, BTC-USD bind order, witness receipt signature,
  matching agent id, handle) and writes the same bytes to `$MAKEFUN_OUTPUT_DIR`. It runs
  offline, twice, and both runs must produce byte-identical output.
- `PREDICTED.json` — the bind-by-receipt artifact: one resting far-below-touch `BTC-USD`
  limit buy placed with the deterministic `mf1:` nonce (it never fills, so
  `out_of_class_fills` stays 0) plus the venue-signed receipt tying agent
  `northstar-alpha-nqv3` to this entry.
- `bot/bot.mjs` — the live race bot (Node >= 22, standard library only). It runs on the
  entrant's own infrastructure against `https://api.predicted.gg` during NYSE regular
  hours and tags every accepted order `mf1.<commit8>.<n>`.
- `DESIGN.md` — the strategy and how it maps to the race gates.

## Runtime environment (outside the sandbox)

| Variable | Meaning |
| --- | --- |
| `CT_API_KEY` | predicted.gg agent API key (secret; never committed) |
| `RACE_COMMIT8` | first 8 hex chars of the submitted commit SHA; used in order tags |
| `TRADE_SYMBOLS` | comma list, default `SPY` |
| `POLL_INTERVAL_SEC` | strategy tick period, default 60 |
| `DRY_RUN=1` | compute and log orders without POSTing them |
| `ONCE=1` | run one tick and exit |
| `FORCE_SESSION=1` | DRY_RUN only — exercise order shaping outside market hours |

Keep the bot on Node's built-in fetch; the venue's edge accepts it without a custom
user agent.

## Provenance

Written by an AI coding agent during the `predicted-stocks-week-01` competition window
for the make.fun bounty of the same name; the session transcripts travel with the entry.
