// Deepcoin swap positions panel helpers for the 看行情 page (T-70).
// Pure functions only (no DOM, no fetch): tests/review-market-positions.test.mjs runs every function here with node.

export const POSITIONS_ENDPOINT = '/review/market/positions';
export const POSITIONS_POLL_MS = 5000;
export const POSITIONS_TICKER_MS = 10000;

/** `BTC-USDT-SWAP` / `BTCUSDT` -> `BTC` for the compact left-column row. */
export function positionBase(instIdOrSymbol) {
  const raw = String(instIdOrSymbol ?? '').toUpperCase().trim();
  return raw.replace(/-USDT(-SWAP)?$/, '').replace(/USDT$/, '') || raw;
}

/** Watchlist quote key for a Deepcoin swap position (`deepcoin|swap|BTC-USDT-SWAP`). */
export function positionWatchKey(instId) {
  return `deepcoin|swap|${String(instId ?? '').toUpperCase().trim()}`;
}

function readPriceEntry(entry) {
  const value = typeof entry === 'object' && entry !== null ? (entry.price ?? entry.last) : entry;
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? num : null;
}

/**
 * Resolve the current price for one position in priority order:
 * 1. `livePrice` if the active chart is this Deepcoin swap instrument
 * 2. `quotes` Map (live WS/watchlist quote for `deepcoin|swap|<inst_id>`)
 * 3. `tickers` Map (10-second REST fallback for instruments not in the watchlist)
 * 4. `position.mark_px` from the positions endpoint itself
 */
export function resolvePositionPrice(position, { quotes, tickers, livePrice, liveInstId } = {}) {
  const instId = String(position?.inst_id ?? '').toUpperCase().trim();
  if (instId && liveInstId === instId) {
    const live = Number(livePrice);
    if (Number.isFinite(live) && live > 0) return live;
  }
  const key = positionWatchKey(instId);
  const fromQuotes = quotes instanceof Map ? readPriceEntry(quotes.get(key)) : readPriceEntry(quotes?.[key]);
  if (fromQuotes !== null) return fromQuotes;
  const fromTickers = tickers instanceof Map ? readPriceEntry(tickers.get(instId)) : readPriceEntry(tickers?.[instId]);
  if (fromTickers !== null) return fromTickers;
  const mark = Number(position?.mark_px);
  return Number.isFinite(mark) && mark > 0 ? mark : null;
}

/**
 * Floating PnL (USDT) and direction-adjusted price change (%) for one position:
 * - long:  pnl = (price - avg_px) * qty, pct = (price - avg_px) / avg_px * 100
 * - short: pnl = (avg_px - price) * qty, pct = (avg_px - price) / avg_px * 100
 */
export function calcPositionPnl(position, currentPrice) {
  const avgPx = Number(position?.avg_px);
  const qty = Number(position?.qty);
  const side = String(position?.side ?? '').toLowerCase();
  const rawPrice = Number(currentPrice);
  const markPx = Number(position?.mark_px);
  const price = Number.isFinite(rawPrice) && rawPrice > 0
    ? rawPrice
    : (Number.isFinite(markPx) && markPx > 0 ? markPx : null);
  if (price === null || !Number.isFinite(avgPx) || avgPx <= 0 || !Number.isFinite(qty) || qty <= 0
      || (side !== 'long' && side !== 'short')) {
    return { price, pnl: null, pct: null };
  }
  const diff = side === 'short' ? avgPx - price : price - avgPx;
  return { price, pnl: diff * qty, pct: (diff / avgPx) * 100 };
}

/** Compute per-row PnL and total floating PnL across all positions. */
export function summarizePositions(positions, priceSource = {}) {
  const list = Array.isArray(positions) ? positions : [];
  let total = 0;
  let pricedCount = 0;
  const rows = list.map(pos => {
    const current = resolvePositionPrice(pos, priceSource);
    const { price, pnl, pct } = calcPositionPnl(pos, current);
    if (Number.isFinite(pnl)) {
      total += pnl;
      pricedCount += 1;
    }
    return { ...pos, current_price: price, pnl, pct };
  });
  return {
    rows,
    total: pricedCount > 0 ? total : (list.length === 0 ? 0 : null),
    pricedCount,
  };
}

function toFiniteNumber(value) {
  if (value === null || value === undefined || typeof value === 'boolean' || value === '') return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

/** Format a signed USDT value to 2 decimals (`+12.34`, `-5.67`, `0.00`, or `—`). */
export function formatSignedUsdt(value) {
  const num = toFiniteNumber(value);
  if (num === null) return '—';
  const rounded = Math.round(num * 100) / 100;
  if (rounded === 0) return '0.00';
  return `${rounded > 0 ? '+' : '-'}${Math.abs(rounded).toFixed(2)}`;
}

/** Format a signed percentage to 2 decimals (`+1.23%`, `-0.45%`, `0.00%`, or `—`). */
export function formatSignedPct(value) {
  const num = toFiniteNumber(value);
  if (num === null) return '—';
  const rounded = Math.round(num * 100) / 100;
  if (rounded === 0) return '0.00%';
  return `${rounded > 0 ? '+' : '-'}${Math.abs(rounded).toFixed(2)}%`;
}

/** Format coin quantity cleanly without trailing zeros. */
export function formatQty(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return '—';
  return Number(num.toFixed(6)).toString();
}

/** Position `inst_id`s that currently lack a live quote in `quotes` (so the 10s ticker fallback is needed). */
export function missingQuoteInstIds(positions, quotes) {
  const missing = [];
  for (const pos of Array.isArray(positions) ? positions : []) {
    const instId = String(pos?.inst_id ?? '').toUpperCase().trim();
    if (!instId) continue;
    const key = positionWatchKey(instId);
    const price = quotes instanceof Map ? readPriceEntry(quotes.get(key)) : readPriceEntry(quotes?.[key]);
    if (price === null) missing.push(instId);
  }
  return missing;
}
