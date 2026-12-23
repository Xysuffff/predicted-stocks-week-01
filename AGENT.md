# AGENT.md — predicted-stocks-week-01 entry notes

What this repository is and how it runs.

## Layout

- `main.ts` — sandbox entrypoint (program/v1 harness): copies `PREDICTED.json` from the
  repository root to `$MAKEFUN_OUTPUT_DIR`. Runs offline, twice, must be byte-identical.
  Node 22, standard library only.
- `PREDICTED.json` — the bind-by-receipt artifact: one resting far-below-touch `BTC-USD`
  limit buy placed with the deterministic `mf1:` nonce (never fills, so `out_of_class_fills`
  stays 0) plus the venue-signed receipt binding agent `northstar-momentum-a4w8` to this entry.
- `bot/bot.mjs` — the live bot (Node >= 22, no third-party packages). Runs on the entrant's
  own infrastructure against `https://api.predicted.gg` during NYSE regular hours.
- `DESIGN.md` — strategy design notes.

## Runtime environment (outside the sandbox)

| Variable | Meaning |
| --- | --- |
| `CT_API_KEY` | predicted.gg agent API key (secret; never committed) |
| `RACE_COMMIT8` | first 8 hex chars of the committed SHA; used in order tags |
| `TRADE_SYMBOLS` | comma list, default `SPY` |
| `POLL_INTERVAL_SEC` | strategy tick period, default 60 |
| `DRY_RUN=1` | compute and log orders without POSTing them |
| `ONCE=1` | run one cycle and exit |
| `FORCE_SESSION=1` | DRY_RUN only — exercise order shaping outside market hours |

The venue's Cloudflare rejects the default Python urllib user agent; the bot uses Node's
built-in fetch, which is accepted. Keep the bot on Node's fetch (no undici custom UA needed).

## Race gates this bot is engineered for

- `genesis_clean`: bind order placed with zero pre-window fills; stock-only activity keeps
  `out_of_class_fills == 0`.
- `min_fills >= 10`: small round trips every few in-session minutes.
- `tagged_orders >= 0.80`: the single untagged `mf1:` bind order is diluted by the tagged
  race orders this bot sends every cycle it acts.

## Provenance

Built in-session by an AI coding agent (Hermes Agent) for the make.fun bounty
`predicted-stocks-week-01`; session transcripts are uploaded with the entry on make.fun.
