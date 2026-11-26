// Deepcoin swap positions panel helpers for the 看行情 page (T-70).
// Pure functions only (no DOM, no fetch): tests/review-market-positions.test.mjs runs every function here with node.

export const POSITIONS_ENDPOINT = '/review/market/positions';
// The private push (Position / Trade frames -> a forced REST read) carries changes over in about a second through the
// long poll below, so the plain poll is only the fallback for a push that is down.
export const POSITIONS_POLL_MS = 20000;
// A position snapshot older than this counts as unreadable: two plain polls plus a 5 s margin, so one late poll (or a
// momentarily silent push) never greys the 做多/做空 buttons. Derived from POSITIONS_POLL_MS so it cannot drift again.
export const POSITIONS_STALE_MS = POSITIONS_POLL_MS * 2 + 5000;
export const POSITIONS_WAIT_ENDPOINT = '/review/market/positions/wait';
// Retry delays of a failed long poll (Jesse restarting, a dropped network), the same steps as the fills wait.
export const POSITIONS_WAIT_BACKOFF = [2000, 5000, 10000];
export const POSITIONS_TICKER_MS = 10000;
export const POSITIONS_WS_STALE_MS = 15000;
export const POSITIONS_FILL_COALESCE_MS = 500;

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

function readQuoteEntry(entry) {
  const price = readPriceEntry(entry);
  const rawAt = typeof entry === 'object' && entry !== null ? (entry.updatedAt ?? entry.ts) : null;
  const numAt = rawAt === null || rawAt === undefined ? NaN : Number(rawAt);
  return { price, updatedAt: Number.isFinite(numAt) ? numAt : null };
}

/** True when the WS is connected and the quote has a valid price received within `staleMs`. */
export function isQuoteFresh(entry, { wsConnected = true, now = Date.now(), staleMs = POSITIONS_WS_STALE_MS } = {}) {
  if (!wsConnected) return false;
  const { price, updatedAt } = readQuoteEntry(entry);
  if (price === null) return false;
  if (updatedAt !== null && now - updatedAt > staleMs) return false;
  return true;
}

/**
 * Resolve the current price for one position in priority order:
 * 1. `livePrice` if the active chart is this Deepcoin swap instrument
 * 2. Fresh `quotes` Map (live WS quote for `deepcoin|swap|<inst_id>`, within `staleMs` when `wsConnected` is given)
 * 3. `tickers` Map (10-second REST fallback when WS is disconnected or stale >15s)
 * 4. Stale `quotes` (if any) -> `position.mark_px` from the positions endpoint itself
 */
export function resolvePositionPrice(
  position,
  { quotes, tickers, livePrice, liveInstId, wsConnected, now = Date.now(), staleMs = POSITIONS_WS_STALE_MS } = {},
) {
  const instId = String(position?.inst_id ?? '').toUpperCase().trim();
  if (instId && liveInstId === instId) {
    const live = Number(livePrice);
    if (Number.isFinite(live) && live > 0) return live;
  }
  const key = positionWatchKey(instId);
  const rawQuote = quotes instanceof Map ? quotes.get(key) : quotes?.[key];
  const fromQuotes = readPriceEntry(rawQuote);
  const fromTickers = tickers instanceof Map ? readPriceEntry(tickers.get(instId)) : readPriceEntry(tickers?.[instId]);
  if (wsConnected === undefined) {
    if (fromQuotes !== null) return fromQuotes;
    if (fromTickers !== null) return fromTickers;
  } else {
    if (isQuoteFresh(rawQuote, { wsConnected, now, staleMs })) return fromQuotes;
    if (fromTickers !== null) return fromTickers;
    if (fromQuotes !== null) return fromQuotes;
  }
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
    return { price, pnl: null, pct: null, diff: null };
  }
  const diff = side === 'short' ? avgPx - price : price - avgPx;
  return { price, pnl: diff * qty, pct: (diff / avgPx) * 100, diff };
}

/**
 * 总持仓: coin quantity summed per coin and side (`[{base:'BTC', side:'short', qty:0.5}, ...]`), long before short for
 * each coin, coins in the order they first appear. Rows with no usable quantity are ignored. Sums are rounded to 6
 * decimals so that adding 0.1 + 0.2 does not show 0.30000000000000004.
 */
export function aggregatePositions(positions) {
  const sums = new Map();
  for (const pos of Array.isArray(positions) ? positions : []) {
    const qty = Number(pos?.qty);
    if (!Number.isFinite(qty) || qty <= 0) continue;
    const side = pos?.side === 'short' ? 'short' : 'long';
    const base = positionBase(pos?.inst_id ?? pos?.symbol);
    const key = `${base}|${side}`;
    sums.set(key, { base, side, qty: (sums.get(key)?.qty ?? 0) + qty });
  }
  const order = [...new Set([...sums.values()].map(item => item.base))];
  return [...sums.values()]
    .map(item => ({ ...item, qty: Math.round(item.qty * 1e6) / 1e6 }))
    .sort((a, b) => order.indexOf(a.base) - order.indexOf(b.base) || (a.side === b.side ? 0 : a.side === 'long' ? -1 : 1));
}

/** Compute per-row PnL and total floating PnL across all positions. */
export function summarizePositions(positions, priceSource = {}) {
  const list = Array.isArray(positions) ? positions : [];
  let total = 0;
  let pricedCount = 0;
  let diffWeighted = 0;
  let diffQty = 0;
  const bases = new Set();
  const rows = list.map(pos => {
    const current = resolvePositionPrice(pos, priceSource);
    const { price, pnl, pct, diff } = calcPositionPnl(pos, current);
    if (Number.isFinite(pnl)) {
      total += pnl;
      pricedCount += 1;
      diffWeighted += diff * Number(pos.qty);
      diffQty += Number(pos.qty);
      bases.add(positionBase(pos.inst_id ?? pos.symbol));
    }
    return { ...pos, current_price: price, pnl, pct, diff };
  });
  return {
    rows,
    total: pricedCount > 0 ? total : (list.length === 0 ? 0 : null),
    pricedCount,
    // 价差 mode's 合计: the quantity-weighted average price difference per coin. It only means something when every
    // priced position is the same coin (a BTC point and an ETH point cannot be averaged), otherwise null.
    avgDiff: bases.size === 1 && diffQty > 0 ? diffWeighted / diffQty : null,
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

/** Signed price difference for the 价差 display mode: up to 2 decimals, trailing zeros dropped (`+33`, `-0.5`, `0`, or `—`). */
export function formatSignedPrice(value) {
  const num = toFiniteNumber(value);
  if (num === null) return '—';
  const rounded = Math.round(num * 100) / 100;
  if (rounded === 0) return '0';
  return `${rounded > 0 ? '+' : '-'}${Number(Math.abs(rounded).toFixed(2))}`;
}

/** Position P&L display mode kept in localStorage: `usdt` (money, default) or `diff` (price difference per coin). */
export const PNL_MODE_KEY = 'jesse.market.pnlmode.v1';
export function readPnlMode(storage) {
  try { return storage?.getItem(PNL_MODE_KEY) === 'diff' ? 'diff' : 'usdt'; } catch { return 'usdt'; }
}

/** Translate-free helper: the signed value + the direction class (` up` / ` down` / ``) to show for a P&L number. */
export function pnlDirection(value) {
  return value > 0 ? ' up' : value < 0 ? ' down' : '';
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

/**
 * Position `inst_id`s that need the 10s REST fallback: when the Deepcoin WS is not connected, or when a position
 * has no WS quote or its quote is older than `staleMs` (15s).
 */
export function positionsNeedingTickerFallback(
  positions,
  quotes,
  { wsConnected = false, now = Date.now(), staleMs = POSITIONS_WS_STALE_MS } = {},
) {
  const needed = [];
  for (const pos of Array.isArray(positions) ? positions : []) {
    const instId = String(pos?.inst_id ?? '').toUpperCase().trim();
    if (!instId) continue;
    const key = positionWatchKey(instId);
    const entry = quotes instanceof Map ? quotes.get(key) : quotes?.[key];
    if (!isQuoteFresh(entry, { wsConnected, now, staleMs })) needed.push(instId);
  }
  return needed;
}

/** Merge watchlist/chart Deepcoin swap symbols with open position `inst_id`s into one sorted WS subscription list. */
export function mergeDeepcoinSubscriptionSymbols(baseSymbols, positions) {
  const merged = new Set();
  for (const sym of baseSymbols ?? []) {
    const normalized = String(sym ?? '').toUpperCase().trim();
    if (normalized) merged.add(normalized);
  }
  for (const pos of Array.isArray(positions) ? positions : []) {
    const instId = String(pos?.inst_id ?? '').toUpperCase().trim();
    if (instId) merged.add(instId);
  }
  return [...merged].sort();
}

/**
 * Coalesce rapid fill-triggered position refreshes: fires immediately on the first trigger, then merges any
 * subsequent triggers within `windowMs` (500ms) into one trailing call.
 */
export function createFillRefreshCoalescer(
  onTrigger,
  { windowMs = POSITIONS_FILL_COALESCE_MS, setTimer = setTimeout, clearTimer = clearTimeout } = {},
) {
  let timer = null;
  let pending = false;
  const trigger = () => {
    if (timer === null) {
      onTrigger();
      timer = setTimer(() => {
        timer = null;
        if (pending) {
          pending = false;
          trigger();
        }
      }, windowMs);
    } else {
      pending = true;
    }
  };
  const cancel = () => {
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
    pending = false;
  };
  return { trigger, cancel };
}

/** Format epoch ms as `HH:MM:SS` in Beijing time (UTC+8). */
export function formatBeijingTime(ms) {
  const num = Number(ms);
  if (!Number.isFinite(num) || num <= 0) return '';
  const d = new Date(num + 8 * 3600 * 1000);
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  const ss = String(d.getUTCSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

/** Status text for the top-right of the positions panel (`更新于 HH:MM:SS` or `读取失败 · 沿用 HH:MM:SS`). */
export function formatPositionsUpdatedText(updatedAtMs, hasError = false) {
  const time = formatBeijingTime(updatedAtMs);
  if (hasError) return time ? `读取失败 · 沿用 ${time}` : '读取失败';
  return time ? `更新于 ${time}` : '';
}

export const BURST_INTERVAL_MS = 1000;
export const BURST_MAX_MS = 15000;
export const BANNER_FADE_MS = 4000;

/** Order-independent signature of a positions list: sorted `side|qty|avg_px_str` keys. */
export function positionsSignature(rows) {
  const list = Array.isArray(rows) ? rows : [];
  return list
    .map(p => `${String(p?.side ?? '')}|${Number(p?.qty)}|${String(p?.avg_px_str ?? p?.avg_px ?? '')}`)
    .sort()
    .join(';');
}

/** True when the position set differs between two lists (a fill landed, or a position closed). */
export function positionsChanged(before, after) {
  return positionsSignature(before) !== positionsSignature(after);
}

/**
 * "Burst refresh" after an order signal: reload positions every `intervalMs` until the position set differs from the one
 * at `start()` or `maxMs` of VISIBLE time elapsed. `pause()` (page hidden) keeps the remaining time, `resume()` continues.
 * Restarting resets everything and never leaves two timers. Timers/clock are injectable for tests.
 */
export function createBurstRefresher({
  load, getRows, intervalMs = BURST_INTERVAL_MS, maxMs = BURST_MAX_MS,
  setTimer = setTimeout, clearTimer = clearTimeout, now = Date.now,
}) {
  let timer = null, active = false, paused = false, baseline = '', remaining = 0, mark = 0, gen = 0;

  const clear = () => { if (timer !== null) { clearTimer(timer); timer = null; } };
  const stop = () => { active = false; paused = false; gen += 1; clear(); };
  const schedule = () => {
    clear();
    if (!active || paused) return;
    const myGen = gen;
    timer = setTimer(async () => {
      timer = null;
      if (!active || paused || myGen !== gen) return;
      remaining -= now() - mark;
      mark = now();
      try { await load(); } catch { /* a failed reload just waits for the next tick */ }
      if (myGen !== gen || !active) return;
      remaining -= now() - mark;
      mark = now();
      if (positionsSignature(getRows()) !== baseline || remaining <= 0) { stop(); return; }
      schedule();
    }, Math.min(intervalMs, Math.max(0, remaining)));
  };
  return {
    start() {
      stop();
      active = true;
      baseline = positionsSignature(getRows());
      remaining = maxMs;
      mark = now();
      schedule();
    },
    pause() {
      if (!active || paused) return;
      remaining -= now() - mark;
      paused = true;
      clear();
    },
    resume() {
      if (!active || !paused) return;
      paused = false;
      mark = now();
      if (remaining <= 0) { stop(); return; }
      schedule();
    },
    stop,
    isActive: () => active,
  };
}

/** Short action label for the status banner, e.g. `开多 0.001`. */
export function signalActionLabel(type, { side, qty } = {}) {
  if (type === 'close_all') return '全平';
  if (type === 'close_position') return `平仓${qty ? ` ${qty}` : ''}`;
  const dir = side === 'short' ? '开空' : '开多';
  return qty ? `${dir} ${qty}` : dir;
}

/**
 * Banner text and tone. phase: 'sent' | 'done' | 'fail'. `failText` is the already formatted failure text
 * (formatTradeStatusText output). Returns { text, tone: 'wait' | 'ok' | 'error' }.
 */
export function signalBannerView(phase, label, elapsedSec, failText = '') {
  const n = Math.max(0, Math.floor(Number(elapsedSec) || 0));
  if (phase === 'done') return { text: `已成交确认（用时 ${n} 秒）`, tone: 'ok' };
  if (phase === 'fail') return { text: `${label} ${failText}`.trim(), tone: 'error' };
  return { text: `已发出 ${label}，等待成交确认… ${n} 秒`, tone: 'wait' };
}

// ---- Positions long poll (push-triggered REST reads) -----------------------------------------------------------

/** The retry delay after `failures` consecutive failed long polls: 2 / 5 / 10 seconds, then 10. */
export function positionsWaitBackoff(failures) {
  const value = Math.trunc(Number(failures));
  const index = Math.min(Number.isFinite(value) && value > 0 ? value : 0, POSITIONS_WAIT_BACKOFF.length - 1);
  return POSITIONS_WAIT_BACKOFF[index];
}

/** The counter of one answer: a non-negative integer, 0 for anything else. */
export function positionsWaitSeq(payload) {
  const value = Math.trunc(Number(payload?.seq));
  return Number.isFinite(value) && value > 0 ? value : 0;
}

/** The body of one long poll from the counter the page already has. */
export function positionsWaitBody(seq) {
  return { after_seq: positionsWaitSeq({ seq }) };
}

/**
 * Whether an answer read at `fetchedAt` (the server's second) may replace what the page drew from `lastFetchedAt`.
 * The plain poll and the long poll run side by side, so an older read (a cached answer that was in flight while the push
 * delivered a fresher one) must not paint over the newer one. A missing stamp on either side is accepted.
 */
export function isNewerPositions(fetchedAt, lastFetchedAt) {
  const next = Number(fetchedAt), last = Number(lastFetchedAt);
  if (!Number.isFinite(next) || !Number.isFinite(last) || last <= 0) return true;
  return next >= last;
}

/**
 * What one long-poll answer means for the page: `{seq, configured, changed}`. `configured: false` ends the loop (the
 * plain poll says why); `changed` is true only with a positions list to draw. The server's counter is adopted as is,
 * also when it went down: a restarted Jesse starts again from 0 and the page must follow it there.
 */
export function readPositionsWait(answer) {
  const configured = answer?.configured !== false;
  const changed = configured && answer?.changed === true && Array.isArray(answer?.positions);
  return { seq: positionsWaitSeq(answer), configured, changed };
}

/**
 * The most recently opened position: the row with the largest `opened_ms`. A tie goes to the later row of the list;
 * rows without a usable `opened_ms` count as 0, so if none has one the last row wins. Null for an empty list.
 */
export function newestPosition(rows) {
  let best = null;
  let bestAt = -1;
  for (const row of Array.isArray(rows) ? rows : []) {
    const at = Number(row?.opened_ms);
    const value = Number.isFinite(at) && at > 0 ? at : 0;
    if (value >= bestAt) { best = row; bestAt = value; }
  }
  return best;
}

/** Why 平最新仓 (button and Shift+A alike) is unavailable, or '' when it may be pressed. */
export function closeNewestReason(newest, closeDisabled, locked) {
  if (!newest) return '没有可平的 BTC 持仓';
  if (closeDisabled) return '平仓不可用（实盘开关未开或下单通道未就绪）';
  if (locked) return '刚发过平仓，稍候';
  return '';
}

/** Text of the 平最新仓 confirmation, e.g. `多 0.05 BTC 均价 90000，开仓约 3 分钟前，将市价平掉`. */
export function closeNewestConfirmText(row, nowMs) {
  const side = row.side === 'short' ? '空' : '多';
  const at = Number(row.opened_ms);
  const minutes = Number.isFinite(at) && at > 0 ? Math.max(0, Math.round((nowMs - at) / 60000)) : null;
  const age = minutes === null ? '开仓时间未知' : `开仓约 ${minutes} 分钟前`;
  return `${side} ${formatQty(row.qty)} ${positionBase(row.inst_id || row.symbol)} 均价 ${row.avg_px_str || row.avg_px}，${age}，将市价平掉`;
}
