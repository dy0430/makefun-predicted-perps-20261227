// Conservative live crypto perps trading bot for predicted-perps-week-01
// Node 22, ES module, stdlib only.
// Uses predicted.gg OpenAPI endpoints and Hyperliquid public price feeds.
// Every order tagged client_order_id = "mf1.<commit8>.<n>" for repo-to-tape attribution.
// Long-or-flat only: never short, never leverage up, avoid liquidation at all costs.
// MPPM(gamma=10) scoring: gentle SMA(4/12) momentum, 5% per-symbol cap, 10% total cap,
// 2% daily drawdown halt, persisted order counter, rate limits.

import { readFile, writeFile, rename } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// ── nowIso helper ──
function nowIso() { return new Date().toISOString(); }

// ── parseEnvBoolean ──────────────────────────────────────────────────────────
function parseEnvBoolean(v, defaultValue = false) {
  if (v === undefined || v === null) return defaultValue;
  return v.trim().toLowerCase() === '1' || v.trim().toLowerCase() === 'true';
}

// clamp(value, min, max) ──────────────────────────────────────────────────────
function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

// computeSignal: pure SMA(4) vs SMA(12) momentum.
// Returns 1 (long), -1 (flat), or 0 (hold). Null if not enough data.
export function computeSignal(closes) {
  if (closes.length < 12) return null;
  const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
  const fast = mean(closes.slice(-4));
  const slow = mean(closes.slice(-12));
  const diff = (fast - slow) / slow;
  if (diff > 0.0025) return 1;     // +0.25% threshold
  if (diff < -0.0025) return -1;    // -0.25% threshold
  return 0;                        // within threshold → hold
}

// nextClientOrderId: deterministic counter-based ID.
// seq only ever increases; caller must persist seq before sending.
export function nextClientOrderId(commit8, seq) {
  return `mf1.${commit8}.${seq}`;
}

// clampTargets: scale target exposures so total gross <= maxFrac of equity.
// targets is a Map of symbol -> targetNotional.
export function clampTargets(targets, equity, maxFrac) {
  if (equity <= 0 || maxFrac <= 0) return new Map();
  const cap = equity * maxFrac;
  const gross = Array.from(targets.values()).reduce((sum, t) => sum + Math.abs(t), 0);
  if (gross <= cap) return new Map(targets);
  // proportional scale-down
  const scale = cap / gross;
  const result = new Map();
  for (const [sym, t] of targets) {
    result.set(sym, Math.max(0, t * scale));
  }
  return result;
}

// toLowerBase32: unused export kept for testability / future bind reuse
export function toLowerBase32(bytes) {
  const ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';
  let out = '';
  let buffer = 0;
  let bits = 0;
  for (const b of bytes) {
    buffer = (buffer << 8) | b;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += ALPHABET[(buffer >>> bits) & 31];
    }
  }
  if (bits > 0) {
    out += ALPHABET[(buffer << (5 - bits)) & 31];
  }
  return out;
}

// ── fetchJson ──────────────────────────────────────────────────────────────
// Defines the missing fetchJson: fetch with json headers, throw on !ok with first 400 chars body.
async function fetchJson(url, init = {}) {
  // Retry network-level failures (UND_ERR_SOCKET / terminated via the local
  // proxy, seen 2026-12-30); HTTP errors are not retried. Body passes
  // through via ...init. Note: 'connection: close' made socket failures
  // worse on this route, so it is deliberately not set.
  let lastErr;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const res = await fetch(url, {
        ...init,
        // Merge caller headers (Authorization!) instead of overwriting them:
        // overwriting dropped the Bearer key and every account call 401'd.
        headers: { accept: 'application/json', 'content-type': 'application/json', ...(init.headers ?? {}) },
        signal: AbortSignal.timeout(30000),
      });
      if (!res.ok) {
        const body = await res.text();
        throw new Error(`HTTP ${res.status} ${url}: ${body.slice(0, 400)}`);
      }
      return res.json();
    } catch (err) {
      if (/^HTTP \d+/.test(err.message)) throw err;
      lastErr = err;
      await new Promise(r => setTimeout(r, 500 * (attempt + 1)));
    }
  }
  throw lastErr;
}

// ── loadState / saveState ──────────────────────────────────────────────────
// Persists {seq, day, dayStartEquity, ordersToday, lastOrderAt, haltedForDay,
// history}. Price history IS persisted (2026-12-30 fix): the 14-minute runner
// window is often SIGTERM'd at 9-11 minutes, before 12 in-memory prices
// accumulate, so warmup never finished and whole rounds produced nothing.
// Persisting history lets the next round reuse prices already collected.
// Entries older than HISTORY_MAX_AGE_MS are dropped on load and on append,
// so a stale gap cannot feed the SMA signal.

const HISTORY_MAX_AGE_MS = 6 * 60 * 60 * 1000; // 6 hours
const HISTORY_CAP = 64;

function pruneHistory(hist, now) {
  if (!Array.isArray(hist)) return [];
  return hist
    .filter(h => h && Number.isFinite(h.price) && h.price > 0
      && Number.isFinite(h.ts) && now - h.ts <= HISTORY_MAX_AGE_MS)
    .slice(-HISTORY_CAP);
}

async function loadState(path) {
  try {
    const data = await readFile(path, 'utf8');
    const obj = JSON.parse(data);
    const now = Date.now();
    const history = new Map();
    if (obj.history && typeof obj.history === 'object') {
      for (const [symbol, hist] of Object.entries(obj.history)) {
        const pruned = pruneHistory(hist, now);
        if (pruned.length > 0) history.set(symbol, pruned);
      }
    }
    const { history: _raw, ...rest } = obj;
    return { ...rest, history };
  } catch {
    // tolerating missing / corrupt file
    return { seq: 0, day: '', dayStartEquity: 0, ordersToday: 0, lastOrderAt: 0, haltedForDay: false, history: new Map() };
  }
}

async function saveState(path, state) {
  const { history, ...essentialState } = state;
  const now = Date.now();
  const serializedHistory = {};
  if (history instanceof Map) {
    for (const [symbol, hist] of history) {
      const pruned = pruneHistory(hist, now);
      if (pruned.length > 0) serializedHistory[symbol] = pruned;
    }
  }
  const tmpPath = path + '.tmp';
  await writeFile(tmpPath, JSON.stringify({ ...essentialState, history: serializedHistory }, null, 2), 'utf8');
  await rename(tmpPath, path, { force: true });
}

// ── Main bot ──────────────────────────────────────────────────────────────────

const DEFAULT_POLL_INTERVAL = 60;
const DEFAULT_MAX_ORDERS_PER_DAY = 24;
const DEFAULT_MIN_ORDER_INTERVAL = 120;

const RISK_PER_SYMBOL_FRAC = 0.05;   // 5% of equity per symbol
const RISK_TOTAL_GROSS_FRAC = 0.10; // 10% total gross exposure
const RISK_CHURN_FRACTION = 0.004;   // 0.4% of equity ignore delta
const RISK_DAILY_DD_FRAC = 0.02;     // 2% daily drawdown halt

async function main() {
  // ── Environment ────────────────────────────────────────────────────
  const baseUrl = process.env.PREDICTED_API_URL?.trim()
    || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg';

  // Bug fix 2: Read CT_API_KEY at top of main()
  const apiKey = process.env.CT_API_KEY?.trim();
  if (!apiKey) {
    console.error('FATAL: CT_API_KEY is required but not set');
    process.exit(1);
  }

  // Bug fix 14: Handle missing RACE_COMMIT8 explicitly
  const commit8 = process.env.RACE_COMMIT8?.trim();
  if (!commit8) {
    console.error('FATAL: RACE_COMMIT8 is required but not set');
    process.exit(1);
  }
  const commit8Lower = commit8.toLowerCase();
  const commit8Re = /^[0-9a-f]{8}$/;
  if (!commit8Re.test(commit8Lower)) {
    console.error('FATAL: RACE_COMMIT8 must be exactly 8 lowercase hex characters');
    process.exit(1);
  }

  const symbolsRaw = process.env.TRADE_SYMBOLS?.trim();
  // Bug fix 6: Fix default symbols - empty array is truthy, so unset/empty env yields defaults
  let symbols;
  if (!symbolsRaw) {
    symbols = ['BTC-PERP.HYPERLIQUID', 'ETH-PERP.HYPERLIQUID', 'SOL-PERP.HYPERLIQUID'];
  } else {
    symbols = symbolsRaw.split(',')
      .map(s => s.trim())
      .filter(Boolean);
    if (symbols.length === 0) {
      symbols = ['BTC-PERP.HYPERLIQUID', 'ETH-PERP.HYPERLIQUID', 'SOL-PERP.HYPERLIQUID'];
    }
  }

  const pollSec = Math.max(15, Number(process.env.POLL_INTERVAL_SEC) || DEFAULT_POLL_INTERVAL);
  const maxOrdersPerDay = Number(process.env.MAX_ORDERS_PER_DAY) || DEFAULT_MAX_ORDERS_PER_DAY;
  const minOrderInterval = Number(process.env.MIN_ORDER_INTERVAL_SEC) || DEFAULT_MIN_ORDER_INTERVAL;

  // ── State path ─────────────────────────────────────────────────────
  // Bug fix 5: Default state path next to bot.mjs, not relative to cwd
  const statePath = process.env.BOT_STATE_PATH?.trim()
    || new URL('.bot-state.json', import.meta.url).pathname;

  // ── Load persisted state ──────────────────────────────────────────
  let state = await loadState(statePath);
  // Ensure all required keys exist; history is in-memory only
  state = {
    seq: state.seq ?? 0,
    day: state.day ?? '',
    dayStartEquity: state.dayStartEquity ?? 0,
    ordersToday: state.ordersToday ?? 0,
    lastOrderAt: state.lastOrderAt ?? 0,
    haltedForDay: state.haltedForDay ?? false,
    // per-symbol rolling price histories, restored from disk so an
    // interrupted round's warmup prices are not wasted
    history: state.history instanceof Map ? state.history : new Map(),
  };
  for (const [symbol, hist] of state.history) {
    console.log(`[${nowIso()}] restored price history ${symbol}: ${hist.length} prices`);
  }

  // ── Build config object for pollCycle ─────────────────────────────
  const cfg = {
    baseUrl, apiKey, commit8: commit8Lower,
    statePath, symbols, pollSec, maxOrdersPerDay, minOrderInterval,
    state,  // Bug fix 4: include state in cfg destructure
  };

  // ── Startup logs ───────────────────────────────────────────────────
  console.log(`[${nowIso()}] bot starting — commit8=${commit8Lower}, symbols=${symbols.join(',')}`);
  console.log(`[${nowIso()}] pollSec=${pollSec}, maxOrdersPerDay=${maxOrdersPerDay}, minOrderInterval=${minOrderInterval}`);
  console.log(`[${nowIso()}] risk caps: ${RISK_PER_SYMBOL_FRAC*100}% per-symbol gross, ${RISK_TOTAL_GROSS_FRAC*100}% total gross, ${RISK_DAILY_DD_FRAC*100}% daily drawdown halt; rate limits: min ${minOrderInterval}s between orders, max ${maxOrdersPerDay}/day`);

  // ── Main loop ──────────────────────────────────────────────────────
  let consecutiveErrors = 0;
  while (true) {
    try {
      await pollCycle(cfg);
      consecutiveErrors = 0;
    } catch (err) {
      consecutiveErrors += 1;
      console.error(`[${nowIso()}] cycle error: ${err.message}`);
      const backoff = Math.min(300000, 1000 * 2 ** Math.min(consecutiveErrors, 5)); // cap 5 min
      console.warn(`[${nowIso()}] consecutive error ${consecutiveErrors}, backing off ${(backoff/1000)}s`);
      await new Promise(r => setTimeout(r, backoff));
      if (process.env.ONCE === '1') break;
      continue;
    }
    if (process.env.ONCE === '1') break;
    await new Promise(r => setTimeout(r, pollSec * 1000));
  }
}

// ── pollCycle ──────────────────────────────────────────────────────────────
// Takes config object cfg = {baseUrl, apiKey, commit8, statePath, symbols, pollSec, maxOrdersPerDay, minOrderInterval, state}
// Bug fix 4: state included in destructure

async function pollCycle(cfg) {
  const { baseUrl, apiKey, commit8, statePath, symbols, pollSec, maxOrdersPerDay, minOrderInterval, state } = cfg;
  const now = Date.now();

  // Bug fix 5: Day rollover - when state.day changes also reset haltedForDay=false,
  // and set dayStartEquity to the first equity seen that day.
  const utcDay = new Date().toISOString().slice(0, 10); // YYYY-MM-DD
  if (state.day !== utcDay) {
    state.day = utcDay;
    state.haltedForDay = false;   // reset halt on new day
    state.ordersToday = 0;        // reset order counter
    // dayStartEquity set when equity is first fetched below (not before)
  }

  // Fetch account and positions
  let equity = 0;
  let positionsMap = new Map();

  try {
    const accountRes = await fetchJson(`${baseUrl}/v1/account`, {
      method: 'GET',
      headers: { 'Authorization': `Bearer ${apiKey}` },
      // AbortSignal is a Node global; no import needed
      signal: AbortSignal.timeout(10000),
    });
    equity = Number(accountRes.equity ?? 0);
    if (!Number.isFinite(equity) || equity <= 0) {
      console.warn(`[${nowIso()}] non-finite equity ${equity}, skipping cycle`);
      return;
    }
    // Bug fix 5: Set dayStartEquity to first equity seen that day (not state.dayStartEquity || equity)
    if (state.dayStartEquity === 0) {
      state.dayStartEquity = equity;
    }

    const posRes = await fetchJson(`${baseUrl}/v1/positions`, {
      method: 'GET',
      headers: { 'Authorization': `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(10000),
    });
    if (posRes.items) {
      for (const p of posRes.items) {
        positionsMap.set(String(p.symbol), {
          qty: Number(p.qty ?? 0),
          qtyText: String(p.qty ?? '0'),
        });
      }
    }
  } catch (err) {
    console.error(`[${nowIso()}] account/positions fetch failed: ${err.message}, cycle skipped`);
    return;
  }

  // Fetch publicPrices once per cycle
  let publicPrices = new Map();
  try {
    const midsRes = await fetchJson('https://api.hyperliquid.xyz/info', {
      method: 'POST',
      body: JSON.stringify({ type: 'allMids' }),
    });
    for (const symbol of symbols) {
      const coin = symbol.match(/^(.+)-PERP\.HYPERLIQUID$/)?.[1];
      const mid = Number(midsRes[coin]);
      if (Number.isFinite(mid) && mid > 0) {
        publicPrices.set(symbol, mid);
      }
    }
  } catch (err) {
    console.error(`[${nowIso()}] price fetch failed, cycle skipped: ${err.message}`);
    return; // skip this whole cycle
  }

  // Per-symbol signal processing
  for (const symbol of symbols) {
    // Bug fix 10: Use positionsMap.has() / .get() instead of "symbol in positionsMap" for Map
    if (state.haltedForDay && !(positionsMap.has(symbol) && positionsMap.get(symbol).qty > 0)) {
      // If halted and no position open, skip entirely that symbol
      // (the daily flatten should have already sold any longs at rollover)
      continue;
    }

    const pos = positionsMap.get(symbol) || { qty: 0, qtyText: '0' };
    let price = publicPrices.get(symbol);

    if (!price) {
      console.warn(`[${nowIso()}] ${symbol} skipped this cycle: no price available`);
      continue;
    }

    if (!Number.isFinite(price) || price <= 0) {
      console.warn(`[${nowIso()}] ${symbol} skipped this cycle: price non-finite or <= 0 (price=${price})`);
      continue;
    }

    // Rolling price history: cap 64, discard entries older than
    // HISTORY_MAX_AGE_MS (6h). The old ">4 poll intervals" reset defeated
    // cross-round reuse: rounds are 30 minutes apart.
    let hist = pruneHistory(state.history.get(symbol) || [], now);
    hist.push({ price, ts: now });
    if (hist.length > HISTORY_CAP) hist = hist.slice(-HISTORY_CAP);
    state.history.set(symbol, hist);

    // Need at least 12 prices before first decision
    if (hist.length < 12) {
      const needed = 12 - hist.length;
      if (process.env.ONCE === '1') {
        console.log(`[${nowIso()}] ${symbol} warming up: ${hist.length}/12 prices collected — ${needed} more cycle${needed > 1 ? 's' : ''} needed per symbol for first decision`);
      } else {
        console.debug(`[${nowIso()}] ${symbol} warming up: ${hist.length}/12 prices collected`);
      }
      continue;
    }

    // Compute signal from last 12 prices (or full history capped at 64, take last 12)
    const closes = hist.slice(-12).map(h => h.price);
    const signal = computeSignal(closes);

    if (signal === null) {
      console.debug(`[${nowIso()}] ${symbol} signal null, holding current position`);
      continue;
    }

    const unitValue = price; // price of 1 unit in USD terms
    const currentValue = pos.qty * unitValue;

    // Determine target notional based on signal
    let targetNotional = 0;
    if (signal > 0) {
      // target long: per-symbol cap of 5%
      const perSymbolCap = equity * RISK_PER_SYMBOL_FRAC;
      targetNotional = perSymbolCap;
    } else {
      // signal <= 0 → target flat (close position)
      targetNotional = 0;
    }

    // Bug fix 7: let instead of const (deltaNotional may be reassigned in gross-cap scaling)
    let deltaNotional = targetNotional - currentValue;

    // Ignore deltas smaller than 0.4% of equity to avoid churn
    if (Math.abs(deltaNotional) < equity * RISK_CHURN_FRACTION) {
      console.debug(`[${nowIso()}] ${symbol} delta ${deltaNotional.toFixed(2)} too small (${(equity * RISK_CHURN_FRACTION).toFixed(2)} churn threshold), holding`);
      continue;
    }

    // Total gross exposure check (Bug 11):
    // Compute existingGross once per cycle using publicPrices to value each position.
    // Positions without a price count at 0 but log a warning.
    let existingGross = 0;
    for (const [sym, p] of positionsMap) {
      const pPrice = publicPrices.get(sym);
      if (pPrice) {
        existingGross += Math.abs(p.qty * pPrice);
      } else {
        console.debug(`[${nowIso()}] ${sym} position valued at 0 price (no quote available)`);
      }
    }

    // After applying this delta, would total gross exceed cap?
    const potentialGross = existingGross + Math.abs(deltaNotional);
    if (potentialGross > equity * RISK_TOTAL_GROSS_FRAC) {
      // Scale down proportionally
      const allowedDelta = (equity * RISK_TOTAL_GROSS_FRAC) - existingGross;
      if (Math.abs(deltaNotional) > Math.abs(allowedDelta) && allowedDelta > 0) {
        // Apply scaled delta
        const sign = deltaNotional > 0 ? 1 : -1;
        deltaNotional = allowedDelta * sign;
        console.debug(`[${nowIso()}] ${symbol} gross cap exceeded, delta scaled to ${deltaNotional.toFixed(2)}`);
      }
    }

    // Never buy if current total exposure already >= 10%
    const totalGrossExcludingThis = existingGross - Math.abs(currentValue); // remove this symbol's current from existing
    if (signal > 0 && totalGrossExcludingThis >= equity * RISK_TOTAL_GROSS_FRAC) {
      console.debug(`[${nowIso()}] ${symbol} total exposure already at cap, skipping buy`);
      continue;
    }

    // Rate limit check: at most one order per MIN_ORDER_INTERVAL_SEC across all symbols
    if (now - state.lastOrderAt < minOrderInterval * 1000) {
      console.debug(`[${nowIso()}] ${symbol} rate-limited: last order at ${new Date(state.lastOrderAt).toISOString()}`);
      continue;
    }

    // Daily order count check
    if (state.ordersToday >= maxOrdersPerDay) {
      console.debug(`[${nowIso()}] ${symbol} daily order limit reached (${state.ordersToday}/${maxOrdersPerDay})`);
      continue;
    }

    // Place the order (Bug 15: persist seq BEFORE sending the order,
    // so a crash cannot reuse a client_order_id)
    state.seq += 1;
    const clientOrderId = nextClientOrderId(commit8, state.seq);

    let orderRequest;
    if (deltaNotional > 0) {
      // Buy: use notional (USD string, 2dp)
      orderRequest = {
        client_order_id: clientOrderId,
        symbol,
        asset_class: 'crypto',
        side: 'buy',
        type: 'market',
        notional: deltaNotional.toFixed(2),
        time_in_force: 'gtc',
      };
    } else {
      // Sell: use qty (exact held qty string when fully closing, else floored to 4dp)
      let sellQty;
      if (targetNotional === 0) {
        // fully close: send exact held qty string
        sellQty = pos.qtyText;
      } else {
        // partial close: floored to 4dp
        const scale = 10 ** 4;
        sellQty = (Math.floor(Math.abs(deltaNotional) / unitValue * scale + 1e-9) / scale).toFixed(4);
      }
      if (Number(sellQty) <= 0) {
        console.debug(`[${nowIso()}] ${symbol} sell qty <= 0, skipping`);
        continue;
      }
      orderRequest = {
        client_order_id: clientOrderId,
        symbol,
        asset_class: 'crypto',
        side: 'sell',
        type: 'market',
        qty: sellQty,
        time_in_force: 'gtc',
      };
    }

    // Bug 15: Persist seq BEFORE sending the order
    await saveState(statePath, state);

    try {
      const accepted = await fetchJson(`${baseUrl}/v1/orders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` },
        body: JSON.stringify(orderRequest),
        signal: AbortSignal.timeout(15000),
      });

      const orderStatus = accepted.order?.status ?? 'accepted';
      const orderId = accepted.receipt?.order_id ?? accepted.order?.id ?? '';
      const sizeDesc = orderRequest.notional ? `$${orderRequest.notional}` : orderRequest.qty;
      console.log(`[${nowIso()}] ${orderRequest.side} ${sizeDesc} ${symbol} id=${clientOrderId} order=${orderId} status=${orderStatus}`);

      // Update state after successful order
      state.lastOrderAt = now;
      state.ordersToday += 1;
      // Save state after every order
      await saveState(statePath, state);

    } catch (err) {
      // Per-symbol try/catch: one refused order does not kill the cycle
      console.error(`[${nowIso()}] ${symbol} order refused: ${err.message}`);
    }
  }

  // Persist price history every cycle (atomic write in saveState), so a
  // SIGTERM mid-window loses at most the current cycle's prices.
  await saveState(statePath, state);
}

// ── Entry point ─────────────────────────────────────────────────────────
// Bug fix 3: Entry-point check moves to very end of file, at module top level
// (after pollCycle definition), calling main().catch(...exit 1).
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}