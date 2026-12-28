// Selaras Basis Desk — live crypto spot+perp paper bot for
// predicted-crypto-week-02 (predicted.gg, Witnessed Ghost League).
//
// Objective: annualized MPPM(gamma=10) over the 8 UTC calendar-day splits of
// the race window, paid only above the cash par floor (MPPM > 0), one
// liquidation scores the -100 floor. Gamma 10 punishes variance
// quadratically ((gamma/2)*sigma^2), so the winning shape is small, steady,
// near-zero-variance excess return — not directional PnL. The early leaders
// of this race are delta-neutral carry desks; this bot runs the same physics
// with explicit funding gating and volatility brakes:
//
//   * Delta-neutral basis pairs on BTC, ETH, SOL: long the spot coin
//     (<BASE>-USD, paid in full, no funding) and short the same notional of
//     <BASE>-PERP.HYPERLIQUID. Net delta ~0, so price moves cancel; the
//     return stream is the hourly perp funding paid to shorts while funding
//     is positive (Hyperliquid baseline funding is +0.00125%/hour, about
//     +0.03%/day on perp notional).
//   * Funding gate (live Hyperliquid metaAndAssetCtxs): a pair is held only
//     while its funding is non-negative for shorts. Sizing scales with the
//     funding rate: >= 0.002%/h -> 18% of equity per leg, >= 0.0008%/h ->
//     14%, positive but thin -> 7%, negative -> pair closed (shorts would
//     pay funding; spot cannot be shorted, so there is no flipped trade).
//     If the funding feed is unreachable, existing pairs are held and no
//     new pair is opened blind.
//   * Volatility brake: 24h realized vol from Kraken 15m closes; above 6%
//     daily vol a pair's target halves, above 10% it quarters. Basis risk
//     (spot vs perp mark divergence) grows with vol, so size shrinks.
//   * Hard caps: 45% of equity total spot, 18% per leg, orders chunked at
//     $2,000 (2% of starting equity, far under the 25%-of-equity venue
//     per-order cap). Perp gross never exceeds spot held, effective
//     leverage < 0.5x: liquidation is structurally out of reach.
//   * Drawdown brakes (each UTC day is one MPPM split): flatten + 6h
//     cooldown if equity falls 0.35% from peak; flatten + halt to the next
//     UTC day below -0.25% day PnL; lock a green day by flattening in its
//     last 45 minutes above +0.12%. Flatten 15 minutes before race end.
//   * Hedge maintenance: each leg is rebalanced toward its target with a
//     $500 minimum delta, so the hedge ratio stays near 1.0 without churn;
//     funding drag and fees punish hyperactive flipping.
//
// Prices: Kraken public 15m OHLC (predicted.gg serves no quotes; Kraken
// spot tracks the same underlyings). Funding: Hyperliquid public info API.
// Orders: POST https://api.predicted.gg/v1/orders, asset_class "crypto",
// every order tagged mf1.<commit8>.<n> with a persisted counter.
// Credentials and state live in mode-600 files OUTSIDE the repo.

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const API = 'https://api.predicted.gg';
const RACE_END = Date.parse('2027-01-04T21:54:00Z');
const PAIRS = [
  { base: 'BTC', spot: 'BTC-USD', perp: 'BTC-PERP.HYPERLIQUID', kraken: 'XBTUSD' },
  { base: 'ETH', spot: 'ETH-USD', perp: 'ETH-PERP.HYPERLIQUID', kraken: 'ETHUSD' },
  { base: 'SOL', spot: 'SOL-USD', perp: 'SOL-PERP.HYPERLIQUID', kraken: 'SOLUSD' },
];
const MAX_SPOT_TOTAL = 0.45, MAX_LEG = 0.18, MIN_DELTA = 500, CHUNK = 2000;
const DD_GUARD = 0.0035, DAY_STOP = -0.0025, DAY_LOCK = 0.0012;

const credPath = resolve(process.env.PREDICTED_CREDENTIALS || resolve(HERE, '../../predicted-credentials.json'));
const statePath = resolve(process.env.BOT_STATE || resolve(HERE, '../../bot-state.json'));
const commit8 = (process.env.RACE_COMMIT8 || readFileSync(resolve(HERE, '../../race-commit8.txt'), 'utf8')).trim().toLowerCase();
const apiKey = JSON.parse(readFileSync(credPath, 'utf8')).api_key;

const loadState = () => existsSync(statePath)
  ? JSON.parse(readFileSync(statePath, 'utf8'))
  : { seq: 0, peak: 0, haltUntil: 0, day: '', dayStartEquity: 0, log: [] };
const saveState = (s) => writeFileSync(statePath, JSON.stringify(s, null, 2));

async function api(path, init = {}) {
  const res = await fetch(API + path, {
    ...init, signal: AbortSignal.timeout(30000),
    headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${path} HTTP ${res.status}: ${JSON.stringify(body).slice(0, 240)}`);
  return body;
}

// Live hourly funding per base from Hyperliquid; null when unreachable.
async function fundingRates() {
  try {
    const res = await fetch('https://api.hyperliquid.xyz/info', {
      method: 'POST', signal: AbortSignal.timeout(20000),
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'metaAndAssetCtxs' }),
    });
    const [meta, ctxs] = await res.json();
    const out = {};
    meta.universe.forEach((u, i) => { out[u.name] = Number(ctxs[i]?.funding); });
    return out;
  } catch (e) {
    console.warn(`funding feed down: ${e.message}`);
    return null;
  }
}

async function krakenDailyVol(pair) {
  const res = await fetch(`https://api.kraken.com/0/public/OHLC?pair=${pair}&interval=15`,
    { signal: AbortSignal.timeout(20000) });
  const doc = await res.json();
  const key = Object.keys(doc.result || {}).find((k) => k !== 'last');
  const closes = (doc.result?.[key] || []).map((r) => Number(r[4]));
  if (closes.length < 97) return { vol: 0.03, price: closes.at(-1) || 0 };
  const rets = [];
  for (let i = closes.length - 96; i < closes.length; i++) rets.push(Math.log(closes[i] / closes[i - 1]));
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const vol = Math.sqrt(rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length) * Math.sqrt(96);
  return { vol, price: closes.at(-1) };
}

// Target fraction of equity per leg from funding + vol. Negative funding
// closes the pair; unknown funding holds whatever is already on.
function legTarget(funding, vol, currentFrac) {
  if (funding === null || Number.isNaN(funding)) return currentFrac;
  if (funding < 0) return 0;
  let frac = funding >= 0.00002 ? 0.18 : funding >= 0.000008 ? 0.14 : 0.07;
  if (vol > 0.10) frac *= 0.25;
  else if (vol > 0.06) frac *= 0.5;
  return Math.min(frac, MAX_LEG);
}

async function placeOrder(state, symbol, side, usdOrQty, isQty) {
  if (process.env.DRY_RUN === '1') {
    console.log(`DRY ${side} ${symbol} ${isQty ? usdOrQty : '$' + usdOrQty.toFixed(0)}`);
    return { order: { status: 'dry' } };
  }
  state.seq += 1;
  const body = {
    client_order_id: `mf1.${commit8}.${state.seq}`,
    symbol, asset_class: 'crypto', side, type: 'market', time_in_force: 'gtc',
    ...(isQty ? { qty: String(usdOrQty) } : { notional: usdOrQty.toFixed(2) }),
  };
  let acc;
  try {
    acc = await api('/v1/orders', { method: 'POST', body: JSON.stringify(body) });
  } catch (e) {
    if (/volume_cap/.test(e.message) && (isQty ? Number(usdOrQty) > 0 : usdOrQty > 250)) {
      console.warn(`volume_cap ${symbol}, halving`);
      return placeOrder(state, symbol, side, isQty ? (Number(usdOrQty) / 2).toFixed(8) : usdOrQty / 2, isQty);
    }
    console.warn(`order refused ${symbol}: ${e.message.slice(0, 160)}`);
    return null;
  }
  const o = acc.order || {};
  const fill = [o.filled_qty, o.avg_fill_price || o.fill_price || o.price]
    .filter((v) => v !== undefined && v !== null).join('@');
  const line = `${new Date().toISOString()} ${side} ${symbol} ${isQty ? usdOrQty : '$' + usdOrQty.toFixed(0)} id=${body.client_order_id} status=${o.status}${fill ? ' fill=' + fill : ''}`;
  console.log(line);
  state.log.push(line); state.log = state.log.slice(-300);
  saveState(state);
  return acc;
}

async function tick() {
  const state = loadState();
  const now = Date.now();
  const account = await api('/v1/account');
  const equity = Number(account.equity);
  const posDoc = await api('/v1/positions');
  const positions = new Map((posDoc.items || []).map((p) => [p.symbol, p]));
  const day = new Date(now).toISOString().slice(0, 10);
  if (state.day !== day) { state.day = day; state.dayStartEquity = equity; state.peak = equity; }
  if (!state.dayStartEquity) state.dayStartEquity = equity;
  state.peak = Math.max(state.peak || 0, equity);
  const dayPnl = equity - state.dayStartEquity;
  const minsToMidnight = (Date.parse(day + 'T24:00:00Z') - now) / 60000;
  console.log(`[${new Date(now).toISOString()}] equity=${equity.toFixed(2)} dayPnl=${dayPnl.toFixed(2)} fees=${account.fees_total} funding=${account.funding_total} pos=${positions.size} seq=${state.seq}`);

  const posUsd = (sym) => {
    const p = positions.get(sym);
    return p ? Number(p.qty) * Number(p.mark_price || p.avg_cost || 0) : 0;
  };
  const flatten = async (why) => {
    // Perp legs first: never sit naked long spot longer than one order.
    for (const pair of PAIRS) {
      const p = positions.get(pair.perp);
      if (p && Number(p.qty) !== 0) {
        await placeOrder(state, pair.perp, Number(p.qty) < 0 ? 'buy' : 'sell', Math.abs(Number(p.qty)), true);
        positions.delete(pair.perp);
      }
    }
    for (const [sym, p] of [...positions]) {
      const qty = Number(p.qty);
      if (qty > 0) await placeOrder(state, sym, 'sell', Math.abs(qty), true);
      else if (qty < 0) await placeOrder(state, sym, 'buy', Math.abs(qty), true);
      positions.delete(sym);
    }
    console.log(`flattened: ${why}`);
  };

  if (now >= RACE_END - 15 * 60000) { await flatten('race end'); saveState(state); return; }
  if (positions.size && minsToMidnight < 45 && dayPnl > DAY_LOCK * equity) {
    await flatten(`day lock pnl=${dayPnl.toFixed(0)}`);
    state.haltUntil = now + minsToMidnight * 60000; saveState(state); return;
  }
  if (positions.size && dayPnl < DAY_STOP * equity) {
    await flatten(`day stop pnl=${dayPnl.toFixed(0)}`);
    state.haltUntil = Date.parse(day + 'T24:00:00Z'); saveState(state); return;
  }
  if (positions.size && state.peak > 0 && equity < state.peak * (1 - DD_GUARD)) {
    await flatten('drawdown guard');
    state.haltUntil = now + 6 * 3600000; state.peak = equity; saveState(state); return;
  }
  if (now < (state.haltUntil || 0)) { console.log('halted (cooldown)'); saveState(state); return; }

  const funding = await fundingRates();
  const targets = new Map(); // symbol -> signed USD target
  let spotTotal = 0;
  for (const pair of PAIRS) {
    let vol = 0.03;
    try { ({ vol } = await krakenDailyVol(pair.kraken)); }
    catch (e) { console.warn(`vol ${pair.base}: ${e.message}`); }
    const f = funding ? funding[pair.base] : null;
    const curFrac = Math.abs(posUsd(pair.spot)) / equity;
    let frac = legTarget(f, vol, curFrac);
    frac = Math.min(frac, Math.max(0, MAX_SPOT_TOTAL - spotTotal));
    spotTotal += frac;
    targets.set(pair.spot, frac * equity);
    targets.set(pair.perp, -frac * equity);
    console.log(`${pair.base} funding=${f === null || f === undefined ? 'n/a' : (f * 100).toFixed(5) + '%/h'} vol=${(vol * 100).toFixed(1)}% targetLeg=${(frac * 100).toFixed(1)}% spotNow=$${posUsd(pair.spot).toFixed(0)} perpNow=$${posUsd(pair.perp).toFixed(0)}`);
  }

  // Adjust perp shorts first when shrinking, spot first when growing, so
  // the book is never net-long beyond one chunk during transitions.
  const adjust = async (sym, targetUsd) => {
    const cur = posUsd(sym);
    let delta = targetUsd - cur;
    if (Math.abs(delta) < MIN_DELTA) return;
    // Closing/reducing uses qty (exact), opening/adding uses notional.
    if (Math.sign(delta) !== Math.sign(cur) && cur !== 0 && Math.abs(delta) >= Math.abs(cur)) {
      const p = positions.get(sym);
      await placeOrder(state, sym, Number(p.qty) > 0 ? 'sell' : 'buy', Math.abs(Number(p.qty)), true);
      positions.delete(sym);
      delta = targetUsd;
      if (Math.abs(delta) < MIN_DELTA) return;
    }
    const side = delta > 0 ? 'buy' : 'sell';
    let left = Math.abs(delta);
    while (left >= MIN_DELTA) {
      const chunk = Math.min(CHUNK, left);
      if (!(await placeOrder(state, sym, side, chunk, false))) break;
      left -= chunk;
      // Refresh the leg's mark-based size is unnecessary: chunks are USD.
    }
  };
  for (const pair of PAIRS) {
    const spotT = targets.get(pair.spot), perpT = targets.get(pair.perp);
    if (spotT < Math.abs(posUsd(pair.spot))) { await adjust(pair.perp, perpT); await adjust(pair.spot, spotT); }
    else { await adjust(pair.spot, spotT); await adjust(pair.perp, perpT); }
  }
  saveState(state);
}

tick().catch((e) => { console.error(`tick error: ${e.message}`); process.exit(1); });
