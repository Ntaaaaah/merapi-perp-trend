// Merapi Perp Trend — live bot for predicted-perps-week-01 (Node 22+, stdlib only).
//
// Conservative long/short perpetual trend, sized for MPPM(gamma=10): the score
// punishes variance hard ((gamma/2)*sigma^2) and floors a liquidation at -100,
// so this bot deliberately runs tiny: gross exposure capped at 18% of equity,
// at most 8% in any one symbol, effective leverage < 0.2x. Liquidation is
// arithmetically out of reach; the real enemy is daily variance, so entries
// are staged, rebalances need a real band, and a drawdown breaker cuts size.
//
// Signal (per symbol, Hyperliquid 1h candles, public API, no key):
//   trend    = EMA48 / EMA168 - 1
//   momentum = 0.5 * (72h return) + 0.5 * (168h return)
//   score    = 8 * trend + 1.5 * momentum
//   weight   = clamp(score * 6, -1, 1) * 8% * volScale * breakerScale
// volScale targets ~2.5% daily vol per symbol (72h realised), clamped
// [0.35, 1.4], halved again when daily vol exceeds 6%. A fast EMA12/48
// disagreeing with the slow signal halves the weight (multi-timeframe
// confirmation). Extreme funding against the position also halves it, and
// very extreme funding zeroes the crowded side.
//
// Risk / execution rules:
//   - Only `<BASE>-PERP.HYPERLIQUID` symbols, asset_class "crypto". No spot.
//   - Every order is tagged client_order_id = mf1.<commit8>.<n>; n is
//     persisted BEFORE the order is sent, so a crash can burn a number but
//     never reuse one with a different body. On startup the bot also scans
//     its existing orders and resumes n above anything already on the tape.
//   - Orders are market orders by qty (delta notional / price, floored to
//     the instrument qty increment). Qty works identically for opening a
//     short, adding, reducing and closing, so there is no notional/short
//     ambiguity. A single order never exceeds 10% of equity (venue cap 25%).
//   - Staged entry: a rebalance moves at most 60% of the delta toward the
//     target (a close or a flip's closing leg moves in full). A trade needs
//     |delta| >= 0.8% of equity and |step| >= 0.4%, at most one order per
//     symbol per 10 minutes. That still produces well over 20 fills a week
//     in backtest without churning on noise.
//   - Drawdown breaker on persisted peak equity: DD > 2% halves all targets;
//     DD > 3.5% flattens everything and cools down 24h, after which the peak
//     resets to current equity so the bot is not flat forever.
//   - Deadline: no exposure increase in the last 2h before RACE_END, full
//     flatten from 30 minutes before RACE_END, then idle heartbeat (no
//     orders) so supervisors see a live process holding nothing.
//
// Env: CT_API_KEY (required), RACE_COMMIT8 (required, 8 hex),
//      PREDICTED_API_URL (default https://api.predicted.gg),
//      BOT_STATE (state file path), POLL_SEC (default 120),
//      RACE_END (default 2027-01-02T23:48:00Z), ONCE=1 for one cycle.

import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const API = (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const HL = 'https://api.hyperliquid.xyz/info';
const KEY = process.env.CT_API_KEY || '';
const COMMIT8 = (process.env.RACE_COMMIT8 || '').toLowerCase();
const STATE_PATH = process.env.BOT_STATE || new URL('./bot-state.json', import.meta.url).pathname;
const POLL_SEC = Math.max(30, Number(process.env.POLL_SEC) || 120);
const RACE_END = Date.parse(process.env.RACE_END || '2027-01-02T23:48:00Z');
const ONCE = process.env.ONCE === '1';

if (!KEY) throw new Error('CT_API_KEY required');
if (!/^[0-9a-f]{8}$/.test(COMMIT8)) throw new Error('RACE_COMMIT8 must be 8 hex chars');

// coin -> predicted.gg symbol + instrument qty rules (verified via /v1/instruments)
const SYMBOLS = [
  { coin: 'BTC', symbol: 'BTC-PERP.HYPERLIQUID', qtyInc: 0.00001, minQty: 0.00001 },
  { coin: 'ETH', symbol: 'ETH-PERP.HYPERLIQUID', qtyInc: 0.0001, minQty: 0.0001 },
  { coin: 'SOL', symbol: 'SOL-PERP.HYPERLIQUID', qtyInc: 0.01, minQty: 0.01 },
];
const GROSS_CAP = 0.18;
const PER_CAP = 0.08;
const BAND = 0.008;        // min |target - current| as equity fraction to trade
const MIN_STEP = 0.004;    // min staged step as equity fraction
const STAGE = 0.6;         // fraction of delta moved per rebalance
const ORDER_COOLDOWN_MS = 10 * 60 * 1000;
const MAX_ORDER_FRAC = 0.10;

const log = (...a) => console.log(`[${new Date().toISOString()}]`, ...a);

// ---------- state ----------
function loadState() {
  try {
    const s = JSON.parse(readFileSync(STATE_PATH, 'utf8'));
    return { seq: 0, peak: 0, cooldownUntil: 0, lastOrderAt: {}, fills: 0, ...s };
  } catch {
    return { seq: 0, peak: 0, cooldownUntil: 0, lastOrderAt: {}, fills: 0 };
  }
}
const state = loadState();
function saveState() {
  mkdirSync(dirname(STATE_PATH), { recursive: true });
  const tmp = `${STATE_PATH}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2));
  renameSync(tmp, STATE_PATH);
}

// ---------- http ----------
async function api(path, init = {}) {
  const res = await fetch(`${API}${path}`, {
    ...init,
    signal: AbortSignal.timeout(30_000),
    headers: { accept: 'application/json', 'content-type': 'application/json', authorization: `Bearer ${KEY}`, ...(init.headers || {}) },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : {};
}
async function hl(body) {
  const res = await fetch(HL, {
    method: 'POST',
    signal: AbortSignal.timeout(20_000),
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`Hyperliquid HTTP ${res.status}`);
  return res.json();
}

// ---------- signal math ----------
function emaSeries(xs, n) {
  const k = 2 / (n + 1);
  let e = xs[0];
  const out = [e];
  for (let i = 1; i < xs.length; i++) { e = xs[i] * k + e * (1 - k); out.push(e); }
  return out;
}
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));

function targetWeight(closes, fundingPerHour) {
  const n = closes.length;
  if (n < 200) return null; // need EMA168 + momentum168 warmup
  const px = closes[n - 1];
  const e12 = emaSeries(closes, 12)[n - 1];
  const e48 = emaSeries(closes, 48)[n - 1];
  const e168 = emaSeries(closes, 168)[n - 1];
  const trend = e48 / e168 - 1;
  const mom = 0.5 * (px / closes[n - 73] - 1) + 0.5 * (px / closes[n - 169] - 1);
  const score = 8 * trend + 1.5 * mom;
  // realised daily vol from last 72 hourly log returns
  const rets = [];
  for (let i = n - 72; i < n; i++) rets.push(Math.log(closes[i] / closes[i - 1]));
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const sd = Math.sqrt(rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length);
  const dailyVol = sd * Math.sqrt(24);
  let volScale = clamp(0.025 / Math.max(dailyVol, 1e-6), 0.35, 1.4);
  if (dailyVol > 0.06) volScale *= 0.5;
  let w = clamp(score * 6, -1, 1) * PER_CAP * volScale;
  // multi-timeframe confirmation: fast trend fighting the slow signal halves size
  const fast = e12 / e48 - 1;
  if (w !== 0 && (fast > 0) !== (w > 0) && Math.abs(fast) > 0.002) w *= 0.5;
  // funding: paying heavily to hold the crowded side shrinks / zeroes it
  if (w > 0 && fundingPerHour > 0.0003) w = 0;
  else if (w > 0 && fundingPerHour > 0.0001) w *= 0.5;
  if (w < 0 && fundingPerHour < -0.0003) w = 0;
  else if (w < 0 && fundingPerHour < -0.0001) w *= 0.5;
  return { w: clamp(w, -PER_CAP, PER_CAP), px, trend, mom, dailyVol, fundingPerHour };
}

// ---------- orders ----------
function floorToInc(qty, inc) {
  const units = Math.floor(Math.abs(qty) / inc + 1e-9);
  return units * inc;
}
function fmtQty(qty, inc) {
  const decimals = Math.max(0, Math.ceil(-Math.log10(inc)));
  return qty.toFixed(decimals);
}

async function placeOrder(cfg, deltaNotional, price, equity, exactCloseQtyText) {
  let qtyText;
  if (exactCloseQtyText) {
    qtyText = exactCloseQtyText.replace(/^-/, '');
  } else {
    const capped = clamp(deltaNotional, -MAX_ORDER_FRAC * equity, MAX_ORDER_FRAC * equity);
    const qty = floorToInc(capped / price, cfg.qtyInc);
    if (qty < cfg.minQty) return null;
    qtyText = fmtQty(qty, cfg.qtyInc);
  }
  if (!(Number(qtyText) > 0)) return null;
  state.seq += 1;
  const clientOrderId = `mf1.${COMMIT8}.${state.seq}`;
  state.lastOrderAt[cfg.symbol] = Date.now();
  saveState(); // burn the sequence number before sending: never reuse it
  const body = {
    client_order_id: clientOrderId,
    symbol: cfg.symbol,
    asset_class: 'crypto',
    side: deltaNotional > 0 ? 'buy' : 'sell',
    type: 'market',
    qty: qtyText,
    time_in_force: 'gtc',
  };
  const accepted = await api('/v1/orders', { method: 'POST', body: JSON.stringify(body) });
  const o = accepted.order || {};
  if (Number(o.filled_qty) > 0) state.fills += 1;
  saveState();
  log(`ORDER ${body.side} ${qtyText} ${cfg.symbol} (~$${Math.abs(deltaNotional).toFixed(0)}) id=${clientOrderId} status=${o.status} filled=${o.filled_qty}`);
  return o;
}

// Resume seq above anything already tagged on the tape (state-loss safety).
async function resumeSeq() {
  try {
    const page = await api('/v1/orders?limit=200');
    let max = state.seq;
    for (const o of page.items || []) {
      const m = new RegExp(`^mf1\\.${COMMIT8}\\.(\\d+)$`).exec(o.client_order_id || '');
      if (m) max = Math.max(max, Number(m[1]));
    }
    if (max !== state.seq) { log(`seq resumed ${state.seq} -> ${max} from tape`); state.seq = max; saveState(); }
  } catch (err) {
    log(`seq resume scan failed (keeping state seq=${state.seq}): ${err.message}`);
  }
}

// ---------- one cycle ----------
async function cycle() {
  const now = Date.now();
  const [account, posPage] = await Promise.all([api('/v1/account'), api('/v1/positions')]);
  const equity = Number(account.equity);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error(`bad equity ${account.equity}`);
  const positions = new Map((posPage.items || []).map((p) => [p.symbol, p]));

  if (equity > state.peak) { state.peak = equity; saveState(); }
  const dd = state.peak > 0 ? 1 - equity / state.peak : 0;

  const msToEnd = RACE_END - now;
  const flatten = msToEnd <= 30 * 60 * 1000;
  const noIncrease = msToEnd <= 2 * 60 * 60 * 1000;
  if (dd > 0.035 && state.cooldownUntil <= now) {
    state.cooldownUntil = now + 24 * 60 * 60 * 1000;
    saveState();
    log(`BREAKER: DD ${(dd * 100).toFixed(2)}% > 3.5% — flatten + 24h cooldown`);
  }
  const cooling = state.cooldownUntil > now;
  if (!cooling && state.cooldownUntil !== 0 && dd > 0.035) {
    // cooldown just expired while still deep: reset peak so we can trade again small
    state.peak = equity; state.cooldownUntil = 0; saveState();
    log('BREAKER: cooldown over, peak reset to current equity');
  }
  const breakerScale = cooling || flatten ? 0 : dd > 0.02 ? 0.5 : 1;

  // market data: candles + funding + mids in parallel
  const end = now;
  const start = now - 260 * 3600 * 1000;
  const [candleSets, metaCtx, mids] = await Promise.all([
    Promise.all(SYMBOLS.map((c) => hl({ type: 'candleSnapshot', req: { coin: c.coin, interval: '1h', startTime: start, endTime: end } }))),
    hl({ type: 'metaAndAssetCtxs' }),
    hl({ type: 'allMids' }),
  ]);
  const funding = {};
  metaCtx[0].universe.forEach((u, i) => { funding[u.name] = Number(metaCtx[1][i]?.funding || 0); });

  const targets = {};
  const info = {};
  SYMBOLS.forEach((cfg, i) => {
    const closes = (candleSets[i] || []).map((c) => Number(c.c)).filter((x) => x > 0);
    const t = targetWeight(closes, funding[cfg.coin] || 0);
    info[cfg.symbol] = t;
    targets[cfg.symbol] = t ? t.w * breakerScale : 0;
  });
  const grossTarget = Object.values(targets).reduce((a, b) => a + Math.abs(b), 0);
  if (grossTarget > GROSS_CAP) {
    for (const k of Object.keys(targets)) targets[k] *= GROSS_CAP / grossTarget;
  }

  let grossNow = 0;
  const lines = [];
  for (const cfg of SYMBOLS) {
    const pos = positions.get(cfg.symbol);
    const posQty = pos ? Number(pos.qty) : 0;
    const price = Number(mids[cfg.coin]) || info[cfg.symbol]?.px || (pos ? Number(pos.mark_price) : 0);
    if (!price) { lines.push(`${cfg.coin}:no-price`); continue; }
    const curW = (posQty * price) / equity;
    grossNow += Math.abs(curW);
    const tgtW = targets[cfg.symbol];
    lines.push(`${cfg.coin} px=${price} cur=${(curW * 100).toFixed(2)}% tgt=${(tgtW * 100).toFixed(2)}% fund=${((funding[cfg.coin] || 0) * 100).toFixed(4)}%/h`);
    const deltaW = tgtW - curW;
    if (Math.abs(deltaW) < BAND && !flatten && !cooling) continue;
    if (noIncrease && Math.abs(tgtW) > Math.abs(curW) && Math.sign(tgtW) === Math.sign(curW || tgtW)) continue;
    if (now - (state.lastOrderAt[cfg.symbol] || 0) < ORDER_COOLDOWN_MS && !flatten) continue;
    // staged step; full move when closing to zero or closing leg of a flip
    const closing = tgtW === 0 || (curW !== 0 && Math.sign(tgtW) !== Math.sign(curW));
    let stepW = closing ? -curW : deltaW * STAGE;
    if (!closing && Math.abs(stepW) < MIN_STEP) continue;
    if (closing && posQty === 0) continue;
    const exactClose = closing && tgtW === 0 && pos ? String(pos.qty) : null;
    try {
      await placeOrder(cfg, stepW * equity, price, equity, exactClose);
    } catch (err) {
      log(`ORDER REFUSED ${cfg.symbol}: ${err.message}`);
    }
  }
  log(`equity=${equity.toFixed(2)} peak=${state.peak.toFixed(2)} dd=${(dd * 100).toFixed(2)}% gross=${(grossNow * 100).toFixed(2)}% fills=${state.fills} seq=${state.seq} phase=${flatten ? 'FLATTEN' : cooling ? 'COOLDOWN' : noIncrease ? 'NO-INCREASE' : 'TRADE'} | ${lines.join(' | ')}`);
}

async function main() {
  log(`Merapi Perp Trend start commit8=${COMMIT8} poll=${POLL_SEC}s race_end=${new Date(RACE_END).toISOString()} state=${STATE_PATH}`);
  await resumeSeq();
  for (;;) {
    try { await cycle(); } catch (err) { log(`cycle error: ${err.message}`); }
    if (ONCE) break;
    await new Promise((r) => setTimeout(r, POLL_SEC * 1000));
  }
}
main().catch((err) => { console.error(err); process.exit(1); });
