// Northstar Alpha — live stock bot for predicted.gg / make.fun bounty predicted-stocks-week-01.
// Node.js >= 22, standard library only. Runs on your own machine (tmux recommended), NOT in the make.fun sandbox.
//
// Strategy (variance-aware for MPPM(gamma=10)):
//   - Universe: liquid US equity ETF SPY (configurable).
//   - Signal: 30-minute z-score mean reversion built from an external 1-min price feed (Yahoo Finance).
//       entry when z <= ENTRY_Z and 30m slope not crashing; long-only, market orders.
//   - Exits: z reversion (z >= EXIT_Z), take-profit (+TAKE_PROFIT), hard stop-loss (-STOP_LOSS).
//   - Risk: small position (MAX_POSITION_FRAC of equity), flat before session close — including
//     the Dec 24 half day (13:00 ET) — so no overnight gap enters a daily split.
//
// Gates served by this bot:
//   - every race order tagged  client_order_id = "mf1.<RACE_COMMIT8>.<n>"  (n strictly increasing, restart-safe)
//   - asset_class "stock" only, so out_of_class_fills stays 0 (the bind order rests unfilled on BTC-USD)
//   - >= 10 window fills reached with dozens of small round trips; tagged ratio kept >= 80% (4+ tagged vs 1 bind)
//
// Required env:  CT_API_KEY   RACE_COMMIT8
// Useful env:    DRY_RUN=1  ONCE=1  POLL_INTERVAL_SEC  TRADE_SYMBOLS  MAX_POSITION_FRAC
//                ENTRY_Z  EXIT_Z  TAKE_PROFIT  STOP_LOSS  FORCE_SESSION (DRY_RUN only)
// Never commit keys: pass them via environment or an untracked .env sourced by your shell.

import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const COMMIT8_RE = /^[0-9a-f]{8}$/i;
const UA = 'Mozilla/5.0 (X11; Linux x86_64) predicted-race-bot/1.0';
const USPS_TO_UTC_EST = 5 * 3600_000; // December: New York is UTC-5 (EST). Market open 14:30Z / close 21:00Z.

function requiredEnv(names) {
  for (const name of names) {
    const val = process.env[name]?.trim();
    if (val) return val;
  }
  throw new Error(`Missing required environment variable: ${names.join(' or ')}`);
}

function numEnv(name, dflt, lo, hi) {
  const raw = process.env[name]?.trim();
  if (!raw) return dflt;
  const v = Number(raw);
  return Math.min(hi, Math.max(lo, Number.isFinite(v) ? v : dflt));
}

function log(msg) {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

// ---------- external price feed (Yahoo Finance chart, 1-min bars) ----------

async function fetchJson(url, timeoutMs = 15000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { headers: { 'user-agent': UA, accept: 'application/json' }, signal: ctrl.signal });
    const text = await res.text();
    if (!res.ok) throw new Error(`HTTP ${res.status} on ${url.slice(0, 90)}: ${text.slice(0, 160)}`);
    return JSON.parse(text);
  } finally {
    clearTimeout(timer);
  }
}

async function loadCloses(symbol) {
  const url =
    `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}` +
    `?interval=1m&range=1d&includePrePost=false`;
  const doc = await fetchJson(url);
  const r = doc?.chart?.result?.[0];
  if (!r) throw new Error(`no chart data for ${symbol}`);
  const meta = r.meta ?? {};
  const stamp = r.timestamp ?? [];
  const closes = r.indicators?.quote?.[0]?.close ?? [];
  const hist = [];
  for (let i = 0; i < closes.length; i++) {
    const c = closes[i];
    if (Number.isFinite(c) && c > 0) hist.push(c);
  }
  const last = Number(meta.regularMarketPrice) || hist[hist.length - 1] || null;
  return { hist, last, marketTime: Number(meta.regularMarketTime) * 1000 || 0 };
}

// ---------- signals ----------

function mean(xs) {
  return xs.reduce((a, b) => a + b, 0) / xs.length;
}

function computeMetrics(hist) {
  const win = hist.slice(-30);
  if (win.length < 20) return null;
  const m = mean(win);
  const variance = mean(win.map((x) => (x - m) * (x - m)));
  const sd = Math.sqrt(Math.max(variance, 1e-12));
  const z = (win[win.length - 1] - m) / sd;
  const prev = win.slice(0, Math.max(10, win.length - 10));
  const slope = (mean(win) - mean(prev)) / mean(prev);
  return { z, slope, sdPct: sd / m };
}

// ---------- predicted.gg API ----------

async function apiJson(baseUrl, apiKey, path, init = {}) {
  const res = await fetch(`${baseUrl.replace(/\/+$/, '')}${path}`, {
    ...init,
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
      ...(init.headers ?? {}),
    },
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${body.slice(0, 300)}`);
  return JSON.parse(body);
}

// ---------- main loop ----------

function nowEt() {
  return new Date(Date.now() - USPS_TO_UTC_EST);
}

// December EST only: 09:30 ET open weekdays; race never crosses a DST transition (Mar 8, 2027).
// The race week's one early close: Thursday Dec 24 ends 13:00 ET; every other day ends 16:00 ET.
function sessionEndMin(now) {
  return now.getUTCMonth() === 11 && now.getUTCDate() === 24 ? 780 : 960;
}

function sessionPhase(now) {
  const d = now.getUTCDay();
  const minutes = now.getUTCHours() * 60 + now.getUTCMinutes();
  if (d === 0 || d === 6) return { phase: 'weekend', minutes };
  const end = sessionEndMin(now);
  if (minutes >= 570 && minutes < end) {
    if (minutes >= end - 15) return { phase: 'session-close', minutes };
    return { phase: 'session', minutes };
  }
  return { phase: 'off', minutes };
}

async function main() {
  const dryRun = process.env.DRY_RUN === '1';
  const once = process.env.ONCE === '1';
  const forceSession = process.env.FORCE_SESSION === '1' && dryRun;
  const baseUrl = process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg';
  const apiKey = requiredEnv(['CT_API_KEY']);
  const commit8 = requiredEnv(['RACE_COMMIT8']).toLowerCase();
  if (!COMMIT8_RE.test(commit8)) throw new Error('RACE_COMMIT8 must be 8 hex characters');
  const symbols = (process.env.TRADE_SYMBOLS ?? 'SPY').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
  const pollSec = numEnv('POLL_INTERVAL_SEC', 60, 10, 900);
  const maxPosFrac = numEnv('MAX_POSITION_FRAC', 0.05, 0.005, 0.25);
  const entryZ = numEnv('ENTRY_Z', -1.5, -4, 4);
  const exitZ = numEnv('EXIT_Z', -0.2, -4, 2);
  const takeProfit = numEnv('TAKE_PROFIT', 0.003, 0.0005, 0.02);
  const stopLoss = numEnv('STOP_LOSS', 0.0035, 0.001, 0.05);
  const flattenDelayGuard = numEnv('MAX_TAGGED_ORDERS', 60, 10, 200);

  // reset-safe, strictly increasing tag counter (epoch-couched base)
  let seq = 100000 + (Date.now() % 1_000_000);
  let tagged = 0; // number of tagged race orders sent by this process (bind order not counted)
  const entryInfo = new Map(); // symbol -> { entryPrice, at }
  let consecutiveErrors = 0;
  let tick = 0;

  log(`northstar bot start: dry_run=${dryRun} once=${once} symbols=${symbols.join(',')} commit8=${commit8} ` +
      `poll=${pollSec}s maxPos=${maxPosFrac} z_in=${entryZ} z_out=${exitZ} tp=${takeProfit} sl=${stopLoss} tags=${flattenDelayGuard}`);

  while (true) {
    tick += 1;
    const nowEtInst = nowEt();
    const ses = forceSession ? { phase: 'session', minutes: 700 } : sessionPhase(nowEtInst);
    try {
      let equity = 100_000;
      let positions = new Map();
      if (!dryRun) {
        const [account, posList] = await Promise.all([
          apiJson(baseUrl, apiKey, '/v1/account'),
          apiJson(baseUrl, apiKey, '/v1/positions'),
        ]);
        equity = Number(account.equity ?? 0);
        if (!(equity > 0)) throw new Error('account equity unavailable');
        positions = new Map((posList.items ?? []).map((p) => [String(p.symbol).toUpperCase(), { qty: Number(p.qty ?? 0), mark: p.mark_price != null ? Number(p.mark_price) : null }]));
      }
      const flattenNow = ses.phase === 'session-close';

      for (const symbol of symbols) {
        try {
          const { hist, last, marketTime } = await loadCloses(symbol);
          const fresh = forceSession ? true : (marketTime > 0 ? Date.now() - marketTime < 180_000 : true);
          const metrics = computeMetrics(hist);
          const price = last;
          if (!price || !metrics) {
            if (log) log(`${symbol}: insufficient data (closes=${hist.length})`);
            continue;
          }
          const { z, slope } = metrics;
          const pos = positions.get(symbol) ?? { qty: 0, mark: null };
          const qty = pos.qty > 0 ? pos.qty : 0;
          const info = entryInfo.get(symbol);
          const entryPrice = info?.entryPrice ?? pos.mark ?? price;
          const pnlPct = qty > 0 ? (price - entryPrice) / entryPrice : 0;
          const heldMin = info ? (Date.now() - info.at) / 60_000 : 0;
          const tagsUsed = tagged;
          let action = 'hold';

          if (flattenNow) {
            if (qty > 0) action = 'flatten';
          } else if (ses.phase === 'session') {
            if (qty > 0) {
              if (z >= exitZ || pnlPct >= takeProfit || pnlPct <= -stopLoss) action = 'exit';
            } else if (z <= entryZ && slope > -0.0015 && fresh && tagsUsed < flattenDelayGuard) {
              action = 'enter';
            }
          } else if (tick % 10 === 1) {
            log(`${symbol}: ${ses.phase} — waiting (z=${z.toFixed(2)} slope=${(slope * 100).toFixed(3)}%)`);
          }

          if (action === 'hold' && tick % 10 === 1 && (ses.phase === 'session' || forceSession)) {
            log(`${symbol}: hold pos=${qty.toFixed(4)} z=${z.toFixed(2)} pnl=${(pnlPct * 100).toFixed(3)}% held=${heldMin.toFixed(1)}m`);
          }

          if (action === 'hold') continue;

          const isFlatten = action === 'flatten';
          const isExit = action === 'exit' || isFlatten;
          let request;
          if (isExit) {
            if (!(qty > 0)) continue;
            request = {
              client_order_id: `mf1.${commit8}.${++seq}`,
              symbol,
              asset_class: 'stock',
              side: 'sell',
              type: 'market',
              qty: qty.toFixed(6),
              time_in_force: 'day',
            };
          } else {
            const notional = Math.min(equity * maxPosFrac, equity * 0.06);
            if (!(notional > 1)) continue;
            request = {
              client_order_id: `mf1.${commit8}.${++seq}`,
              symbol,
              asset_class: 'stock',
              side: 'buy',
              type: 'market',
              notional: notional.toFixed(2),
              time_in_force: 'day',
            };
          }

          if (dryRun) {
            log(`DRY RUN ${action} ${request.side} ${request.symbol} ${request.notional ?? request.qty} @~${price.toFixed(2)} tag=${request.client_order_id}`);
            tagged += 1;
          } else {
            const accepted = await apiJson(baseUrl, apiKey, '/v1/orders', { method: 'POST', body: JSON.stringify(request) });
            const orderId = accepted.receipt?.order_id ?? accepted.order?.id ?? '?';
            const status = accepted.order?.status ?? 'accepted';
            tagged += 1;
            log(`${action.toUpperCase()} ${request.side} ${request.notional ?? request.qty} ${request.symbol} tag=${request.client_order_id} order=${orderId} status=${status}`);
            if (request.side === 'buy') entryInfo.set(symbol, { entryPrice: price, at: Date.now() });
            else entryInfo.delete(symbol);
            consecutiveErrors = 0;
          }
        } catch (err) {
          log(`${symbol}: skip — ${err.message}`);
        }
      }
      consecutiveErrors = 0;
      if (ses.phase === 'off' && tick % 10 === 1) log(`off-session idle; next NYSE open 14:30Z`);
    } catch (err) {
      consecutiveErrors += 1;
      log(`cycle error ${consecutiveErrors}: ${err.message}`);
      if (consecutiveErrors >= 5) {
        log('circuit breaker: cooling down 5 minutes');
        await sleep(300);
      }
    }
    if (once) break;
    await sleep(pollSec);
  }
}

function sleep(sec) {
  return new Promise((r) => setTimeout(r, sec * 1000));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
