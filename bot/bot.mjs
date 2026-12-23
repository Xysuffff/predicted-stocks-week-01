// Northstar Alpha — week-long stock race bot for predicted.gg (bounty: predicted-stocks-week-01).
//
// Strategy shape: short-horizon intraday mean reversion on 1-minute bars. When a liquid
// large-cap ETF/stock prints a z-scored dislocation below its recent micro-mean, the bot
// takes a small long position and unwinds it when price reverts, hits a take-profit, trips
// a stop, or ages out. Everything is flat before each session close, including the half
// day on 2026-12-24, so daily splits never carry overnight risk into the MPPM(gamma=10) score.
//
// Every order this bot accepts carries the repo-to-tape tag "mf1.<commit8>.<n>", with n
// drawn from a persistent counter so restarts never reuse a number.
//
// Runtime: Node >= 22, standard library only. Live on the entrant's own infrastructure
// against https://api.predicted.gg. predicted.gg itself serves no market data, so bar
// history comes from a public chart endpoint.
//
// Environment:
//   CT_API_KEY          (required) predicted.gg agent API key
//   RACE_COMMIT8        (required) first 8 hex chars of the submitted commit SHA
//   TRADE_SYMBOLS       comma list, default "SPY"
//   POLL_INTERVAL_SEC   tick period, default 60
//   MAX_POSITION_FRAC   per-symbol equity fraction cap, default 0.05
//   ENTRY_Z             dislocation threshold to enter, default -1.5
//   EXIT_Z              z-score that unwinds the position, default 0
//   TAKE_PROFIT_FRAC    gain that closes the round trip, default 0.0030
//   STOP_LOSS_FRAC      loss that cuts the position, default 0.0035
//   MAX_HOLD_MIN        age after which a position is unwound anyway, default 60
//   DRY_RUN=1           shape and log orders, POST nothing
//   FORCE_SESSION=1     DRY_RUN only — exercise order shaping outside market hours
//   ONCE=1              run one tick and exit
//   RACE_SEQ_FILE       override for the persistent order-counter file

import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const API_BASE = (process.env.PREDICTED_API_URL ?? process.env.CT_API_URL ?? 'https://api.predicted.gg')
  .trim()
  .replace(/\/+$/, '');
const ASSET_CLASS = 'stock';
const TIF = 'day';

// December race week is entirely EST (UTC-5); the US DST switch is in March, outside the window.
const ET_OFFSET_MIN = 300;
// NYSE regular session: 09:30–16:00 ET. Thursday 2026-12-24 closes at 13:00 ET.
const HALF_DAY_EARLY_CLOSE_MIN = 13 * 60;

function fail(msg) {
  console.error(`[fatal] ${msg}`);
  process.exit(1);
}

function numEnv(name, dflt, lo, hi) {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return dflt;
  const v = Number(raw);
  if (!Number.isFinite(v) || v < lo || v > hi) {
    return fail(`${name} must be a number in [${lo}, ${hi}], got ${raw}`);
  }
  return v;
}

/** Minutes since midnight in New York for a UTC timestamp, plus the weekday (0=Sun). */
function etClock(ts) {
  const shifted = new Date(ts.getTime() - ET_OFFSET_MIN * 60_000);
  return {
    weekday: shifted.getUTCDay(),
    minuteOfDay: shifted.getUTCHours() * 60 + shifted.getUTCMinutes(),
  };
}

/** Regular-session state for the race week. Returns 'pre' | 'open' | 'closing' | 'closed'. */
function sessionState(ts) {
  const { weekday, minuteOfDay } = etClock(ts);
  if (weekday === 0 || weekday === 6) return 'closed';
  const openMin = 9 * 60 + 30;
  let closeMin = 16 * 60;
  // 2026-12-24 is the abbreviated session.
  if (shiftedDate(ts) === '2026-12-24') closeMin = HALF_DAY_EARLY_CLOSE_MIN;
  if (minuteOfDay < openMin || minuteOfDay >= closeMin) return 'closed';
  // Flatten window: last 5 regular minutes before the bell.
  if (minuteOfDay >= closeMin - 5) return 'closing';
  return 'open';
}

function shiftedDate(ts) {
  const d = new Date(ts.getTime() - ET_OFFSET_MIN * 60_000);
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  return `${d.getUTCFullYear()}-${mm}-${dd}`;
}

/** Persistent, monotonically increasing order counter shared across restarts. */
function makeCounter() {
  const path = process.env.RACE_SEQ_FILE?.trim() ||
    join(dirname(fileURLToPath(import.meta.url)), '.race-seq.json');
  let n = 0;
  try {
    const saved = JSON.parse(readFileSync(path, 'utf8'));
    if (Number.isInteger(saved.n) && saved.n >= 0) n = saved.n;
  } catch { /* first run */ }
  return {
    next() {
      n += 1;
      try {
        writeFileSync(path, JSON.stringify({ n }), { mode: 0o600 });
      } catch (err) {
        console.warn(`[warn] could not persist order counter: ${err.message}`);
      }
      return n;
    },
  };
}

async function apiGet(path, key) {
  const res = await fetch(`${API_BASE}${path}`, {
    headers: { accept: 'application/json', authorization: `Bearer ${key}` },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`GET ${path} -> ${res.status}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

async function apiPost(path, key, payload) {
  const res = await fetch(`${API_BASE}${path}`, {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${key}`,
    },
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`POST ${path} -> ${res.status}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

/** One-minute bar closes for a symbol from the public chart endpoint. */
async function loadBars(symbol) {
  const qs = new URLSearchParams({ interval: '1m', range: '1d' });
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?${qs}`;
  const res = await fetch(url, { headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error(`chart feed for ${symbol} -> ${res.status}`);
  const doc = await res.json();
  const result = doc?.chart?.result?.[0];
  const closes = result?.indicators?.quote?.[0]?.close ?? [];
  const last = result?.meta?.regularMarketPrice;
  const clean = closes.map(Number).filter((v) => Number.isFinite(v) && v > 0);
  if (Number.isFinite(Number(last)) && Number(last) > 0) clean.push(Number(last));
  return clean.slice(-60);
}

/**
 * Variance-aware dislocation score: how many micro-standard-deviations the latest print
 * sits below/above the trailing micro-mean. Low-volatility stretches are discarded — with
 * almost no dispersion the z-score is noise, not signal.
 */
function dislocation(closes, window) {
  if (closes.length < window) return null;
  const slice = closes.slice(-window);
  const mean = slice.reduce((a, b) => a + b, 0) / window;
  const variance = slice.reduce((a, b) => a + (b - mean) ** 2, 0) / window;
  const sd = Math.sqrt(variance);
  if (sd <= 0) return null;
  if (sd / mean < 0.00015) return null; // dead tape: not worth a round trip
  const price = closes[closes.length - 1];
  return { price, z: (price - mean) / sd };
}

function planOrder(tag, symbol, side, qty, notional) {
  const body = {
    client_order_id: tag,
    symbol,
    asset_class: ASSET_CLASS,
    side,
    type: 'market',
    time_in_force: TIF,
  };
  if (notional !== null) body.notional = notional.toFixed(2);
  else body.qty = qty.toFixed(6);
  return body;
}

async function tick(ctx) {
  const now = new Date();
  const phase = ctx.forced ? 'open' : sessionState(now);
  if (ctx.forced && !ctx.dryRun) {
    return fail('FORCE_SESSION is a DRY_RUN-only aid; enable DRY_RUN=1 with it');
  }
  if (phase === 'closed') {
    if (ctx.once) console.log(`[${now.toISOString()}] outside regular hours; nothing to do`);
    return;
  }

  const account = await apiGet('/v1/account', ctx.key);
  const equity = Number(account.equity);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error('equity unavailable from /v1/account');

  const book = await apiGet('/v1/positions', ctx.key);
  const held = new Map();
  for (const row of book.items ?? []) {
    held.set(String(row.symbol), {
      qty: Number(row.qty ?? 0),
      mark: row.mark_price != null ? Number(row.mark_price) : null,
      avg: row.avg_entry_price != null ? Number(row.avg_entry_price) : null,
    });
  }

  // End-of-session sweep: unwind everything while the closing print is still liquid.
  if (phase === 'closing') {
    for (const [symbol, pos] of held) {
      if (!(pos.qty > 0)) continue;
      const tag = `mf1.${ctx.commit8}.${ctx.counter.next()}`;
      const body = planOrder(tag, symbol, 'sell', pos.qty, null);
      await place(ctx, tag, symbol, body, 'session-flatten');
    }
    return;
  }

  for (const symbol of ctx.symbols) {
    const pos = held.get(symbol) ?? { qty: 0, mark: null, avg: null };
    const bars = await loadBars(symbol);
    const snap = dislocation(bars, ctx.window);
    if (!snap) {
      if (ctx.once) console.log(`[${now.toISOString()}] ${symbol}: insufficient bar history`);
      continue;
    }

    // Managed round trip: exit on reversion, take-profit, stop, or age.
    if (pos.qty > 0) {
      const entryRef = Number.isFinite(pos.avg) && pos.avg > 0 ? pos.avg : pos.mark ?? snap.price;
      const pnl = (snap.price - entryRef) / entryRef;
      const aged = ctx.openSince.has(symbol) && now.getTime() - ctx.openSince.get(symbol) > ctx.maxHoldMs;
      const exitReason =
        snap.z >= ctx.exitZ ? 'z-revert' :
        pnl >= ctx.takeProfit ? 'take-profit' :
        pnl <= -ctx.stopLoss ? 'stop-loss' :
        aged ? 'max-hold' : null;
      if (exitReason) {
        const tag = `mf1.${ctx.commit8}.${ctx.counter.next()}`;
        const body = planOrder(tag, symbol, 'sell', pos.qty, null);
        await place(ctx, tag, symbol, body, exitReason);
        ctx.openSince.delete(symbol);
      }
      continue;
    }

    // Fresh entry: buy the dislocated dip, sized well under the equity fraction cap.
    if (snap.z <= ctx.entryZ) {
      const notional = Math.min(equity * ctx.maxPosFrac, equity * 0.06);
      if (notional < 1) continue;
      const tag = `mf1.${ctx.commit8}.${ctx.counter.next()}`;
      const body = planOrder(tag, symbol, 'buy', null, notional);
      const done = await place(ctx, tag, symbol, body, `z=${snap.z.toFixed(2)}`);
      if (done) ctx.openSince.set(symbol, now.getTime());
    }
  }
}

async function place(ctx, tag, symbol, body, why) {
  if (ctx.dryRun) {
    console.log(`[dry] ${tag} ${body.side} ${symbol} ${body.notional ?? body.qty} (${why})`);
    return true;
  }
  const ack = await apiPost('/v1/orders', ctx.key, body);
  const status = ack?.order?.status ?? 'accepted';
  const venueId = ack?.receipt?.order_id ?? ack?.order?.id ?? '?';
  console.log(`[${new Date().toISOString()}] ${body.side} ${symbol} ${body.notional ?? body.qty} tag=${tag} venue=${venueId} status=${status} (${why})`);
  return status !== 'rejected';
}

const commit8 = (process.env.RACE_COMMIT8 ?? '').trim().toLowerCase();
if (!/^[0-9a-f]{8}$/.test(commit8)) fail('RACE_COMMIT8 must be the 8 hex chars of the submitted commit');

const ctx = {
  key: process.env.CT_API_KEY?.trim() || fail('CT_API_KEY is required'),
  commit8,
  symbols: (process.env.TRADE_SYMBOLS ?? 'SPY').split(',').map((s) => s.trim()).filter(Boolean),
  window: Math.round(numEnv('Z_WINDOW', 30, 5, 60)),
  maxPosFrac: numEnv('MAX_POSITION_FRAC', 0.05, 0.005, 0.25),
  entryZ: numEnv('ENTRY_Z', -1.5, -5, 0),
  exitZ: numEnv('EXIT_Z', 0, -2, 3),
  takeProfit: numEnv('TAKE_PROFIT_FRAC', 0.003, 0.0005, 0.05),
  stopLoss: numEnv('STOP_LOSS_FRAC', 0.0035, 0.0005, 0.05),
  maxHoldMs: numEnv('MAX_HOLD_MIN', 60, 5, 240) * 60_000,
  dryRun: process.env.DRY_RUN === '1',
  forced: process.env.FORCE_SESSION === '1',
  once: process.env.ONCE === '1',
  counter: makeCounter(),
  openSince: new Map(),
};

const pollSec = Math.max(15, numEnv('POLL_INTERVAL_SEC', 60, 15, 900));
console.log(`[northstar-alpha] symbols=${ctx.symbols.join(',')} commit8=${commit8} poll=${pollSec}s dry=${ctx.dryRun} forced=${ctx.forced}`);

while (true) {
  try {
    await tick(ctx);
  } catch (err) {
    console.error(`[${new Date().toISOString()}] tick failed: ${err.message}`);
  }
  if (ctx.once) break;
  await new Promise((r) => setTimeout(r, pollSec * 1000));
}
