// Northstar Alpha — week-long stock race bot for predicted.gg (bounty: predicted-stocks-week-01).
//
// Strategy shape: short-horizon intraday mean reversion on 1-minute bars, primary symbol TQQQ
// (3x leveraged Nasdaq-100 ETF, active on predicted.gg). Entry fires when TQQQ prints a z-scored
// dislocation below its trailing micro-mean AND the broad market (SPY) is not in an intraday
// rout. Exits, in priority order (first hit wins): z-reversion, position take-profit, position
// stop-loss, time-stop. Daily guards: +1.2% equity from the day's start locks profit and halts
// trading; -0.8% equity flattens and halts. Everything is flat before each session close,
// including the half day on 2026-12-24, so daily splits never carry overnight risk.
//
// Fallback: if the venue rejects TQQQ orders while the regular session is open, the bot switches
// to QQQ at a larger notional (same z/exit rules), logs the switch once, and never re-spams a
// rejected order.
//
// Every order this bot accepts carries the repo-to-tape tag "mf1.<commit8>.<n>", with n
// drawn from a persistent counter so restarts never reuse a number.
//
// Runtime: Node >= 22, standard library only. Live on the entrant's own infrastructure
// against https://api.predicted.gg. predicted.gg itself serves no market data, so bar
// history comes from a public chart endpoint.
//
// Environment:
//   CT_API_KEY          (required) predicted.gg agent API key (from environment, never committed)
//   RACE_COMMIT8        (required) first 8 hex chars of the submitted commit SHA
//   TRADE_SYMBOLS       primary symbol, default "TQQQ"
//   FALLBACK_SYMBOL     fallback symbol, default "QQQ"
//   NOTIONAL_HALF_DAY   entry notional on the 2026-12-24 short session, default 50000
//   NOTIONAL_FULL       entry notional on full sessions, default 65000
//   FALLBACK_NOTIONAL   entry notional after fallback to QQQ, default 130000
//   ENTRY_Z             dislocation threshold to enter, default -1.8
//   SPY_MIN_RETURN      SPY intraday return floor to allow entries, default -0.008
//   MAX_ENTRIES_PER_DAY default 3
//   Z_WINDOW            rolling 1-minute closes in the z window, default 30
//   EXIT_Z              z-score that unwinds the position, default -0.3
//   TAKE_PROFIT_FRAC    gain that closes the round trip, default 0.018
//   STOP_LOSS_FRAC      loss that cuts the position, default 0.006
//   MAX_HOLD_MIN        age after which a position is unwound anyway, default 90
//   DAY_PROFIT_LOCK     equity gain from day start that locks profit, default 0.012
//   DAY_LOSS_STOP       equity loss from day start that flattens and halts, default -0.008
//   POLL_INTERVAL_SEC   tick period, default 25 (accepted range 20-30)
//   FEED_STALE_SEC      feed age beyond which entries are blocked, default 60
//   FEED_FLATTEN_SEC    feed age with an open position that forces a flatten, default 300
//   DRY_RUN=1           shape and log orders, POST nothing
//   ONCE=1              run one tick and exit
//
// SPY intraday return gate: last 1-minute close divided by the previous regular-session close
// (the final 1-minute close printed before today's open) minus 1 — never Yahoo's
// meta.chartPreviousClose, which is the close before the whole 5-day window.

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
// Entries stop this many minutes before the close (00:30 WIB on the half day = 12:30 ET = close-30).
const ENTRY_CUTOFF_BEFORE_CLOSE_MIN = 30;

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

function shiftedDate(ts) {
  const d = new Date(ts.getTime() - ET_OFFSET_MIN * 60_000);
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  return `${d.getUTCFullYear()}-${mm}-${dd}`;
}

/** Regular-session state for the race week. Returns 'pre' | 'open' | 'closing' | 'closed'. */
function sessionState(ts) {
  const { weekday, minuteOfDay } = etClock(ts);
  if (weekday === 0 || weekday === 6) return 'closed';
  const openMin = 9 * 60 + 30;
  let closeMin = 16 * 60;
  // 2026-12-24 is the abbreviated session (01:00 WIB close; must be flat from 00:55 WIB).
  if (shiftedDate(ts) === '2026-12-24') closeMin = HALF_DAY_EARLY_CLOSE_MIN;
  if (minuteOfDay < openMin || minuteOfDay >= closeMin) return 'closed';
  // Flatten window: last 5 regular minutes before the bell (00:55 WIB on the half day).
  if (minuteOfDay >= closeMin - 5) return 'closing';
  return 'open';
}

/** Persistent JSON state file shared across restarts (day guards, entries, fallback mode). */
function makeState() {
  const path = process.env.RACE_STATE_FILE?.trim() ||
    join(dirname(fileURLToPath(import.meta.url)), '.race-state.json');
  let doc = {};
  try {
    doc = JSON.parse(readFileSync(path, 'utf8'));
  } catch { /* first run */ }
  return {
    get(k, dflt) { return doc[k] ?? dflt; },
    set(k, v) { doc[k] = v; this.save(); },
    save() {
      try {
        writeFileSync(path, JSON.stringify(doc), { mode: 0o600 });
      } catch (err) {
        console.warn(`[warn] could not persist state: ${err.message}`);
      }
    },
  };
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

/**
 * 1-minute bars for a symbol from the public chart endpoint, 5 days back so previous
 * sessions can warm up today's z window. Regular-session bars only (Yahoo may pad pre/post).
 * Returns { bars: [{t, c}], prevClose } — prevClose is the previous session close, used for
 * the SPY intraday return. Age of the freshest bar drives the staleness gate.
 */
async function loadBars(symbol) {
  const qs = new URLSearchParams({ interval: '1m', range: '5d' });
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?${qs}`;
  const res = await fetch(url, { headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error(`chart feed for ${symbol} -> ${res.status}`);
  const doc = await res.json();
  const result = doc?.chart?.result?.[0];
  if (!result) throw new Error(`chart feed for ${symbol}: empty result`);
  const closes = result?.indicators?.quote?.[0]?.close ?? [];
  const stamps = result?.timestamp ?? [];
  const bars = [];
  for (let i = 0; i < stamps.length; i += 1) {
    const c = Number(closes[i]);
    if (!Number.isFinite(c) || c > 0) bars.push({ t: stamps[i] * 1000, c });
  }
  const prevClose = Number(result?.meta?.chartPreviousClose);
  return { bars, prevClose: Number.isFinite(prevClose) ? prevClose : null };
}

/**
 * z-score definition: the freshest 1-minute close of the traded symbol, minus the mean of the
 * trailing Z_WINDOW (default 30) regular-session 1-minute closes, divided by the population
 * standard deviation of those same closes. Dead tape (sd/mean < 0.00015) returns null — with
 * almost no dispersion the z-score is noise, not signal.
 *
 * Warmup: the ring is seeded from the tail of the previous sessions' 1-minute closes (the
 * 5-day feed carries them), so the window is full from the first live bar; an entry additionally
 * needs at least WARMUP_LIVE_BARS fresh bars from today's own session, so we never act on a
 * window that is entirely yesterday's tape.
 */
function dislocation(bars, window, minLiveBars) {
  if (bars.length < window) return null;
  const slice = bars.slice(-window);
  const liveToday = bars.filter((b) => b.live).length;
  if (liveToday < minLiveBars) return null;
  const mean = slice.reduce((a, b) => a + b.c, 0) / slice.length;
  const variance = slice.reduce((a, b) => a + (b.c - mean) ** 2, 0) / slice.length;
  const sd = Math.sqrt(variance);
  if (sd <= 0) return null;
  if (sd / mean < 0.00015) return null;
  const price = slice[slice.length - 1].c;
  const ageMs = Date.now() - slice[slice.length - 1].t;
  return { price, z: (price - mean) / sd, ageMs };
}

/**
 * Split a 5-day bar series into today's session bars ("live") and everything before today
 * ("hist"), and return the previous regular-session close = the final 1-minute close printed
 * before today's open. That close — never Yahoo's meta.chartPreviousClose, which is the close
 * before the whole 5-day window and produces nonsense returns — is the denominator for the
 * SPY intraday return gate.
 */
function splitBars(bars, ts) {
  const today = shiftedDate(ts);
  const live = [];
  const hist = [];
  for (const b of bars) {
    if (shiftedDate(new Date(b.t)) === today) live.push({ ...b, live: true });
    else hist.push({ ...b, live: false });
  }
  return { live, hist, prevClose: hist.length ? hist[hist.length - 1].c : null };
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

function log(msg) {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

async function tick(ctx) {
  const now = new Date();
  const phase = ctx.forced ? 'open' : sessionState(now);
  if (ctx.forced && !ctx.dryRun) {
    return fail('FORCE_SESSION is a DRY_RUN-only aid; enable DRY_RUN=1 with it');
  }
  if (phase === 'closed') {
    if (ctx.once) log('outside regular hours; nothing to do');
    return;
  }
  const today = shiftedDate(now);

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

  // Day guards (restart-safe: the day anchor persists in state).
  if (ctx.state.get('day') !== today) {
    ctx.state.set('day', today);
    ctx.state.set('dayStartEquity', equity);
    ctx.state.set('entriesToday', 0);
    ctx.state.set('haltReason', null);
    ctx.state.set('fallbackActive', false);
    log(`day ${today}: day-start equity ${equity.toFixed(2)}`);
  }
  const dayStartEquity = Number(ctx.state.get('dayStartEquity', equity));
  const dayReturn = (equity - dayStartEquity) / dayStartEquity;
  let haltReason = ctx.state.get('haltReason', null);
  let guardHit = null;
  if (!haltReason && dayReturn >= ctx.dayProfitLock) {
    guardHit = `profit-lock dayReturn=${(dayReturn * 100).toFixed(2)}%`;
  }
  if (!haltReason && dayReturn <= ctx.dayLossStop) {
    guardHit = `loss-stop dayReturn=${(dayReturn * 100).toFixed(2)}%`;
  }
  if (guardHit) {
    haltReason = guardHit;
    log(`daily guard HIT: ${haltReason} — flattening open positions, then no more entries`);
    ctx.state.set('haltReason', haltReason);
  }
  // A guard (or a halt carried across a restart) always flattens first, every tick, until flat.
  if (haltReason) {
    for (const [symbol, pos] of held) {
      if (!(pos.qty > 0)) continue;
      const tag = `mf1.${ctx.commit8}.${ctx.counter.next()}`;
      const body = planOrder(tag, symbol, 'sell', pos.qty, null);
      await place(ctx, tag, symbol, body, `daily-guard flatten (${haltReason})`);
    }
  }
  log(`equity=${equity.toFixed(2)} dayReturn=${(dayReturn * 100).toFixed(3)}%`);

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

  const primary = ctx.state.get('fallbackActive', false) ? ctx.fallbackSymbol : ctx.primary;
  const fallback = ctx.state.get('fallbackActive', false) ? ctx.primary : ctx.fallbackSymbol;

  // SPY intraday return gate: freshest SPY close vs the previous regular-session close.
  const spyFeed = await loadBars('SPY');
  const spySplit = splitBars(spyFeed.bars, now);
  const spyLast = spySplit.live.length ? spySplit.live[spySplit.live.length - 1].c : null;
  const spyReturn = spyLast != null && spySplit.prevClose
    ? (spyLast - spySplit.prevClose) / spySplit.prevClose
    : null;
  if (spyReturn == null) {
    log('SPY intraday return unavailable — entries blocked this tick');
  } else {
    log(`SPY intraday return ${(spyReturn * 100).toFixed(3)}% (last ${spyLast} vs prev session close ${spySplit.prevClose}; floor ${(ctx.spyMinReturn * 100).toFixed(2)}%)`);
  }

  for (const symbol of [primary, fallback]) {
    const pos = held.get(symbol) ?? { qty: 0, mark: null, avg: null };
    const feed = await loadBars(symbol);
    // Mark bars from today's own regular session as "live" for the warmup gate.
    const { live: liveBars, hist, prevClose } = splitBars(feed.bars, now);
    const bars = [...hist.slice(-ctx.window), ...liveBars];
    const snap = dislocation(bars, ctx.window, ctx.warmupLiveBars);
    if (!snap) {
      log(`${symbol}: warming up — window ${bars.length}/${ctx.window}, live-today bars ${bars.filter((b) => b.live).length}/${ctx.warmupLiveBars}`);
      continue;
    }
    const stale = snap.ageMs > ctx.staleSec * 1000;
    if (stale) log(`${symbol}: feed age ${(snap.ageMs / 1000).toFixed(0)}s > ${ctx.staleSec}s — entries blocked this symbol`);

    // Managed round trip: exit on reversion, take-profit, stop, or age.
    if (pos.qty > 0) {
      const entryRef = Number.isFinite(pos.avg) && pos.avg > 0 ? pos.avg : pos.mark ?? snap.price;
      const pnl = (snap.price - entryRef) / entryRef;
      const opened = ctx.state.get('openedAt', {});
      const aged = opened[symbol] && now.getTime() - opened[symbol] > ctx.maxHoldMs;
      const exitReason =
        snap.ageMs > ctx.flattenSec * 1000 ? `feed-stale-flatten age=${(snap.ageMs / 1000).toFixed(0)}s` :
        snap.z >= ctx.exitZ ? `z-revert z=${snap.z.toFixed(2)}` :
        pnl >= ctx.takeProfit ? `take-profit pnl=${(pnl * 100).toFixed(2)}%` :
        pnl <= -ctx.stopLoss ? `stop-loss pnl=${(pnl * 100).toFixed(2)}%` :
        aged ? 'time-stop' : null;
      if (exitReason) {
        const tag = `mf1.${ctx.commit8}.${ctx.counter.next()}`;
        const body = planOrder(tag, symbol, 'sell', pos.qty, null);
        const done = await place(ctx, tag, symbol, body, exitReason);
        if (done) {
          const opened2 = ctx.state.get('openedAt', {});
          delete opened2[symbol];
          ctx.state.set('openedAt', opened2);
        }
      }
      continue;
    }

    // Fresh entry gates: not halted, not stale, SPY gate, entry window, daily entry cap, z.
    const { minuteOfDay } = etClock(now);
    let closeMin2 = today === '2026-12-24' ? HALF_DAY_EARLY_CLOSE_MIN : 16 * 60;
    const entryCutoff = closeMin2 - ENTRY_CUTOFF_BEFORE_CLOSE_MIN;
    const whyNo =
      haltReason ? `halted (${haltReason})` :
      stale ? 'feed stale' :
      spyReturn == null || spyReturn <= ctx.spyMinReturn ? 'SPY gate' :
      minuteOfDay >= entryCutoff ? 'past entry cutoff' :
      Number(ctx.state.get('entriesToday', 0)) >= ctx.maxEntries ? 'entry cap reached' :
      snap.z > ctx.entryZ ? `z=${snap.z.toFixed(2)} > ${ctx.entryZ}` : null;
    if (whyNo) {
      if (ctx.once) log(`${symbol}: no entry — ${whyNo}`);
      continue;
    }

    const halfDay = today === '2026-12-24';
    const notional = symbol === ctx.fallbackSymbol && ctx.state.get('fallbackActive', false)
      ? ctx.fallbackNotional
      : halfDay ? ctx.notionalHalfDay : ctx.notionalFull;
    const tag = `mf1.${ctx.commit8}.${ctx.counter.next()}`;
    const body = planOrder(tag, symbol, 'buy', null, notional);
    const why = `z=${snap.z.toFixed(2)} spyRet=${spyReturn == null ? 'n/a' : (spyReturn * 100).toFixed(2)}% notional=${notional}`;
    const result = await place(ctx, tag, symbol, body, why);
    if (result === 'rejected' && symbol === ctx.primary && !ctx.state.get('fallbackActive', false)) {
      // One-shot fallback: primary rejected while the session is open — switch to QQQ.
      ctx.state.set('fallbackActive', true);
      log(`FALLBACK: ${ctx.primary} order rejected during open session — switching to ${ctx.fallbackSymbol} notional=${ctx.fallbackNotional} (same z/exit rules)`);
    } else if (result === true) {
      ctx.state.set('entriesToday', Number(ctx.state.get('entriesToday', 0)) + 1);
      const opened = ctx.state.get('openedAt', {});
      opened[symbol] = now.getTime();
      ctx.state.set('openedAt', opened);
    }
    // result === 'rejected' otherwise: logged once below, never retried.
  }
}

/**
 * Places an order. Returns true on acceptance, the string 'rejected' on a venue rejection
 * (logged once, never retried), or false on a transport error (also not retried this tick).
 * Dry run returns 'dry' and only shapes the order.
 */
async function place(ctx, tag, symbol, body, why) {
  if (ctx.dryRun) {
    log(`[dry] ${tag} ${body.side} ${symbol} ${body.notional ?? body.qty} (${why})`);
    return 'dry';
  }
  try {
    const ack = await apiPost('/v1/orders', ctx.key, body);
    const status = ack?.order?.status ?? 'accepted';
    const venueId = ack?.receipt?.order_id ?? ack?.order?.id ?? '?';
    log(`ORDER ${body.side} ${symbol} ${body.notional ?? body.qty} tag=${tag} venue=${venueId} status=${status} (${why})`);
    return status === 'rejected' ? 'rejected' : true;
  } catch (err) {
    if (/\b4[0-9]{2}\b|rejected/.test(String(err.message))) {
      log(`ORDER REJECTED ${body.side} ${symbol} ${body.notional ?? body.qty} tag=${tag} (${err.message.slice(0, 200)}) — not retrying (${why})`);
      return 'rejected';
    }
    log(`ORDER FAILED ${body.side} ${symbol} tag=${tag} (${err.message.slice(0, 200)}) — not retried this tick (${why})`);
    return false;
  }
}

const commit8 = (process.env.RACE_COMMIT8 ?? '').trim().toLowerCase();
if (!/^[0-9a-f]{8}$/.test(commit8)) fail('RACE_COMMIT8 must be the 8 hex chars of the submitted commit');

const ctx = {
  key: process.env.CT_API_KEY?.trim() || fail('CT_API_KEY is required'),
  commit8,
  primary: (process.env.TRADE_SYMBOLS ?? 'TQQQ').split(',').map((s) => s.trim()).filter(Boolean)[0] ?? 'TQQQ',
  fallbackSymbol: (process.env.FALLBACK_SYMBOL ?? 'QQQ').trim() || 'QQQ',
  notionalHalfDay: numEnv('NOTIONAL_HALF_DAY', 50000, 100, 500000),
  notionalFull: numEnv('NOTIONAL_FULL', 65000, 100, 500000),
  fallbackNotional: numEnv('FALLBACK_NOTIONAL', 130000, 100, 500000),
  window: Math.round(numEnv('Z_WINDOW', 30, 5, 120)),
  warmupLiveBars: Math.round(numEnv('WARMUP_LIVE_BARS', 2, 1, 30)),
  entryZ: numEnv('ENTRY_Z', -1.8, -5, 0),
  spyMinReturn: numEnv('SPY_MIN_RETURN', -0.008, -0.05, 0),
  maxEntries: Math.round(numEnv('MAX_ENTRIES_PER_DAY', 3, 1, 20)),
  exitZ: numEnv('EXIT_Z', -0.3, -2, 3),
  takeProfit: numEnv('TAKE_PROFIT_FRAC', 0.018, 0.0005, 0.05),
  stopLoss: numEnv('STOP_LOSS_FRAC', 0.006, 0.0005, 0.05),
  maxHoldMs: numEnv('MAX_HOLD_MIN', 90, 5, 240) * 60_000,
  dayProfitLock: numEnv('DAY_PROFIT_LOCK', 0.012, 0.0005, 0.05),
  dayLossStop: numEnv('DAY_LOSS_STOP', -0.008, -0.05, -0.0005),
  staleSec: numEnv('FEED_STALE_SEC', 60, 10, 600),
  flattenSec: numEnv('FEED_FLATTEN_SEC', 300, 30, 1800),
  dryRun: process.env.DRY_RUN === '1',
  forced: process.env.FORCE_SESSION === '1',
  once: process.env.ONCE === '1',
  state: makeState(),
  counter: makeCounter(),
};

const pollSec = Math.max(20, numEnv('POLL_INTERVAL_SEC', 25, 20, 30));
console.log(`[northstar-alpha] primary=${ctx.primary} fallback=${ctx.fallbackSymbol} ` +
  `commit8=${commit8} poll=${pollSec}s dry=${ctx.dryRun} zWin=${ctx.window} entryZ=${ctx.entryZ} ` +
  `exitZ=${ctx.exitZ} tp=${ctx.takeProfit} sl=${ctx.stopLoss} tStop=${ctx.maxHoldMs / 60000}min ` +
  `notional(half/full/fb)=${ctx.notionalHalfDay}/${ctx.notionalFull}/${ctx.fallbackNotional}`);

while (true) {
  try {
    await tick(ctx);
  } catch (err) {
    console.error(`[${new Date().toISOString()}] tick failed: ${err.message}`);
  }
  if (ctx.once) break;
  await new Promise((r) => setTimeout(r, pollSec * 1000));
}
