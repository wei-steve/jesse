// Trade panel pure helpers for the 看行情 page (T-73).
// No DOM, no fetch: tests/review-market-trade.test.mjs runs every function here directly with node.

export const TRADE_ENDPOINTS = {
  health: '/review/market/trade/health',
  intent: '/review/market/trade/intent',
  status: '/review/market/trade/status',
  events: '/review/market/trade/events',
};

export const TRADE_KEYS = {
  qty: 'jesse.market.trade.qty.v1',
  maxQty: 'jesse.market.trade.maxQty.v1',
  maxPos: 'jesse.market.trade.maxPos.v1',
};

// sessionStorage holds ONLY {id, type, ts, ttl_ms} for in-flight signals — never account or position data.
export const TRADE_PENDING_KEY = 'jesse.market.trade.pending.v1';

export const TRADE_SYMBOL = 'BTCUSDT';
export const TRADE_QTY_STEP = '0.001';
export const TRADE_QTY_MIN = '0.001';
export const TRADE_DEFAULT_QTY = '0.001';
export const TRADE_DEFAULT_MAX_QTY = '0.3';

/**
 * 「同币种最多持仓数」 box: empty or 0 = no limit, otherwise a whole number 1-99. `{valid, value}`; value is null for no limit.
 */
export function parseMaxPositions(raw) {
  const text = String(raw ?? '').trim();
  if (text === '' || text === '0') return { valid: true, value: null };
  if (!/^\d{1,2}$/.test(text)) return { valid: false, value: null };
  return { valid: true, value: Number(text) };
}

/** A position's coin quantity as a plain decimal string (no float tails, no scientific notation): 0.001, 0.25. */
export function positionQtyString(qty) {
  const num = Number(qty);
  if (!Number.isFinite(num) || num <= 0) return '';
  return num.toFixed(8).replace(/0+$/, '').replace(/\.$/, '');
}

export const TRADE_HEALTH_POLL_MS = 1000;
export const TRADE_CLOCK_SYNC_MS = 60000;
export const TRADE_RTT_LIMIT_MS = 1500;
export const TRADE_DEBOUNCE_MS = 400;
export const TRADE_LOCK_MS = 1000;
export const TRADE_PENDING_MAX_AGE_MS = 5 * 60 * 1000;

export const TRADE_TTL_MS = {
  open: 3000,
  set_qty: 10000,
  close_all: 5000,
  close_position: 5000,
  set_limit: 10000,
};

const SCALE = 6;
const SCALE_FACTOR = 1_000_000;

/**
 * Parse a non-negative decimal string or number into an integer scaled by 10^6, or null if invalid.
 * Avoids IEEE-754 float drift for inputs like `0.1 + 0.2`.
 */
export function parseDecimalScaled(value) {
  if (value === null || value === undefined || typeof value === 'boolean') return null;
  const raw = String(value).trim();
  if (!/^\d+(?:\.\d+)?$/.test(raw)) return null;
  const [whole, frac = ''] = raw.split('.');
  if (frac.length > SCALE) return null;
  const padded = frac.padEnd(SCALE, '0');
  const scaled = Number(whole) * SCALE_FACTOR + Number(padded);
  return Number.isSafeInteger(scaled) ? scaled : null;
}

/** Format a scaled integer back to a clean decimal string without trailing zeros. */
export function formatScaledDecimal(scaled) {
  if (!Number.isSafeInteger(scaled) || scaled < 0) return '';
  const whole = Math.floor(scaled / SCALE_FACTOR);
  const frac = scaled % SCALE_FACTOR;
  if (frac === 0) return String(whole);
  const fracStr = String(frac).padStart(SCALE, '0').replace(/0+$/, '');
  return `${whole}.${fracStr}`;
}

/** Adjust `currentValue` by `deltaSteps * step`, clamping to `>= min`. Uses exact decimal arithmetic. */
export function stepQty(currentValue, deltaSteps, { step = TRADE_QTY_STEP, min = TRADE_QTY_MIN } = {}) {
  const stepScaled = parseDecimalScaled(step) ?? 1000;
  const minScaled = parseDecimalScaled(min) ?? 1000;
  const curScaled = parseDecimalScaled(currentValue);
  const base = curScaled === null || curScaled < minScaled ? minScaled : curScaled;
  const next = Math.max(minScaled, base + Number(deltaSteps || 0) * stepScaled);
  return formatScaledDecimal(next);
}

/** Validate `qtyValue` against `min` (`0.001`) and `maxQtyValue` (`0.3` default). */
export function validateTradeQty(qtyValue, maxQtyValue = TRADE_DEFAULT_MAX_QTY, { min = TRADE_QTY_MIN } = {}) {
  const qtyScaled = parseDecimalScaled(qtyValue);
  const maxScaled = parseDecimalScaled(maxQtyValue);
  const minScaled = parseDecimalScaled(min) ?? 1000;

  if (qtyScaled === null || qtyScaled < minScaled) {
    return {
      valid: false,
      overLimit: false,
      qtyStr: null,
      maxQtyStr: maxScaled !== null && maxScaled > 0 ? formatScaledDecimal(maxScaled) : null,
      reason: 'qty_invalid',
    };
  }
  if (maxScaled === null || maxScaled <= 0) {
    return {
      valid: false,
      overLimit: false,
      qtyStr: formatScaledDecimal(qtyScaled),
      maxQtyStr: null,
      reason: 'qty_invalid',
    };
  }
  const stepScaled = parseDecimalScaled(TRADE_QTY_STEP) ?? 1000;
  if (qtyScaled % stepScaled !== 0) {
    // The receiver only accepts whole multiples of the contract step (0.001); stop it here instead of at the receiver.
    return {
      valid: false,
      overLimit: false,
      qtyStr: formatScaledDecimal(qtyScaled),
      maxQtyStr: formatScaledDecimal(maxScaled),
      reason: 'qty_invalid',
    };
  }
  const overLimit = qtyScaled > maxScaled;
  return {
    valid: !overLimit,
    overLimit,
    qtyStr: formatScaledDecimal(qtyScaled),
    maxQtyStr: formatScaledDecimal(maxScaled),
    reason: overLimit ? 'qty_over_limit' : '',
  };
}

/** Compute `serverMs - localTime` offset in ms, correcting for half of RTT. */
export function calcClockOffset({ serverMs, clientRecvMs, rttMs = 0 }) {
  const s = Number(serverMs);
  const r = Number(clientRecvMs);
  const rtt = Number(rttMs);
  if (!Number.isFinite(s) || !Number.isFinite(r)) return 0;
  const halfRtt = Number.isFinite(rtt) && rtt > 0 ? rtt / 2 : 0;
  return Math.round(s - (r - halfRtt));
}

/** Receiver unreachable: no answer yet, a reported offline, or 2 failed polls in a row (contract v1.2). */
export function isHealthUnreachable({ health = null, consecutiveFailures = 0 } = {}) {
  return !health || health.reason === 'offline' || consecutiveFailures >= 2;
}

/** Numeric (not textual) quantity comparison: "0.05" equals "0.050"; null/garbage never equals. */
export function tradeQtyEqual(pageQty, uiQty) {
  const a = parseDecimalScaled(pageQty);
  const b = parseDecimalScaled(uiQty);
  return a !== null && b !== null && a === b;
}

/**
 * The receiver's own single-order cap, read from a health or intent response (`limits.max_qty`).
 * Returns a normalized decimal string ("0.30" -> "0.3") or null when absent / not a positive number.
 */
export function extractServerMaxQty(source) {
  const scaled = parseDecimalScaled(source?.limits?.max_qty);
  if (scaled === null || scaled <= 0) return null;
  return formatScaledDecimal(scaled);
}

/**
 * Keep the page's 单笔上限 in step with the receiver. The receiver falls back to its default cap whenever it restarts,
 * so the page's cached value (localStorage) can be stale and every open above the real cap comes back
 * `qty_over_limit` with nothing on screen saying why.
 *
 * `pendingUntil` covers the window right after the owner sends `set_limit`: the receiver has not applied it yet, so a
 * health read made in that window must not snap the box back. `isEditing` never fights the owner's typing.
 * `clearPending` tells the caller the pending window is settled and may be dropped.
 */
export function syncServerMaxQty({ currentMaxQty = '', health = null, now = Date.now(), pendingUntil = 0, isEditing = false } = {}) {
  const keep = { maxQty: currentMaxQty, changed: false, clearPending: false };
  if (isEditing) return keep;
  const serverMax = extractServerMaxQty(health);
  if (serverMax === null) return keep;
  if (tradeQtyEqual(currentMaxQty, serverMax)) {
    return { maxQty: serverMax, changed: String(currentMaxQty) !== serverMax, clearPending: true };
  }
  if (now < pendingUntil) return keep;
  return { maxQty: serverMax, changed: true, clearPending: true };
}

const TRADE_CHECK_ROWS = [
  { key: 'symbol', label: '币种', code: 'symbol_mismatch' },
  { key: 'qty', label: '数量', code: null },
  { key: 'lev_long', label: '多头杠杆', code: 'lev_long_not_max' },
  { key: 'lev_short', label: '空头杠杆', code: 'lev_short_not_max' },
  { key: 'margin_mode', label: '全仓/逐仓', code: 'margin_mode_mismatch' },
  { key: 'position_mode', label: '合仓/分仓', code: 'position_mode_mismatch' },
];

/**
 * Contract v1.2 gate: one row per Deepcoin-page setting, judged ONLY from the receiver's `blocking` codes and
 * `page_state` (the page never decides on its own whether a leverage is the maximum). The quantity row is the one
 * check made here, because the qty box on this page is the thing being compared.
 */
export function evaluateTradeGate({ health = null, uiQty = '' } = {}) {
  const state = health?.page_state && typeof health.page_state === 'object' ? health.page_state : {};
  const required = health?.required && typeof health.required === 'object' ? health.required : {};
  const blocking = Array.isArray(health?.blocking)
    ? health.blocking.filter(b => b && typeof b === 'object').map(b => ({ code: String(b.code || ''), text: String(b.text || '') }))
    : [];
  const hasCode = code => Boolean(code) && blocking.some(b => b.code === code);
  const show = v => (v === null || v === undefined || v === '' ? '—' : String(v));
  const levMax = state.lev_max ?? null;
  const levExpect = required.leverage === 'max' ? `最大${levMax !== null ? ` ${levMax}x` : ''}` : show(required.leverage);

  const qtyOk = tradeQtyEqual(state.qty, uiQty);
  const qtyText = qtyOk ? '' : `页面数量 ${show(state.qty)} ≠ 看盘页 ${show(uiQty)}`;
  const checks = TRADE_CHECK_ROWS.map(row => {
    let actual;
    let expect;
    let ok;
    switch (row.key) {
      case 'symbol': actual = show(state.symbol); expect = show(required.symbol); ok = !hasCode(row.code) && state.symbol != null; break;
      case 'qty': actual = show(state.qty); expect = show(uiQty); ok = qtyOk; break;
      case 'lev_long': actual = state.lev_long == null ? '—' : `${state.lev_long}x`; expect = levExpect; ok = !hasCode(row.code) && state.lev_long != null; break;
      case 'lev_short': actual = state.lev_short == null ? '—' : `${state.lev_short}x`; expect = levExpect; ok = !hasCode(row.code) && state.lev_short != null; break;
      case 'margin_mode': actual = show(state.margin_mode); expect = show(required.margin_mode); ok = !hasCode(row.code) && state.margin_mode != null; break;
      default: actual = show(state.position_mode); expect = show(required.position_mode); ok = !hasCode(row.code) && state.position_mode != null; break;
    }
    return { key: row.key, label: row.label, ok, actual, expect };
  });
  return { blocking, checks, qtyOk, qtyText, hasCode };
}

/**
 * Determine whether `做多` / `做空` / `全平` buttons should be disabled (contract v1.2).
 * Open: dim on unreachable / slow health, ok == false (reasons = receiver's blocking texts), or page qty != this page's qty.
 * 全平: dim ONLY when unreachable or Chrome is down; slow RTT and every other blocking item never stop a close.
 */
export function computeTradeButtonStates({
  configured = false,
  loggedIn = false,
  health = null,
  rttMs = null,
  consecutiveFailures = 0,
  qtyValidation = { valid: false },
  uiQty = '',
  locks = {},
  now = Date.now(),
  positionCount = null, // same-symbol Deepcoin position rows; null = not known (never read / stale)
  maxPositions = null, // the owner's limit; null = no limit
} = {}) {
  const baseReady = Boolean(configured && loggedIn);
  const unreachable = isHealthUnreachable({ health, consecutiveFailures });
  const rttNum = rttMs === null || rttMs === undefined ? null : Number(rttMs);
  const rttSlow = Number.isFinite(rttNum) && rttNum > TRADE_RTT_LIMIT_MS;
  const gate = evaluateTradeGate({ health, uiQty });
  const healthOk = Boolean(health?.ok) && !unreachable && !rttSlow;

  const openReasons = [];
  if (unreachable) openReasons.push('下单器不可达');
  else {
    if (rttSlow) openReasons.push(`往返 ${Math.round(rttNum)} ms 过慢`);
    if (!health?.ok) {
      if (gate.blocking.length) for (const b of gate.blocking) openReasons.push(b.text || b.code);
      else openReasons.push('下单器未就绪');
    }
    if (!gate.qtyOk) openReasons.push(gate.qtyText);
  }
  // Same-symbol position cap (opens only; a close is never blocked by it). Unknown count + a limit set = cannot verify = dim.
  if (maxPositions) {
    if (positionCount === null || positionCount === undefined) openReasons.push('读不到持仓，无法核对持仓上限');
    else if (positionCount >= maxPositions) openReasons.push(`同币种已有 ${positionCount} 个持仓，已达上限 ${maxPositions}`);
  }
  const openReady = baseReady && openReasons.length === 0 && Boolean(qtyValidation?.valid);

  const closeBlocked = unreachable || gate.hasCode('chrome_down');
  const closeReasons = unreachable ? ['下单器不可达'] : (gate.hasCode('chrome_down') ? ['调试 Chrome 未连'] : []);

  const isLocked = key => Number(locks?.[key] || 0) > now;

  return {
    longDisabled: !openReady || isLocked('long'),
    shortDisabled: !openReady || isLocked('short'),
    closeAllDisabled: !baseReady || closeBlocked || isLocked('close_all'),
    // 平指定持仓 follows the same rule as 全平 (only an unreachable receiver or a missing Chrome stops it); each row has
    // its own 1 s lock, so the lock is not part of this flag.
    closePositionDisabled: !baseReady || closeBlocked,
    healthOk,
    openReasons,
    closeReasons,
  };
}

/** Describe health lamp state & label for the trade card header. */
export function describeHealthState({ health = null, rttMs = null, consecutiveFailures = 0 } = {}) {
  const rttNum = rttMs === null || rttMs === undefined ? null : Number(rttMs);
  const rttText = Number.isFinite(rttNum) && rttNum >= 0 ? `往返 ${Math.round(rttNum)} ms` : '往返 — ms';
  const rttWarn = Number.isFinite(rttNum) && rttNum > TRADE_RTT_LIMIT_MS;

  if (!health || consecutiveFailures >= 2 || health.reason === 'offline') {
    return { state: 'offline', label: '离线', rttText, rttWarn: true };
  }
  if (health.chrome === false) {
    return { state: 'unhealthy', label: '调试 Chrome 未连', rttText, rttWarn };
  }
  if (health.page_ok === false) {
    return { state: 'unhealthy', label: '页面体检未过', rttText, rttWarn };
  }
  if (!health.ok) {
    return { state: 'unhealthy', label: '未就绪', rttText, rttWarn };
  }
  if (rttWarn) {
    return { state: 'warn', label: '在线（延迟高）', rttText, rttWarn: true };
  }
  return { state: 'online', label: '在线', rttText, rttWarn: false };
}

/** Create a trailing debouncer with injectable timers for unit tests. */
export function createDebouncer(fn, delayMs = TRADE_DEBOUNCE_MS, timers = globalThis) {
  const setT = timers.setTimeout ?? globalThis.setTimeout;
  const clearT = timers.clearTimeout ?? globalThis.clearTimeout;
  let handle = null;
  let lastArgs = null;

  const cancel = () => {
    if (handle !== null) {
      clearT(handle);
      handle = null;
    }
  };

  const call = (...args) => {
    lastArgs = args;
    cancel();
    handle = setT(() => {
      handle = null;
      const runArgs = lastArgs;
      lastArgs = null;
      fn(...runArgs);
    }, delayMs);
  };

  const flush = () => {
    if (handle === null) return;
    cancel();
    const runArgs = lastArgs ?? [];
    lastArgs = null;
    fn(...runArgs);
  };

  return { call, cancel, flush };
}

/** Build the JSON body for `POST /review/market/trade/intent`. */
export function buildIntentBody({
  type,
  id,
  seq = 0,
  clickedMs,
  symbol = TRADE_SYMBOL,
  side,
  qty,
  maxQty,
  refPrice,
  maxPositions,
  avgPx,
  liqPx,
  dryRun = true,
}) {
  const body = {
    type: String(type),
    id: String(id),
    seq: Number(seq) || 0,
    clicked_ms: Math.round(Number(clickedMs)),
    symbol: String(symbol || TRADE_SYMBOL).toUpperCase(),
    dry_run: Boolean(dryRun),
  };
  if (type === 'open' || type === 'set_qty') {
    body.qty = String(qty);
  }
  if (type === 'open') {
    body.side = String(side);
    const ref = Number(refPrice);
    if (Number.isFinite(ref) && ref > 0) body.ref_price = ref;
    // The backend re-checks this limit against a fresh position read before it signals the receiver.
    if (Number.isInteger(maxPositions) && maxPositions > 0) body.max_positions = maxPositions;
  }
  if (type === 'close_position') {
    // One split-position row, identified the way the Deepcoin page's card shows it (side + qty + avg price [+ liq price]).
    body.side = String(side);
    body.qty = String(qty);
    body.avg_px = String(avgPx);
    if (liqPx !== undefined && liqPx !== null && String(liqPx) !== '') body.liq_px = String(liqPx);
  }
  if (type === 'set_limit') {
    body.max_qty = String(maxQty);
  }
  return body;
}

const REASON_LABELS = {
  too_slow: '网络太慢，未下单',
  rate_limited: '已达每分钟开仓数上限',
  qty_over_limit: '数量超过单笔上限',
  position_not_found: '找不到这个持仓（Deepcoin 页面上没有对应的持仓卡片），没有平仓',
  avg_px_invalid: '开仓均价无效',
  max_positions: '同币种持仓数已达上限，未下单',
  positions_unreadable: '读不到持仓，无法核对持仓上限，未下单',
  qty_invalid: '数量格式或步长无效',
  symbol_not_allowed: '仅支持 BTCUSDT',
  unhealthy: '下单器未就绪（Chrome 或页面体检未过）',
  disabled: '下单器已禁用',
  offline: '下单器离线',
  timeout: '请求超时',
  expired: '信号已过期，未下单',
  bad_sig: '签名校验失败',
  stale_ts: '时钟偏差过大',
  bad_request: '请求格式不对（接收器拒绝）',
  no_reply: '没有收到回复',
};

/** Translate Contract §3 / §5b rejection or failure reason into Chinese. */
export function formatTradeReason(reason) {
  // The receiver writes a refused id's last state as `rejected:<reason>` (Contract v1.1 §3 / §5).
  const key = String(reason || '').trim().replace(/^rejected:/, '');
  if (!key) return '';
  return REASON_LABELS[key] || key;
}

const STATUS_LABELS = {
  sent: '已发送',
  queued: '已接收',
  duplicate: '已接收（去重）',
  running: '执行中',
  done: '已成交',
  failed: '失败',
  rejected: '已拒绝',
  expired: '已过期',
  cancelled: '已取消',
  unknown: '状态未知，请到 Deepcoin 确认',
};

/**
 * Format a status bar message for a signal status + optional reason/detail.
 * `maxQty` only sharpens `qty_over_limit` (the owner needs to see the real cap); every other case is unchanged.
 */
export function formatTradeStatusText(status, reason = '', { dryRun = false, maxQty = '' } = {}) {
  const base = STATUS_LABELS[status] || String(status || '');
  const prefix = dryRun && status === 'done' ? '演练完成' : base;
  const key = String(reason || '').trim().replace(/^rejected:/, '');
  const cap = String(maxQty ?? '').trim();
  const reasonText = key === 'qty_over_limit' && cap
    ? `数量超过当前单笔上限 ${cap} BTC，请先调高单笔上限`
    : formatTradeReason(reason);
  if (!reasonText) return prefix;
  return `${prefix}：${reasonText}`;
}

/** Drop expired or invalid entries from the pending signal list (which stores only id, type, ts, ttl_ms). */
export function prunePendingSignals(list, now = Date.now(), maxAgeMs = TRADE_PENDING_MAX_AGE_MS) {
  if (!Array.isArray(list)) return [];
  return list
    .filter(item => item && typeof item.id === 'string' && item.id && Number.isFinite(Number(item.ts)))
    .filter(item => now - Number(item.ts) <= maxAgeMs)
    .map(item => ({
      id: item.id,
      type: String(item.type || 'open'),
      ts: Number(item.ts),
      ttl_ms: Number(item.ttl_ms) || TRADE_TTL_MS.open,
    }));
}

export function loadPendingSignals(storage, now = Date.now()) {
  try {
    const raw = storage?.getItem(TRADE_PENDING_KEY);
    if (!raw) return [];
    return prunePendingSignals(JSON.parse(raw), now);
  } catch {
    return [];
  }
}

export function savePendingSignal(storage, entry, now = Date.now()) {
  const list = loadPendingSignals(storage, now).filter(item => item.id !== entry.id);
  list.push({
    id: String(entry.id),
    type: String(entry.type || 'open'),
    ts: Number(entry.ts) || now,
    ttl_ms: Number(entry.ttl_ms) || TRADE_TTL_MS.open,
  });
  try {
    storage?.setItem(TRADE_PENDING_KEY, JSON.stringify(list));
  } catch { /* ignore storage quota errors */ }
  return list;
}

export function removePendingSignal(storage, id, now = Date.now()) {
  const list = loadPendingSignals(storage, now).filter(item => item.id !== id);
  try {
    if (list.length) storage?.setItem(TRADE_PENDING_KEY, JSON.stringify(list));
    else storage?.removeItem(TRADE_PENDING_KEY);
  } catch { /* ignore */ }
  return list;
}

/**
 * A `duplicate` receipt means the receiver has already seen this id; its `reason` is the last state (`queued`, `done`,
 * `rejected:rate_limited`, ...). Returns the state the status bar should show: a refused id must never read as
 * accepted just because the retry came back `ok`.
 */
export function effectiveReceiptState(receipt) {
  const status = String(receipt?.status || '');
  if (status !== 'duplicate') return { status, reason: String(receipt?.reason || '') };
  const last = String(receipt?.reason || '').trim();
  if (last.startsWith('rejected:')) return { status: 'rejected', reason: last };
  if (['queued', 'running', 'done', 'failed', 'expired', 'cancelled'].includes(last)) return { status: last, reason: '' };
  return { status: 'queued', reason: '' };
}


// ---- Ratio panel (全量 / 半量 / 1/3量 / 1/5量) -------------------------------------------------------------------------
export const TRADE_PANEL_KEY = 'jesse.market.trade.panel.v1';
export const TRADE_BALANCE_ENDPOINT = '/review/market/balance';
export const TRADE_BALANCE_POLL_MS = 15000;
/** Owner's rule: every 100 USDT of capital buys 0.01 BTC; the result is truncated (never rounded up) to 0.01 BTC. */
const RATIO_UNIT_SCALED = 100 * 1_000_000;

/**
 * Quantity for the ratio panel from the wallet balance `bal` (floating P&L excluded by the caller's choice of field).
 * full = floor(bal / 100) * 0.01; half = floor(bal / 200) * 0.01; third = floor(bal / 300) * 0.01; fifth = floor(bal / 500) * 0.01,
 * so 3080 -> 0.30 / 0.15 / 0.10 / 0.06 and 3735.93 -> 0.37 / 0.18 / 0.12 / 0.07.
 * Integer arithmetic on the scaled decimal: no float drift, never rounds up. Returns '' when no valid balance
 * or the result is below the 0.001 minimum (e.g. under 500U for 1/5量).
 */
export function ratioQty(balance, mode) {
  const scaled = parseDecimalScaled(balance);
  if (scaled === null) return '';
  const divisor = (mode === 'half' ? 2 : mode === 'third' ? 3 : mode === 'fifth' ? 5 : 1) * RATIO_UNIT_SCALED;
  const hundredths = Math.floor(scaled / divisor);
  if (hundredths < 1) return '';
  return formatScaledDecimal(hundredths * 10_000);
}

/**
 * One balance request at a time, shared by every caller that asks while it is in flight.
 *
 * Before this, a ratio click that landed while the 15 s background poll was still waiting got nothing back (the
 * "busy" guard returned the balance the click had just cleared) and the page said 「读不到总资金」 although Deepcoin
 * was answering fine — worst on a slow link, where the poll stays in flight for seconds. Sharing the in-flight
 * request is still "a balance read after the click" for practical purposes: the server caches it 5 s anyway.
 *
 * `request` resolves to the `/review/market/balance` answer. `load()` never throws; it resolves to
 * `{ balance, error }` where `error` is '' on success and a short Chinese reason otherwise.
 */
export function createBalanceLoader(request) {
  let inflight = null;
  return function load() {
    if (inflight) return inflight;
    inflight = (async () => {
      try {
        const res = await request();
        if (!res?.configured) return { balance: null, error: '后端没配置 Deepcoin 接口' };
        if (res.balance?.bal == null) return { balance: null, error: 'Deepcoin 没返回 USDT 余额' };
        return { balance: res.balance, error: '' };
      } catch (error) {
        return { balance: null, error: String(error?.message || error || '请求失败') };
      } finally {
        inflight = null;
      }
    })();
    return inflight;
  };
}

const RATIO_LABELS = { full: ['全量', 100], half: ['半量', 200], third: ['1/3量', 300], fifth: ['1/5量', 500] };

/** Why a ratio click left the quantity alone: a failed read and a too-small balance are told apart. */
export function ratioFailureText(result, mode) {
  if (!result?.balance) return `读取总资金失败（${result?.error || '原因不明'}），数量未改，可稍后再点`;
  const [label, need] = RATIO_LABELS[mode] || RATIO_LABELS.full;
  return `总资金 ${result.balance.bal} U 不够${label}（至少需 ${need}U），数量未改`;
}

/** The panel remembered by `restorePanel` is only ever 'standard' or 'ratio'. */
export function restoreTradePanel(storage) {
  try {
    return storage?.getItem(TRADE_PANEL_KEY) === 'ratio' ? 'ratio' : 'standard';
  } catch {
    return 'standard';
  }
}


export const TRADE_SHORTCUTS = { KeyQ: 'close_all', KeyW: 'long', KeyE: 'short', KeyR: 'fifth', KeyS: 'third', KeyD: 'half', KeyF: 'full', KeyA: 'close_newest' };

/**
 * Owner's shortcuts: Shift+Q = 全平, Shift+W = 做多, Shift+E = 做空, Shift+R = 1/5量, Shift+S = 1/3量, Shift+D = 半量, Shift+F = 全量 (these four only set the quantity), Shift+A = 平最新仓 (closes at once, no confirm). Returns the action for a bare Shift+<key> that is
 * not auto-repeat and not typed into a field (typing a capital letter in the quantity / limit / note boxes must never
 * trade), else null.
 */
export function tradeShortcutAction(event) {
  if (!event || event.repeat || event.isComposing) return null;
  if (!event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return null;
  const action = TRADE_SHORTCUTS[String(event.code)];
  if (!action) return null;
  const target = event.target;
  const tag = String(target?.tagName || '').toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable) return null;
  return action;
}

export const isCloseAllShortcut = event => tradeShortcutAction(event) === 'close_all';
