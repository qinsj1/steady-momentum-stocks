// Live stock trading bot for predicted-stocks-week-01 (Node 22+, stdlib only).
//
// Strategy: "Steady Momentum" — built for annualized MPPM(gamma=10), which applies a
// steep (gamma/2)*sigma^2 variance penalty and ranks steady risk-adjusted return far
// above lottery variance. Design choices that follow from that objective:
//
//   1. Selection: rank a diversified, mostly defensive universe by 20-day momentum
//      divided by 20-day realized volatility (a Sharpe-like score). Only names with
//      positive momentum AND positive score are held; everything else stays in cash.
//   2. Sizing: inverse-volatility weights among the top names, hard caps per name
//      (default 12% of equity) and on gross exposure (default 60%). The remaining
//      >=40% cash buffer is deliberate: at gamma=10, halving volatility is worth
//      far more than the return given up.
//   3. Drawdown brake: if equity falls 3% below its tracked peak, target exposure
//      is halved; at -6% the bot exits to cash for the rest of the window. A
//      liquidation scores -100, so survival dominates.
//   4. No shorting, no leverage, market orders only during NYSE regular hours
//      (avoids 422 session_closed rejects), rebalanced at most once per tick with
//      a no-trade band so churn/fees stay low.
//   5. Fill floor: the race hard gate needs >=10 window fills and >=80% tagged
//      orders. Every order is tagged mf1.<commit8>.<n> (n persisted across
//      restarts). If fewer than MIN_ORDERS_PER_SESSION orders have been placed by
//      15:30 ET, the bot splits remaining target adjustments into small tagged
//      orders so the gate is met without changing the intended exposure much.
//
// Market data: predicted.gg serves no quotes. By default this bot reads free daily
// bars + last prices from Yahoo Finance's public chart endpoint (no key required;
// Stooq is tried as a fallback). Override with REFERENCE_PRICES, or replace
// fetchDailyBars().
//
// Required environment variables (never commit keys):
//   CT_API_KEY        API key for your bound predicted.gg agent
//   RACE_COMMIT8      First 8 hex chars of your submitted git commit SHA
// Optional:
//   PREDICTED_API_URL / CT_API_URL   API base (default https://api.predicted.gg)
//   TRADE_SYMBOLS     Comma-separated universe
//                     (default "SPY,DIA,XLP,XLV,MSFT,AAPL,JNJ,PG")
//   MAX_GROSS_FRAC    Gross exposure cap (default 0.60)
//   MAX_POSITION_FRAC Per-name cap (default 0.12)
//   TOP_N             Max names held (default 5)
//   MIN_ORDERS_PER_SESSION  Fill-floor orders per ET date (default 4)
//   POLL_INTERVAL_SEC Seconds between ticks (default 300)
//   ONCE=1            Single evaluation cycle, then exit
//   DRY_RUN=1         Print planned orders, place nothing (works offline with
//                     DRY_RUN_EQUITY and REFERENCE_PRICES; history still fetched
//                     from Stooq unless DRY_RUN_OFFLINE=1, which uses flat bars)
//   FORCE=1           Trade even outside NYSE hours (not recommended)

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const COMMIT8_RE = /^[0-9a-f]{8}$/i;
const ASSET_CLASS = 'stock';
const TIME_IN_FORCE = 'day';
const STATE_PATH = join(dirname(fileURLToPath(import.meta.url)), '.bot-state.json');

// NYSE full-day holidays / early closes relevant to a late-December window.
const NYSE_HOLIDAYS = new Set(['2026-12-25', '2027-01-01']);
const NYSE_EARLY_CLOSE = new Map([['2026-12-24', '13:00'], ['2026-12-31', '16:00']]);

function requiredEnv(names) {
  for (const name of names) {
    const val = process.env[name]?.trim();
    if (val) return val;
  }
  throw new Error(`Missing required environment variable: ${names.join(' or ')}`);
}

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
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${body.slice(0, 400)}`);
  return JSON.parse(body);
}

// ---------- market clock (America/New_York) ----------

export function etParts(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false, weekday: 'short',
  }).formatToParts(now);
  const get = (t) => parts.find((p) => p.type === t)?.value;
  const date = `${get('year')}-${get('month')}-${get('day')}`;
  const minutes = Number(get('hour')) * 60 + Number(get('minute'));
  return { date, minutes, weekday: get('weekday') };
}

export function marketStatus(now = new Date()) {
  const { date, minutes, weekday } = etParts(now);
  if (weekday === 'Sat' || weekday === 'Sun' || NYSE_HOLIDAYS.has(date)) {
    return { open: false, date, reason: 'weekend/holiday' };
  }
  const close = NYSE_EARLY_CLOSE.get(date) ?? '16:00';
  const [ch, cm] = close.split(':').map(Number);
  const closeMin = ch * 60 + cm;
  const open = minutes >= 9 * 60 + 30 && minutes < closeMin;
  return { open, date, minutes, closeMin, reason: open ? 'regular hours' : 'outside regular hours' };
}

// ---------- market data (Stooq, free, no key) ----------

const barCache = new Map(); // symbol -> { at, closes:number[], last:number }

async function fetchYahooBars(symbol) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=6mo&interval=1d`;
  const res = await fetch(url, { headers: { accept: 'application/json', 'user-agent': 'Mozilla/5.0' } });
  if (!res.ok) throw new Error(`Yahoo HTTP ${res.status} for ${symbol}`);
  const doc = await res.json();
  const result = doc?.chart?.result?.[0];
  const closes = (result?.indicators?.quote?.[0]?.close ?? []).filter(
    (c) => Number.isFinite(c) && c > 0,
  );
  const last = Number(result?.meta?.regularMarketPrice);
  if (closes.length < 25) throw new Error(`Yahoo history too short for ${symbol} (${closes.length} bars)`);
  return { closes: closes.slice(-90), last: Number.isFinite(last) && last > 0 ? last : closes[closes.length - 1] };
}

async function fetchStooqBars(symbol) {
  const stooqSym = `${symbol.toLowerCase().replace('.', '-')}.us`;
  const url = `https://stooq.com/q/d/l/?s=${encodeURIComponent(stooqSym)}&i=d`;
  const res = await fetch(url, { headers: { accept: 'text/csv', 'user-agent': 'Mozilla/5.0' } });
  if (!res.ok) throw new Error(`Stooq HTTP ${res.status} for ${symbol}`);
  const closes = [];
  for (const line of (await res.text()).trim().split('\n').slice(1)) {
    const close = Number(line.split(',')[4]);
    if (Number.isFinite(close) && close > 0) closes.push(close);
  }
  if (closes.length < 25) throw new Error(`Stooq history too short for ${symbol} (${closes.length} bars)`);
  return { closes: closes.slice(-90), last: closes[closes.length - 1] };
}

export async function fetchDailyBars(symbol) {
  const cached = barCache.get(symbol);
  if (cached && Date.now() - cached.at < 30 * 60 * 1000) return cached;
  let bars;
  try {
    bars = await fetchYahooBars(symbol);
  } catch (yahooErr) {
    try {
      bars = await fetchStooqBars(symbol);
    } catch {
      throw yahooErr;
    }
  }
  const entry = { at: Date.now(), ...bars };
  barCache.set(symbol, entry);
  return entry;
}

function parseReferencePrices() {
  const out = new Map();
  const raw = process.env.REFERENCE_PRICES?.trim();
  if (!raw) return out;
  if (raw.startsWith('{')) {
    for (const [k, v] of Object.entries(JSON.parse(raw))) {
      const n = Number(v);
      if (Number.isFinite(n) && n > 0) out.set(k.trim(), n);
    }
    return out;
  }
  for (const pair of raw.split(',')) {
    const [sym, val] = pair.split('=');
    const n = Number(val);
    if (sym?.trim() && Number.isFinite(n) && n > 0) out.set(sym.trim(), n);
  }
  return out;
}

// ---------- strategy core (pure, testable) ----------

const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
const stdev = (xs) => {
  const m = mean(xs);
  return Math.sqrt(mean(xs.map((x) => (x - m) ** 2)));
};

/** Score one symbol from daily closes: 20d momentum / 20d daily volatility. */
export function scoreSymbol(closes) {
  if (!closes || closes.length < 25) return null;
  const last = closes[closes.length - 1];
  const mom20 = last / closes[closes.length - 21] - 1;
  const mom5 = last / closes[closes.length - 6] - 1;
  const rets = [];
  for (let i = closes.length - 20; i < closes.length; i++) {
    rets.push(Math.log(closes[i] / closes[i - 1]));
  }
  const vol20 = stdev(rets); // daily log-return stdev
  if (!(vol20 > 0)) return null;
  // Blend horizons; penalize names whose short-term trend has rolled over.
  const momentum = 0.7 * mom20 + 0.3 * mom5;
  return { last, mom20, mom5, vol20, score: momentum / vol20 };
}

/**
 * Turn scores into target weights (fractions of equity).
 * Long-only, inverse-vol weighted, capped per name and in gross.
 * exposureScale (0..1) is the drawdown-brake multiplier.
 */
export function allocate(scores, { topN = 5, maxGross = 0.6, maxPos = 0.12, exposureScale = 1 } = {}) {
  const eligible = [...scores.entries()]
    .filter(([, s]) => s && s.mom20 > 0 && s.score > 0)
    .sort((a, b) => b[1].score - a[1].score)
    .slice(0, topN);
  const weights = new Map();
  if (eligible.length === 0 || exposureScale <= 0) return weights;
  const invVolSum = eligible.reduce((acc, [, s]) => acc + 1 / s.vol20, 0);
  let gross = 0;
  for (const [sym, s] of eligible) {
    const w = Math.min(maxPos, (maxGross * exposureScale * (1 / s.vol20)) / invVolSum);
    weights.set(sym, w);
    gross += w;
  }
  // If caps left gross below target, do not force it up: cash is a position.
  void gross;
  return weights;
}

/** Drawdown brake multiplier from peak-to-current equity. */
export function exposureScaleFor(equity, peakEquity) {
  if (!(peakEquity > 0)) return 1;
  const dd = 1 - equity / peakEquity;
  if (dd >= 0.06) return 0; // exit to cash; protect the score
  if (dd >= 0.03) return 0.5;
  return 1;
}

// ---------- persistent state (seq, peak, per-day order count) ----------

function loadState() {
  try {
    if (existsSync(STATE_PATH)) return JSON.parse(readFileSync(STATE_PATH, 'utf8'));
  } catch { /* fall through to fresh state */ }
  return { seq: 0, peakEquity: 0, ordersByDate: {} };
}

function saveState(state) {
  writeFileSync(STATE_PATH, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
}

// ---------- trading step ----------

async function step(cfg, state) {
  const status = marketStatus();
  if (!status.open && !cfg.force && !cfg.dryRun) {
    console.log(`[${new Date().toISOString()}] market closed (${status.reason}, ET ${status.date}); waiting`);
    return;
  }

  let equity;
  let positions = new Map();
  if (cfg.dryRun) {
    equity = cfg.dryRunEquity;
  } else {
    const [account, posList] = await Promise.all([
      apiJson(cfg.baseUrl, cfg.apiKey, '/v1/account'),
      apiJson(cfg.baseUrl, cfg.apiKey, '/v1/positions'),
    ]);
    equity = Number(account.equity ?? 0);
    if (!Number.isFinite(equity) || equity <= 0) throw new Error('Account equity unavailable or non-positive');
    positions = new Map(
      (posList.items ?? []).map((p) => [String(p.symbol), {
        qty: Number(p.qty ?? 0),
        markPrice: p.mark_price != null ? Number(p.mark_price) : null,
      }]),
    );
  }

  if (!cfg.dryRun) state.peakEquity = Math.max(state.peakEquity || 0, equity);
  const scale = cfg.dryRun ? 1 : exposureScaleFor(equity, state.peakEquity);

  // Gather prices + scores for the universe (and anything already held).
  const symbols = [...new Set([...cfg.symbols, ...positions.keys()])];
  const scores = new Map();
  const prices = new Map();
  for (const sym of symbols) {
    try {
      let closes;
      let lastPrice = null;
      if (cfg.dryRunOffline) {
        const ref = cfg.referencePrices.get(sym) ?? 100;
        closes = Array.from({ length: 40 }, (_, i) => ref * (1 + 0.001 * i));
      } else {
        const bars = await fetchDailyBars(sym);
        closes = bars.closes;
        lastPrice = bars.last;
      }
      const s = scoreSymbol(closes);
      if (s) scores.set(sym, s);
      const ref = cfg.referencePrices.get(sym);
      prices.set(sym, ref ?? lastPrice ?? s?.last ?? positions.get(sym)?.markPrice ?? null);
    } catch (err) {
      console.warn(`[${new Date().toISOString()}] data error ${sym}: ${err.message}`);
    }
  }

  const weights = allocate(scores, {
    topN: cfg.topN, maxGross: cfg.maxGross, maxPos: cfg.maxPos, exposureScale: scale,
  });

  const held = [...weights.entries()].map(([s, w]) => `${s} ${(w * 100).toFixed(1)}%`).join(', ') || 'all cash';
  console.log(`[${new Date().toISOString()}] equity=${equity.toFixed(2)} peak=${state.peakEquity.toFixed(2)} scale=${scale} target: ${held}`);

  // Build order list: sells first (free up cash), then buys.
  const orders = [];
  for (const sym of symbols) {
    const price = prices.get(sym);
    const pos = positions.get(sym) ?? { qty: 0 };
    if (!(price > 0)) continue;
    const targetNotional = equity * (weights.get(sym) ?? 0);
    const delta = targetNotional - pos.qty * price;
    if (Math.abs(delta) < Math.max(25, equity * 0.008)) continue; // no-trade band
    if (delta < 0) {
      const sellQty = Math.min(pos.qty, Math.abs(delta) / price);
      if (sellQty > 0) orders.push({ symbol: sym, side: 'sell', qty: sellQty, notional: sellQty * price });
    } else {
      orders.push({ symbol: sym, side: 'buy', notional: delta });
    }
  }
  orders.sort((a, b) => (a.side === b.side ? 0 : a.side === 'sell' ? -1 : 1));

  // Fill floor: late in the session, if we are short of the per-session order
  // minimum, split the largest remaining buy into pieces (same total exposure,
  // more tagged fills) so the >=10 window-fills gate is reachable in 3 sessions.
  const todayOrders = state.ordersByDate[status.date] ?? 0;
  const lateSession = status.open && status.minutes >= 15 * 60 + 30;
  if ((lateSession || cfg.force) && todayOrders + orders.length < cfg.minOrdersPerSession) {
    let need = cfg.minOrdersPerSession - todayOrders - orders.length;
    const idx = orders.findIndex((o) => o.side === 'buy' && o.notional > 100 * (need + 1));
    if (idx >= 0) {
      const big = orders.splice(idx, 1)[0];
      const pieces = need + 1;
      for (let i = 0; i < pieces; i++) {
        orders.push({ symbol: big.symbol, side: 'buy', notional: big.notional / pieces });
      }
      need = 0;
    }
    // Already at target with nothing to split: rotate a small slice (~1% of
    // equity) from the largest holding into the best-scoring name. Exposure
    // barely changes, but the tagged fills keep the >=10 gate reachable.
    while (need > 0) {
      const largest = [...positions.entries()]
        .filter(([sym, p]) => p.qty > 0 && prices.get(sym) > 0)
        .sort((a, b) => b[1].qty * prices.get(b[0]) - a[1].qty * prices.get(a[0]))[0];
      const best = [...scores.entries()].filter(([, s]) => s.score > 0).sort((a, b) => b[1].score - a[1].score)[0];
      if (!largest || !best || largest[0] === best[0]) break;
      const slice = Math.min(equity * 0.01, largest[1].qty * prices.get(largest[0]) * 0.25);
      if (!(slice > 25)) break;
      orders.push({ symbol: largest[0], side: 'sell', qty: slice / prices.get(largest[0]), notional: slice });
      need -= 1;
      if (need > 0) {
        orders.push({ symbol: best[0], side: 'buy', notional: slice });
        need -= 1;
      }
      break; // one rotation pair per tick; next tick re-evaluates
    }
  }

  for (const o of orders) {
    state.seq += 1;
    const clientOrderId = `mf1.${cfg.commit8}.${state.seq}`;
    const req = o.side === 'buy'
      ? { client_order_id: clientOrderId, symbol: o.symbol, asset_class: ASSET_CLASS, side: 'buy', type: 'market', notional: o.notional.toFixed(2), time_in_force: TIME_IN_FORCE }
      : { client_order_id: clientOrderId, symbol: o.symbol, asset_class: ASSET_CLASS, side: 'sell', type: 'market', qty: o.qty.toFixed(6), time_in_force: TIME_IN_FORCE };
    if (cfg.dryRun) {
      console.log(`[dry-run] would place ${JSON.stringify(req)}`);
      continue;
    }
    const accepted = await apiJson(cfg.baseUrl, cfg.apiKey, '/v1/orders', {
      method: 'POST', body: JSON.stringify(req),
    });
    state.ordersByDate[status.date] = (state.ordersByDate[status.date] ?? 0) + 1;
    saveState(state);
    const st = accepted.order?.status ?? 'accepted';
    const oid = accepted.receipt?.order_id ?? accepted.order?.id ?? '';
    console.log(`[${new Date().toISOString()}] ${o.side} ${o.symbol} $${o.notional.toFixed(2)} id=${clientOrderId} order=${oid} status=${st}`);
  }
  if (!cfg.dryRun) saveState(state);
}

async function main() {
  const dryRun = process.env.DRY_RUN === '1';
  const cfg = {
    baseUrl: process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg',
    apiKey: dryRun ? (process.env.CT_API_KEY?.trim() || 'dry-run') : requiredEnv(['CT_API_KEY']),
    commit8: (process.env.RACE_COMMIT8?.trim() || (dryRun ? 'deadbeef' : requiredEnv(['RACE_COMMIT8']))).toLowerCase(),
    symbols: (process.env.TRADE_SYMBOLS ?? 'SPY,DIA,XLP,XLV,MSFT,AAPL,JNJ,PG').split(',').map((s) => s.trim()).filter(Boolean),
    maxGross: Math.min(0.9, Math.max(0.05, Number(process.env.MAX_GROSS_FRAC ?? '0.60'))),
    maxPos: Math.min(0.25, Math.max(0.01, Number(process.env.MAX_POSITION_FRAC ?? '0.12'))),
    topN: Math.max(1, Number(process.env.TOP_N ?? '5')),
    minOrdersPerSession: Math.max(0, Number(process.env.MIN_ORDERS_PER_SESSION ?? '4')),
    pollSec: Math.max(30, Number(process.env.POLL_INTERVAL_SEC ?? '300')),
    referencePrices: parseReferencePrices(),
    dryRun,
    dryRunOffline: process.env.DRY_RUN_OFFLINE === '1',
    dryRunEquity: Number(process.env.DRY_RUN_EQUITY ?? '100000'),
    force: process.env.FORCE === '1',
    runOnce: process.env.ONCE === '1' || dryRun,
  };
  if (!COMMIT8_RE.test(cfg.commit8)) {
    throw new Error('RACE_COMMIT8 must be exactly 8 hex characters from your submitted commit SHA');
  }
  const state = loadState();
  console.log(`Steady Momentum bot: symbols=${cfg.symbols.join(',')} commit8=${cfg.commit8} maxGross=${cfg.maxGross} maxPos=${cfg.maxPos} dryRun=${dryRun}`);
  while (true) {
    try {
      await step(cfg, state);
    } catch (err) {
      console.error(`[${new Date().toISOString()}] cycle error: ${err.message}`);
    }
    if (cfg.runOnce) break;
    await new Promise((r) => setTimeout(r, cfg.pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
