// Conditional-order (条件单) pure helpers for the 看行情 page, phase 1 (fixed price orders).
// No DOM, no fetch: tests/review-market-cond.test.mjs runs every function here directly with node.
// The server (jesse/services/cond_model.py) owns every rule and answers with Chinese messages; the checks here only
// catch typos before a request goes out, so a rule changed on the server never needs a matching change here to stay safe.
import { validateTradeQty } from './market-trade.mjs?v=20261128e';
import { tailBars } from './indicators.mjs?v=20261128e';
import { validateIndicator } from './settings.mjs?v=20261128e';

export const COND_ENDPOINTS = {
  list: '/review/market/cond/list',
  create: '/review/market/cond/create',
  cancel: '/review/market/cond/cancel',
  preview: '/review/market/cond/preview',
  wait: '/review/market/cond/wait',
  update: '/review/market/cond/update',
};

export const COND_DEFAULT_HOURS = 24;
export const COND_MIN_HOURS = 1;
export const COND_MAX_HOURS = 72; // same range as cond_model.validate_create
export const COND_NOTE_MAX = 60;
export const COND_WAIT_SECONDS = 20; // the server caps a long poll at 25 s; 20 leaves room for proxies
export const COND_RETRY_MS = 3000;
export const COND_PREVIEW_MS = 1000;
export const COND_CANCEL_CONFIRM_MS = 4000; // the second click on 撤销 must come within this long
export const COND_PRICE_STEPS = ['-100', '-10', '-0.1', '0.1', '10', '100'];

// Live or rehearsal (C14): a new order is live only when the trade card's 实盘 switch (off on every page load) is on
// AND the server's master switch LIVE_ALLOWED is on; the server stores a rehearsal otherwise and says so.
export const COND_DRY_NOTE = '演练：触发后只检查下单器能否找到按钮，不会真下单。要实盘，先打开下单卡片的「实盘」开关再新建。';
export const COND_LIVE_NOTE = '实盘：触发后会真实下单（市价），请确认方向和数量。';
export const COND_LOCKED_NOTE = '后端实盘总闸关着：所有条件单都只演练，不会真下单。';

/**
 * What a new order would be: {live, label, note}. `liveSwitch` is the trade card's 实盘 switch, `engine` the `engine`
 * object of /cond/list (null before the first load: the server is then the judge, and a refusal shows after create).
 */
export function condCreateMode(liveSwitch, engine = null) {
  if (engine?.live_allowed === false) return { live: false, label: '演练', note: COND_LOCKED_NOTE };
  const live = liveSwitch === true;
  return { live, label: live ? '实盘' : '演练', note: live ? COND_LIVE_NOTE : COND_DRY_NOTE };
}

/**
 * The position check of a live order after it is done (design §6 step 9): {text, tone} or null when there is none.
 * mismatch / unavailable are yellow ('warn') and tell the owner to look on Deepcoin; ok is a small quiet line.
 */
export function condReconcileView(order) {
  const rec = order?.reconcile;
  if (!rec || typeof rec !== 'object') return null;
  const detail = String(rec.detail ?? '').trim();
  if (rec.status === 'ok') return { text: '对账一致', tone: 'ok', title: detail };
  if (rec.status === 'mismatch') return { text: `对账不一致：${detail || '持仓和预期不符'}，请到 Deepcoin 确认`, tone: 'warn', title: '' };
  if (rec.status === 'unavailable') return { text: `无法对账：${detail || '读不到持仓'}，请到 Deepcoin 确认`, tone: 'warn', title: '' };
  return null;
}

// Indicator-line orders (phase 2, mirrors cond_model.py: the server stays the judge, these only stop typos early).
export const COND_INDICATOR_TIMEFRAMES = ['1m', '3m', '5m', '15m', '30m', '1h', '4h', '1D']; // no 1W / 1M: the server refuses them
// The page loads at most 1000 bars per request, so a window longer than 1000 x 3 + 50 bars could never match the chart.
export const COND_INDICATOR_MAX_PERIOD = 1000;
export const COND_OFFSET_MODES = { touch: '触碰', above: '上浮', below: '下浮' };
export const COND_OFFSET_UNITS = { abs: '价差', pct: '百分比' };
export const COND_OFFSET_MAX_PCT = 50;
export const COND_INDICATOR_SYMBOL = 'BTC-USDT-SWAP'; // the only chart the backend can rebuild the line from
export const COND_INDICATOR_NOTE = '以上一根已收盘 K 线的指标值为基准，本根未收盘 K 线内触发价固定不动，收线后自动更新；以后端算的线值为准，可能和图上略有差别（页面历史较短时）。';
export const COND_INDICATOR_UNSUPPORTED = '指标线只能用 Deepcoin BTC 永续的 K 线：请先把看行情页切到 Deepcoin 的 BTC 永续。';

export const COND_ACTIONS = {
  long: { type: 'open', side: 'long', label: '开多' },
  short: { type: 'open', side: 'short', label: '开空' },
  close_all: { type: 'close_all', side: '', label: '全平' },
  close_position: { type: 'close_position', side: '', label: '平指定持仓' },
};

const REASON_FALLBACKS = {
  already_crossed: '按现价这张单会立刻成立，请调整价格或方向',
  feed_down: '行情中断，暂时拿不到现价',
  too_many: '有效的条件单已经太多，请先撤销几张',
  not_active: '这张单已经触发或结束，不能撤销了',
  store_error: '条件单文件无法读取，请检查后再试',
  engine_unavailable: '条件单引擎没有启动，请稍后再试',
  not_configured: '条件单还没有配置',
};

const TERMINAL = new Set(['done', 'failed', 'needs_check', 'unknown', 'cancelled', 'expired', 'missed']);
const BAD = new Set(['failed', 'needs_check', 'unknown', 'missed']);

/** Where an order triggers: a price order's price, an indicator order's latest line target (NaN while paused / unknown). */
const condTargetOf = order => Number(order?.condition?.kind === 'indicator' ? order?.runtime?.target : order?.condition?.price);

/**
 * The engine words a price as 93500.123456789 in the 「开仓偏离过大」 message (gap_too_far). Round the 触发价 / 实际价 /
 * 目标价 / 线值 / 现价 figures that follow those words to 1 decimal so the line stays readable; other digits are left alone.
 */
export function roundCondPrices(text) {
  return String(text ?? '').replace(/(触发价|实际价|目标价|线值|现价)(\s*)(\d+\.\d+)/g, (_, word, gap, num) => `${word}${gap}${Number(num).toFixed(1)}`);
}

const decimalText = value => String(value ?? '').trim();

/** Price box: a positive plain decimal, at most 10 integer digits and 2 decimals (cond_model rule). */
export function parseCondPrice(raw) {
  const text = decimalText(raw);
  if (!/^\d{1,10}(\.\d{1,2})?$/.test(text)) return null;
  const num = Number(text);
  if (!Number.isFinite(num) || num <= 0) return null;
  return text.replace(/^0+(?=\d)/, '');
}

/** Add a step like '-0.1' or '10' to a price box and keep it a 2-decimal string; blank/bad input starts from `fallback`. */
export function stepCondPrice(raw, step, fallback = null) {
  const base = parseCondPrice(raw) ?? (fallback === null ? null : parseCondPrice(fallback));
  if (base === null) return '';
  const next = Math.round((Number(base) + Number(step)) * 100) / 100;
  if (!(next > 0)) return String(base);
  return String(next);
}

/** 上穿 when the trigger sits above the current price, 下穿 when below; null when either is unknown. */
export function condDirectionFor(price, target) {
  const now = Number(price);
  const goal = Number(target);
  if (!Number.isFinite(now) || !Number.isFinite(goal) || now <= 0 || goal <= 0 || now === goal) return null;
  return goal > now ? 'up' : 'down';
}

/**
 * Check the dialog's fields. `form`: {direction, price, action: 'long|short|close_all|close_position', qtyMode, qty,
 * hours, note, position: {side, qty, avgPx}|null}. `maxQty` is the 单笔上限 box of the trade card.
 * Returns {valid, errors:{field: Chinese message}}.
 */
export function validateCondForm(form, { maxQty = '0.3' } = {}) {
  const errors = {};
  if (form.direction !== 'up' && form.direction !== 'down') errors.direction = '请选择上穿或下穿';
  if (form.kind === 'indicator') Object.assign(errors, validateIndicatorFields(form));
  else if (parseCondPrice(form.price) === null) errors.price = '触发价要填正数，最多 2 位小数';

  const action = COND_ACTIONS[form.action];
  if (!action) {
    errors.action = '请选择触发后的动作';
  } else if (action.type === 'open' && (form.qtyMode ?? 'fixed') === 'fixed') {
    if (!validateTradeQty(form.qty, maxQty).valid) errors.qty = `数量要填 0.001 的整数倍，且不超过单笔上限 ${maxQty} BTC`;
  } else if (action.type === 'open' && form.qtyMode !== 'half' && form.qtyMode !== 'full') {
    errors.qty = '请选择数量';
  } else if (action.type === 'close_position') {
    const position = form.position;
    if (!position || !position.side || !decimalText(position.qty) || !decimalText(position.avgPx)) {
      errors.position = '请选择要平的持仓（当前没有可选持仓时不能设这种单）';
    }
  }

  const hours = Number(form.hours);
  if (!Number.isInteger(hours) || hours < COND_MIN_HOURS || hours > COND_MAX_HOURS) {
    errors.hours = `有效期要填 ${COND_MIN_HOURS}～${COND_MAX_HOURS} 的整数小时`;
  }
  if (String(form.note ?? '').length > COND_NOTE_MAX) errors.note = `备注最多 ${COND_NOTE_MAX} 个字`;
  return { valid: Object.keys(errors).length === 0, errors };
}

/** The condition object shared by create and preview. */
export function buildCondCondition(form) {
  if (form.kind === 'indicator') return buildIndicatorCondition(form);
  return { kind: 'price', direction: form.direction, price: parseCondPrice(form.price) ?? decimalText(form.price) };
}

/**
 * The body of POST /cond/create. `ctx`: {clientId, dryRun, maxPositions}. `dryRun` defaults to true: only an explicit
 * `dryRun: false` (from condCreateMode) asks for a live order. Call validateCondForm first.
 */
export function buildCondCreateBody(form, { clientId, dryRun = true, maxPositions = null } = {}) {
  const spec = COND_ACTIONS[form.action];
  let action;
  if (spec.type === 'open') {
    const mode = form.qtyMode ?? 'fixed';
    // Half / full sizes are worked out by the server at trigger time from the wallet, so no qty goes with them.
    action = { type: 'open', side: spec.side, qty_mode: mode, max_positions: maxPositions };
    if (mode === 'fixed') action.qty = decimalText(form.qty);
  } else if (spec.type === 'close_position') {
    action = { type: 'close_position', side: form.position.side, qty: decimalText(form.position.qty), avg_px: decimalText(form.position.avgPx) };
  } else {
    action = { type: 'close_all' };
  }
  return {
    client_id: clientId,
    condition: buildCondCondition(form),
    action,
    expires_hours: Number(form.hours),
    dry_run: dryRun !== false,
    note: String(form.note ?? '').trim(),
  };
}

/** Chinese text for an `{ok:false}` answer: the server's message first, then a fallback by reason, then a generic line. */
export function condRefusalText(res) {
  if (res && typeof res.message === 'string' && res.message) return res.message;
  return REASON_FALLBACKS[res?.reason] ?? `条件单操作没有成功${res?.reason ? `（${res.reason}）` : ''}`;
}

/** Human text for how long an order has left: 「23 小时 5 分后过期」, 「不到 1 分钟后过期」, 「已到期」. */
export function condRemaining(expiresMs, now) {
  if (expiresMs == null || now == null || !Number.isFinite(Number(expiresMs)) || !Number.isFinite(Number(now))) return '';
  const minutes = Math.floor((Number(expiresMs) - Number(now)) / 60000);
  if (minutes < 0) return '已到期';
  if (minutes < 1) return '不到 1 分钟后过期';
  if (minutes < 60) return `${minutes} 分后过期`;
  return `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分后过期`;
}

/**
 * What one bottom-bar button of the create dialog means, without touching the DOM.
 * `event`: {type:'action', action} for 开多 / 开空 / 全平 / 平指定持仓, {type:'confirm'} for [确认创建],
 * {type:'enter'} for Enter in a field, {type:'cancel'} for [取消]. `state` carries the form's current `action` and
 * whether a create request is already `busy`.
 * Returns {action, submit, close}: `submit` = validate the form as `action` and create it. Only 平指定持仓 is not a
 * confirmation by itself — it arms its position picker and waits for [确认创建]; Enter never creates an order unless
 * that picker is already armed (it used to submit the whole form by accident).
 */
export function condDialogIntent(event, { action = null, busy = false } = {}) {
  if (event?.type === 'cancel') return { action: null, submit: false, close: true };
  if (event?.type === 'action') {
    const spec = COND_ACTIONS[event.action];
    if (!spec) return { action: null, submit: false, close: false };
    return { action: event.action, submit: spec.type !== 'close_position' && !busy, close: false };
  }
  if (event?.type === 'confirm' || event?.type === 'enter') {
    const armed = COND_ACTIONS[action]?.type === 'close_position';
    return { action: armed ? action : null, submit: armed && !busy, close: false };
  }
  return { action: null, submit: false, close: false };
}

/**
 * Carry out one bottom-bar intent (see condDialogIntent). `hooks`: read(action) -> the dialog's form with that action,
 * validate(form) -> {valid, errors} (validateCondForm), create(form) -> Promise of the server's answer (an {ok:false}
 * refuses it), showError(text), close(). The dialog closes only after the order exists, so a typo or a refusal keeps
 * the panel open with the reason. Returns {created, closed, error}.
 */
export async function runCondIntent(intent, { read, validate, create, showError, close } = {}) {
  if (!intent) return { created: false, closed: false, error: '' };
  if (intent.close) { close?.(); return { created: false, closed: true, error: '' }; }
  if (!intent.submit) return { created: false, closed: false, error: '' };
  const form = read?.(intent.action);
  const check = validate?.(form) ?? { valid: true, errors: {} };
  if (!check.valid) {
    const error = Object.values(check.errors ?? {})[0] ?? '条件单没有填完整';
    showError?.(error);
    return { created: false, closed: false, error };
  }
  let res;
  try {
    res = await create?.(form);
  } catch (error) {
    const text = `创建失败：${error?.message ?? error}`;
    showError?.(text);
    return { created: false, closed: false, error: text };
  }
  if (res?.ok === false) {
    const error = condRefusalText(res);
    showError?.(error);
    return { created: false, closed: false, error };
  }
  close?.();
  return { created: true, closed: true, error: '' };
}

export const condIsActive = order => order?.status === 'active';
export const condIsOpen = order => order?.status === 'active' || order?.status === 'triggering' || order?.status === 'sent';
export const condModeLabel = order => (order?.dry_run === false ? '实盘' : '演练');

/** Badge colour class for a status: ok (done), bad (failed / needs_check / unknown / missed), wait (waiting), neutral (the rest). */
export function condStatusTone(status) {
  if (status === 'active' || status === 'triggering' || status === 'sent') return 'wait';
  if (status === 'done') return 'ok';
  if (BAD.has(status)) return 'bad';
  return 'neutral';
}

/** Local copy of the server's one-line summary, for an order that came without one. */
export function describeCondOrder(order) {
  const condition = order?.condition ?? {};
  const action = order?.action ?? {};
  const crossing = condition.direction === 'up' ? '上穿' : '下穿';
  const when = condition.kind === 'indicator'
    ? `${condition.label || condition.line || '指标线'} ${condIndicatorOffsetText(condition.offset)} ${crossing}`
    : `价格${crossing} ${condition.price}`;
  const side = action.side === 'long' ? '多' : (action.side === 'short' ? '空' : '');
  let what;
  if (action.type === 'open') {
    const qty = { half: '半量', full: '全量' }[action.qty_mode] ?? `${action.qty} BTC`;
    what = `市价做${side} ${qty}`;
  } else if (action.type === 'close_position') {
    what = `平指定${side}仓 ${action.qty} BTC（均价 ${action.avg_px}）`;
  } else {
    what = '全部平仓';
  }
  return `${when} → ${what} · ${condModeLabel(order)}`;
}

/** Everything one list row shows. `ctx`: {now, price}. */
export function condOrderView(order, { now = Date.now(), price = null } = {}) {
  const active = condIsActive(order);
  const indicator = order?.condition?.kind === 'indicator';
  const target = condTargetOf(order);
  // An indicator order carries the engine's own latest price next to its line value; use that pair so the two agree.
  const last = indicator && Number.isFinite(Number(order?.runtime?.price)) ? Number(order.runtime.price) : Number(price);
  let distance = '';
  if (active && Number.isFinite(target) && target > 0 && Number.isFinite(last) && last > 0) {
    const diff = target - last;
    distance = `距现价 ${diff >= 0 ? '+' : '-'}${Math.abs(diff).toFixed(1)}（${(Math.abs(diff) / last * 100).toFixed(2)}%）`;
  }
  return {
    id: order?.id,
    summary: order?.summary || describeCondOrder(order),
    statusLabel: order?.status_label || order?.status || '',
    tone: condStatusTone(order?.status),
    active,
    terminal: TERMINAL.has(order?.status),
    modeLabel: condModeLabel(order),
    live: order?.dry_run === false,
    remaining: active ? condRemaining(order?.expires_ms, now) : '',
    distance,
    detail: roundCondPrices(String(order?.status_detail ?? '')),
    runtime: indicator && active ? condRuntimeText(order) : '',
    paused: indicator && active && Boolean(order?.runtime?.paused),
    note: String(order?.note ?? ''),
    reconcile: condReconcileView(order),
  };
}

/** Waiting orders first (nearest to the current price first when it is known), then the finished ones, newest first. */
export function sortCondOrders(orders, price = null) {
  const last = Number(price);
  const gap = order => {
    const target = condTargetOf(order);
    return Number.isFinite(last) && last > 0 && Number.isFinite(target) ? Math.abs(target - last) : Infinity;
  };
  const rank = order => (condIsActive(order) ? 0 : (condIsOpen(order) ? 1 : 2));
  return [...(orders ?? [])].sort((a, b) => {
    const byRank = rank(a) - rank(b);
    if (byRank) return byRank;
    if (rank(a) === 0 && gap(a) !== gap(b)) return gap(a) - gap(b);
    return (Number(b?.updated_ms ?? b?.created_ms) || 0) - (Number(a?.updated_ms ?? a?.created_ms) || 0);
  });
}

export const countActiveCondOrders = orders => (orders ?? []).filter(condIsActive).length;

// ---- The order-list popover (desktop) --------------------------------------------------------------------------------
// The list used to sit in the right column, where it pushed the 自选 list out of sight. It is now a floating panel that
// only the 「条件单」 button opens, so the button's count has to say what is pending while the panel is closed. The
// state machine, the outside-press rule, the button's chrome and the placement maths live here: market.mjs only reports
// what the owner did, and tests/review-cond-popover.test.mjs drives them all without a DOM.
export const COND_POPOVER_WIDTH = 380;       // px: one order row plus the 撤销 button fit; same width as the sheet
export const COND_POPOVER_GAP = 10;          // px between the popover's right edge and the right column
export const COND_POPOVER_PAD = 8;           // px: the popover never touches the viewport edge
// The panel may take at most 70% of the viewport; placement keeps at least COND_POPOVER_MIN_HEIGHT of it free (a head,
// the engine line and a row or two) by sliding the panel up when the button sits near the bottom of a short window.
export const COND_POPOVER_MAX_RATIO = 0.7;
export const COND_POPOVER_MIN_HEIGHT = 240;

/**
 * The popover's state machine: returns the next `open` value. 'toggle' is the 条件单 button pressed again, 'open' is an
 * entry that wants the list, and 'close' (the panel's 关闭), 'outside' (a press elsewhere) and 'escape' (Esc) close it.
 * Anything else leaves it as it is, so an unknown event can never open a panel the owner did not ask for.
 */
export function condPopoverState(open, action) {
  if (action === 'toggle') return !open;
  if (action === 'open') return true;
  if (action === 'close' || action === 'outside' || action === 'escape') return false;
  return Boolean(open);
}

/**
 * What one press means for the popover: 'outside' / 'escape', or null for "not an action at all". A closed popover has
 * nothing to close, a press inside the panel is its own content, and the create dialog (the full-screen modal and the
 * half-screen sheet) dismisses itself — a press there must not reach the list either. A press on the 条件单 button is
 * left to the button's click, otherwise it would close and reopen the panel in one gesture.
 */
export function condPopoverAction({ open = false, source = 'pointer', insidePanel = false, insideDialog = false,
  insideToggle = false } = {}) {
  if (!open) return null;
  if (source === 'escape') return 'escape';
  if (insidePanel || insideDialog || insideToggle) return null;
  return 'outside';
}

/**
 * What one paint does to the panel and its button. The count is painted from the same data as the list on every list
 * read and every engine event — open or closed — so the button never needs a fetch of its own to stay current.
 * A logged-out page has no list to show (`panelHidden`), and 0 pending orders keeps the button bare, as before.
 */
export function condPopoverChrome({ open = false, loggedIn = false, active = 0 } = {}) {
  const count = Math.max(0, Math.trunc(Number(active) || 0));
  const shown = Boolean(open) && Boolean(loggedIn);
  return { open: shown, expanded: shown, panelHidden: !loggedIn, countText: String(count), countHidden: count === 0 };
}

/**
 * Where the fixed popover goes: its right edge `gap` short of the anchor (the right column) so no button of the column
 * is covered, its top level with the 条件单 button, `width` wide, at most 70% of the viewport tall. It is pulled up
 * when the button sits too low for a usable height, and pushed back inside the viewport horizontally when the column
 * leaves no room — so it is always fully reachable. `anchor` is the button's bounding rect, `viewport` the inner size.
 */
export function condPopoverPlacement({ anchor, viewport, width = COND_POPOVER_WIDTH, gap = COND_POPOVER_GAP,
  pad = COND_POPOVER_PAD, maxRatio = COND_POPOVER_MAX_RATIO } = {}) {
  const vw = Math.max(0, Number(viewport?.width) || 0);
  const vh = Math.max(0, Number(viewport?.height) || 0);
  const boxWidth = Math.round(Math.max(0, Math.min(width, vw - pad * 2)));
  const cap = vh * maxRatio;
  const lowestTop = Math.max(pad, vh - pad - Math.min(cap, COND_POPOVER_MIN_HEIGHT));
  const top = Math.round(Math.max(pad, Math.min(Number(anchor?.top) || 0, lowestTop)));
  const left = Math.round(Math.max(pad, Math.min((Number(anchor?.left) || 0) - gap - boxWidth, vw - pad - boxWidth)));
  const maxHeight = Math.round(Math.max(0, Math.min(cap, vh - pad - top)));
  return { left, top, width: boxWidth, maxHeight };
}

/**
 * Fold one long-poll answer into the page's sequence number. Returns {seq, events, resynced}: `events` are the ones
 * newer than the page has seen (a repeated answer yields none), and `resynced` is true when the engine's counter went
 * back (the server restarted), in which case the page keeps the new seq and treats the answer as a reason to reload.
 */
export function mergeCondEvents(seen, res) {
  const serverSeq = Number(res?.seq);
  const list = Array.isArray(res?.events) ? res.events : [];
  if (Number.isFinite(serverSeq) && serverSeq < seen) return { seq: serverSeq, events: [], resynced: true };
  let seq = seen;
  const events = [];
  for (const event of list) {
    const eventSeq = Number(event?.seq);
    if (!Number.isFinite(eventSeq) || eventSeq <= seen) continue;
    events.push(event);
    if (eventSeq > seq) seq = eventSeq;
  }
  if (Number.isFinite(serverSeq) && serverSeq > seq) seq = serverSeq;
  return { seq, events, resynced: false };
}

/** Banner line + tone for one engine event: 「条件单触发：价格上穿 … → … · 演练：已完成」. */
export function condEventNotice(event, order = null) {
  if (event?.kind === 'reconcile') {
    // The engine's text already reads 「对账一致：…」 / 「对账不一致：…，请到 Deepcoin 确认」.
    const what = order ? `（${order.summary || describeCondOrder(order)}）` : '';
    return { text: `条件单${what}：${roundCondPrices(String(event?.text ?? '').trim())}`, tone: event.reconcile === 'ok' ? 'ok' : 'warn' };
  }
  const status = event?.status ?? order?.status;
  const label = order?.status_label || { triggering: '触发中', sent: '已发出', done: '已完成', failed: '失败', needs_check: '需人工核对',
    unknown: '状态未知', cancelled: '已撤销', expired: '已过期', missed: '已错过' }[status] || status || '';
  const what = order ? `（${order.summary || describeCondOrder(order)}）` : '';
  const detail = roundCondPrices(String(event?.text ?? '').trim());
  // A `needs_check` reminder usually says 「请到 Deepcoin 人工核对」 already; only add the pointer when it does not.
  const confirm = status === 'unknown' || (status === 'needs_check' && !detail.includes('Deepcoin'))
    ? '。请到 Deepcoin 确认' : '';
  const text = `条件单${what}：${label}${detail ? `，${detail}` : ''}${confirm}`;
  return { text, tone: condStatusTone(status) === 'neutral' ? '' : condStatusTone(status) };
}

/**
 * The line about the engine under the list. `engine` is the `engine` object of list/wait; `activeCount` the number of
 * waiting orders. Returns {text, tone}; text is '' when there is nothing to say.
 */
export function condEngineNotice(engine, activeCount = 0) {
  if (!engine) return { text: '', tone: '' };
  if (engine.state === 'store_error') return { text: '条件单文件无法读取，所有条件单暂停判断，请检查 storage 目录。', tone: 'bad' };
  if (engine.state === 'locked_by_other') return { text: '条件单引擎在另一个 jesse 进程里运行，这个页面连的进程不能判断条件单。', tone: 'bad' };
  if (activeCount > 0 && engine.state !== 'running' && engine.state !== 'feed_down') return { text: '条件单引擎没有运行，等待中的单不会触发。', tone: 'bad' };
  if (engine.state === 'feed_down' || engine.feed === 'down') {
    return { text: activeCount > 0 ? '行情中断：条件单暂停判断，恢复后若价格已越过会记为「已错过」，不会补单。' : '行情中断，暂时拿不到现价。', tone: 'bad' };
  }
  if (engine.feed === 'rest' && activeCount > 0) return { text: '行情推送断了，正在用慢速备用行情，触发会有延迟。', tone: 'warn' };
  return { text: '', tone: '' };
}

/** Distance line of the dialog's live preview from a /cond/preview answer. */
export function condPreviewText(res) {
  if (!res) return '';
  if (res.ok === false) return condRefusalText(res);
  if (res.line !== undefined || res.line_value !== undefined) return condIndicatorPreviewText(res);
  const price = Number(res.price);
  if (!Number.isFinite(price)) return '';
  const pct = Number(res.distance_pct);
  const base = `现价 ${price.toFixed(1)}，距触发价 ${Number(res.distance).toFixed(1)}${Number.isFinite(pct) ? `（${pct.toFixed(2)}%）` : ''}`;
  return res.crossed ? `${base}。按这个方向现价已越过，创建会被拒绝` : base;
}

// ---- indicator-line orders -----------------------------------------------------------------------------------------

const fix2 = value => Number(value).toFixed(2);
const periodsOf = config => config.lines.filter(line => line.enabled).map(line => line.period);

/**
 * The lines the owner can follow, read from the page's current main-chart indicator settings
 * (`preferences.indicators`): every enabled MA-group line, SMA, EMA and the three BOLL bands. Other indicators are
 * skipped, and so is a setting that does not validate. Each item: {id, label, indicator, tailBars, disabled}, where
 * `indicator` is the object the request sends, `tailBars` the page's window for that whole setting (the server compares
 * it with its own), and `disabled` a Chinese reason (or '') when the window is too long for the server to rebuild.
 */
export function indicatorLineChoices(indicators) {
  const choices = [];
  const seen = new Set();
  const add = choice => {
    if (seen.has(choice.id)) return;
    seen.add(choice.id);
    choices.push(choice);
  };
  for (const raw of Array.isArray(indicators) ? indicators : []) {
    let config;
    try { config = validateIndicator(raw); } catch { continue; }
    if (!['MAGROUP', 'SMA', 'EMA', 'BOLL'].includes(config.type)) continue;
    const tail = tailBars(config);
    const slowest = config.type === 'MAGROUP' ? Math.max(...periodsOf(config)) : config.period;
    const disabled = slowest > COND_INDICATOR_MAX_PERIOD ? `周期 ${slowest} 超过 ${COND_INDICATOR_MAX_PERIOD}，后端无法对上图上的线` : '';
    if (config.type === 'MAGROUP') {
      const periods = periodsOf(config);
      for (const period of periods) {
        add({ id: `MAGROUP:${config.mode}:${period}`, label: `均线组 ${config.mode}${period}`, tailBars: tail, disabled,
          indicator: { type: 'MAGROUP', mode: config.mode, periods, line_period: period } });
      }
    } else if (config.type === 'BOLL') {
      for (const [band, word] of [['upper', '上轨'], ['mid', '中轨'], ['lower', '下轨']]) {
        add({ id: `BOLL:${config.period}:${config.deviation}:${band}`, label: `BOLL(${config.period},${config.deviation}) ${word}`, tailBars: tail, disabled,
          indicator: { type: 'BOLL', period: config.period, deviation: config.deviation, band } });
      }
    } else {
      add({ id: `${config.type}:${config.period}`, label: `${config.type}(${config.period})`, tailBars: tail, disabled,
        indicator: { type: config.type, period: config.period } });
    }
  }
  return choices;
}

/** The chart timeframes an indicator order may use, in the page's order, from the ones the page shows. */
export const condIndicatorTimeframes = shown => COND_INDICATOR_TIMEFRAMES.filter(tf => (shown ?? COND_INDICATOR_TIMEFRAMES).includes(tf));

/** Default timeframe of the dialog: the selected chart's if the server supports it, else the first one the page shows. */
export function defaultIndicatorTimeframe(preferred, shown) {
  const allowed = condIndicatorTimeframes(shown);
  return allowed.includes(preferred) ? preferred : (allowed[0] ?? '15m');
}

/** {ok, message}: only the Deepcoin BTC perpetual chart can be followed (the server rebuilds the line from its candles). */
export function indicatorSourceCheck({ source, market, symbol }) {
  const ok = source === 'deepcoin' && (market ?? 'swap') === 'swap' && String(symbol ?? '').toUpperCase() === COND_INDICATOR_SYMBOL;
  return { ok, message: ok ? '' : COND_INDICATOR_UNSUPPORTED };
}

/** Offset box: '0' for touch; a positive decimal otherwise (price difference up to 2 decimals, percentage up to 3). */
export function parseIndicatorOffset(mode, unit, raw) {
  if (mode === 'touch') return '0';
  const text = decimalText(raw);
  const pattern = unit === 'pct' ? /^\d{1,10}(\.\d{1,3})?$/ : /^\d{1,10}(\.\d{1,2})?$/;
  if (!pattern.test(text)) return null;
  const num = Number(text);
  if (!(num > 0) || (unit === 'pct' && num > COND_OFFSET_MAX_PCT)) return null;
  return text.replace(/^0+(?=\d)/, '');
}

/** The indicator half of validateCondForm: `form` carries {line: choice id, choices, timeframe, offsetMode, offsetUnit, offsetValue}. */
function validateIndicatorFields(form) {
  const errors = {};
  const choice = (form.choices ?? []).find(item => item.id === form.line);
  if (!choice) errors.line = '请选择要跟随的指标线（先在页面的指标设置里加好均线 / BOLL）';
  else if (choice.disabled) errors.line = choice.disabled;
  if (!COND_INDICATOR_TIMEFRAMES.includes(form.timeframe)) errors.timeframe = '周期只能选 1m 到 1D';
  if (!Object.hasOwn(COND_OFFSET_MODES, form.offsetMode)) errors.offset = '请选择触碰、上浮或下浮';
  else if (form.offsetMode !== 'touch') {
    if (!Object.hasOwn(COND_OFFSET_UNITS, form.offsetUnit)) errors.offset = '请选择价差或百分比';
    else if (parseIndicatorOffset(form.offsetMode, form.offsetUnit, form.offsetValue) === null) {
      errors.offset = form.offsetUnit === 'pct' ? `百分比要大于 0、不超过 ${COND_OFFSET_MAX_PCT}，最多 3 位小数` : '价差要大于 0，最多 2 位小数';
    }
  }
  return errors;
}

/** The `condition` of an indicator order. `form.dayBoundary` ('utc8' | 'utc') only matters for 1D. Call validateCondForm first. */
export function buildIndicatorCondition(form) {
  const choice = (form.choices ?? []).find(item => item.id === form.line);
  const mode = form.offsetMode ?? 'touch';
  const unit = form.offsetUnit === 'pct' ? 'pct' : 'abs';
  const condition = {
    kind: 'indicator', direction: form.direction, source: 'deepcoin', market: 'swap', symbol: COND_INDICATOR_SYMBOL,
    timeframe: form.timeframe, indicator: choice ? { ...choice.indicator } : null, tail_bars: choice ? choice.tailBars : 0,
    offset: { mode, unit, value: parseIndicatorOffset(mode, unit, form.offsetValue) ?? decimalText(form.offsetValue) },
  };
  if (form.timeframe === '1D') condition.day_boundary = form.dayBoundary === 'utc' ? 'utc' : 'utc8';
  return condition;
}

/** `触碰`, `上浮 0.2%`, `下浮 50`: the offset as the server words it in labels. */
export function condIndicatorOffsetText(offset) {
  if (!offset || offset.mode === 'touch' || !offset.mode) return '触碰';
  return `${offset.mode === 'above' ? '上浮' : '下浮'} ${offset.value}${offset.unit === 'pct' ? '%' : ''}`;
}

/** Live preview line of an indicator order: line value, target, distance, then the warnings. */
export function condIndicatorPreviewText(res) {
  if (!res) return '';
  if (res.ok === false) return condRefusalText(res);
  const parts = [];
  if (Number.isFinite(Number(res.line_value))) parts.push(`线值 ${fix2(res.line_value)}`);
  if (Number.isFinite(Number(res.target))) parts.push(`触发价 ${fix2(res.target)}`);
  if (Number.isFinite(Number(res.price))) parts.push(`现价 ${fix2(res.price)}`);
  if (Number.isFinite(Number(res.distance))) {
    const pct = Number(res.distance_pct);
    parts.push(`距离 ${fix2(res.distance)}${Number.isFinite(pct) ? `（${pct.toFixed(2)}%）` : ''}`);
  }
  if (Number.isFinite(Number(res.bars_used))) parts.push(`用了 ${res.bars_used} 根 K 线`);
  let text = parts.join(' · ');
  if (res.crossed) text += '。按这个方向现价已越过触发价，创建会被拒绝';
  return text;
}

/** What an active indicator order's list row shows from its `runtime`: 「线值 … · 触发价 … · 现价 …」 or the pause reason. */
export function condRuntimeText(order) {
  const runtime = order?.runtime;
  if (!runtime) return '';
  if (runtime.paused) return `暂停判断：${runtime.paused.message || runtime.paused.reason || '原因未知'}`;
  const parts = [];
  if (Number.isFinite(Number(runtime.line_value))) parts.push(`线值 ${fix2(runtime.line_value)}`);
  if (Number.isFinite(Number(runtime.target))) parts.push(`触发价 ${fix2(runtime.target)}`);
  if (Number.isFinite(Number(runtime.price))) parts.push(`现价 ${fix2(runtime.price)}`);
  return parts.join(' · ');
}

// ---- Phase 3: pointing at a chart line ------------------------------------------------------------------------------
export const COND_HIT_RADIUS_DESKTOP = 8; // px: a mouse is precise
export const COND_HIT_RADIUS_TOUCH = 14;  // px: a fingertip covers a thin line, so the target is wider
export const COND_TAP_MAX_MS = 1000;      // a touch counts as a tap only when released within this long...
export const COND_TAP_MAX_MOVE_PX = 10;   // ...and moved no further than this (a drag or a pinch is the chart's own gesture)

/**
 * The line nearest to a click, or null. `lines`: [{key, label, y}] with `y` the line's pixel row on the chart (a line
 * with no finite `y`, e.g. off the visible price range, is ignored). Only lines within `radiusPx` count; on a tie the
 * earlier one in the list wins. Returns the matching element of `lines`.
 */
export function hitTestLine(clickY, lines, { radiusPx = COND_HIT_RADIUS_DESKTOP } = {}) {
  const y = typeof clickY === 'number' ? clickY : NaN;
  if (!Number.isFinite(y) || !Array.isArray(lines)) return null;
  let best = null;
  let bestGap = Infinity;
  for (const line of lines) {
    const lineY = typeof line?.y === 'number' ? line.y : NaN;
    if (!Number.isFinite(lineY)) continue;
    const gap = Math.abs(lineY - y);
    if (gap <= radiusPx && gap < bestGap) { best = line; bestGap = gap; }
  }
  return best;
}

/** True when a press-and-release is a plain tap: quick, nearly still, one finger. */
export function isTap({ downMs, upMs, dx = 0, dy = 0, pointers = 1 }) {
  return pointers <= 1 && upMs - downMs <= COND_TAP_MAX_MS && Math.hypot(dx, dy) <= COND_TAP_MAX_MOVE_PX;
}

// ---- Phase 3: dragging the selected line to set the offset -----------------------------------------------------------
export const COND_DRAG_MIN_PX = 4; // a press that moves less than this is a plain click, not a drag
export const COND_ORDER_DRAG_MIN_PX = 3; // same idea for a drawn order line: a shorter vertical move is a click, not a 改价

/**
 * The 上浮 / 下浮 offset a drag implies: dragging above the line's value = above, below = below, as an absolute price gap
 * rounded to `step` (0.1). A gap that rounds to zero means 触碰. `value` is the string the offset input takes ('25.0').
 */
export function dragOffset({ lineValue, dragPrice, step = 0.1 }) {
  const line = Number(lineValue), drag = Number(dragPrice);
  if (!Number.isFinite(line) || !Number.isFinite(drag) || !(step > 0)) return { mode: 'touch', value: '' };
  const diff = drag - line;
  const units = Math.round(Math.abs(diff) / step);
  if (units === 0) return { mode: 'touch', value: '' };
  const decimals = Math.max(0, Math.ceil(-Math.log10(step) - 1e-9));
  return { mode: diff > 0 ? 'above' : 'below', value: (units * step).toFixed(decimals) };
}

/** The trigger price an offset gives (the line value itself for 触碰). */
export function dragTarget({ lineValue, mode, value }) {
  const line = Number(lineValue), gap = Number(value);
  if (mode === 'above') return line + gap;
  if (mode === 'below') return line - gap;
  return line;
}

/** 上穿 when the trigger sits above the live price, 下穿 below it; null when equal or there is no live price. */
export function dragDirection({ livePrice, target }) {
  const live = Number(livePrice), goal = Number(target);
  if (livePrice === null || livePrice === undefined || !Number.isFinite(live) || !Number.isFinite(goal)) return null;
  return goal > live ? 'up' : goal < live ? 'down' : null;
}

/** The floating label of the drag line: 「SMA7 +25.0」 / 「SMA7 -12.5」 / 「SMA7 触碰」. */
export function dragLabel({ label, mode, value }) {
  if (mode === 'above') return `${label} +${value}`;
  if (mode === 'below') return `${label} -${value}`;
  return `${label} 触碰`;
}

/**
 * Turn a line drag into the form fields that openCondDialog / updateCondDialogFromDrag apply.
 * Keeps offsetUnit as 'abs' (价差) and derives 上穿/下穿 from the target vs livePrice.
 */
export function dragToFormPatch({ lineKey, timeframe, lineValue, dragPrice, livePrice, step = 0.1 }) {
  const { mode, value } = dragOffset({ lineValue, dragPrice, step });
  const target = dragTarget({ lineValue, mode, value });
  return {
    kind: 'indicator',
    line: lineKey,
    timeframe,
    offsetMode: mode,
    offsetUnit: 'abs',
    offsetValue: value,
    direction: dragDirection({ livePrice, target }),
    target,
  };
}

/**
 * Turn the current conditional-order form into the chart's orange dashed preview line spec,
 * or null when the form is not in indicator mode or the offset is incomplete/invalid.
 */
export function formToDragPreview({ form, lineValue, lineLabel, color = COND_DOT_COLOR }) {
  if (!form || form.kind !== 'indicator') return null;
  const mode = form.offsetMode || 'touch';
  const unit = form.offsetUnit || 'abs';
  const raw = form.offsetValue === undefined || form.offsetValue === null ? '' : String(form.offsetValue).trim();
  if (mode !== 'touch' && raw === '') return null;
  const price = condLocalTarget({ condition: { offset: { mode, unit, value: raw } } }, lineValue);
  if (!Number.isFinite(price) || price <= 0) return null;
  const title = mode === 'touch'
    ? dragLabel({ label: lineLabel, mode: 'touch', value: '' })
    : unit === 'pct'
      ? `${lineLabel} ${mode === 'above' ? '+' : '-'}${raw}%`
      : dragLabel({ label: lineLabel, mode, value: raw });
  return { price, title, color };
}

// ---- 「按 C 在十字线价格设条件单」 ----------------------------------------------------------------------------------
// The chart under the pointer already shows a crosshair line: a lone C press opens the same non-modal sheet the line drag
// opens, with 固定价格 and the crosshair's price filled in. Nothing is created here — the form's own buttons still do that.
export const COND_QUICK_KEY = 'KeyC';
export const COND_QUICK_PRICE_STEP = 0.1; // the price box takes 2 decimals and BTC steps in 0.1 (COND_PRICE_STEPS' smallest)
export const COND_QUICK_NO_HOVER = '把鼠标停在某张 K 线上（出现十字线）再按 C。';
export const COND_QUICK_LOGGED_OUT = '按 C 建条件单要先登录：在页面右上角输入 Jesse 密码。';
export const COND_QUICK_PREVIEW_TITLE = '按 C 取的触发价';
// 按 C is the one entry that may cover a chart (the owner does not have to drag anything while it is open), so its sheet
// opens beside the mouse: 12 px of air below-right of the cursor, and never closer than 8 px to a window edge.
export const COND_QUICK_GAP = 12;
export const COND_QUICK_PAD = 8;

/** True for a lone C press outside any field: the modifiers belong to other shortcuts (Shift+W/E/Q…) and typing is typing. */
export function condQuickShortcut(event) {
  if (!event || event.repeat || event.isComposing) return false;
  if (event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) return false;
  if (String(event.code ?? '') !== COND_QUICK_KEY && String(event.key ?? '').toLowerCase() !== 'c') return false;
  const target = event.target;
  const tag = String(target?.tagName || '').toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable) return false;
  return true;
}

/**
 * The crosshair's price as a price-box string: rounded to `step` (0.1 for BTC) and checked against the box's own rule, so
 * the prefill can never be something 创建 would refuse as 「最多 2 位小数」.
 */
export function condQuickPrice(price, { step = COND_QUICK_PRICE_STEP } = {}) {
  const value = Number(price);
  const width = Number(step);
  if (!Number.isFinite(value) || value <= 0 || !Number.isFinite(width) || width <= 0) return null;
  const units = Math.round(value / width);
  // A price below half a step (an altcoin quoted in fractions of a cent) keeps its own 2 decimals instead of rounding to 0.
  const decimals = Math.max(0, Math.ceil(-Math.log10(width) - 1e-9));
  const text = String(Number((units > 0 ? units * width : value).toFixed(units > 0 ? decimals : 2)));
  return parseCondPrice(text);
}

/**
 * Whether a C press can prefill the sheet, and with what: {ok, reason, price, direction}. `support` is the
 * indicatorSourceCheck answer of the instrument on screen (conditional orders only exist for the Deepcoin BTC perpetual).
 */
export function condQuickPlan({ price, livePrice = null, loggedIn = false, support = null } = {}) {
  const trigger = condQuickPrice(price);
  if (trigger === null) return { ok: false, reason: COND_QUICK_NO_HOVER, price: null, direction: null };
  if (!loggedIn) return { ok: false, reason: COND_QUICK_LOGGED_OUT, price: trigger, direction: null };
  if (support && support.ok === false) return { ok: false, reason: support.message || COND_INDICATOR_UNSUPPORTED, price: trigger, direction: null };
  return { ok: true, reason: '', price: trigger, direction: condDirectionFor(livePrice, trigger) };
}

/**
 * What a C press does with the dialog: 'open' a new sheet, 'update' the trigger price of an already open fixed-price sheet
 * (the only kind that has a price box), or 'ignore' — a modal or another panel is open and must not be replaced.
 */
export function condQuickRoute({ sheetOpen = false, dialogOpen = false, panelOpen = false, kind = null } = {}) {
  if (sheetOpen) return kind === 'price' ? 'update' : 'ignore';
  if (dialogOpen || panelOpen) return 'ignore';
  return 'open';
}

/**
 * What a C press does when no crosshair price is under the pointer (the mouse sits on the sidebar, the chart was just
 * rebuilt, or the crosshair is stale): {action, closeList, reason}.
 *
 * 'dialog' opens the standard 新建条件单 dialog — the same one the 「+ 新建」 button opens, which asks the server for the
 * live price and fills the 触发价 itself. That is the whole point: a press nobody can see the effect of reads as a broken
 * shortcut, so a C press must always end in a visible surface or a status line.
 * 'message' writes the reason (logged out) in the status box, 'ignore' leaves the page alone because a sheet / modal is
 * already open and must not be replaced.
 * `closeList` tells the caller to close the 条件单 popover first: it used to swallow the press, and the standard dialog is
 * a modal that would open behind it.
 */
export function condQuickFallbackAction({ loggedIn = false, sheetOpen = false, dialogOpen = false, panelOpen = false } = {}) {
  if (!loggedIn) return { action: 'message', closeList: false, reason: COND_QUICK_LOGGED_OUT };
  if (sheetOpen || dialogOpen) return { action: 'ignore', closeList: false, reason: '' };
  return { action: 'dialog', closeList: Boolean(panelOpen), reason: '' };
}

/**
 * The price under the pointer, from the chart's own scale: `pointer.y - hostRect.top` is the height inside the host and the
 * series' `coordinateToPrice` turns it into the price the crosshair would have reported. Split out of the page's
 * condHoverFallback so the mapping (touch and out-of-scale answers included) is testable without a DOM.
 * Touch is refused: its pointer stays behind after the finger lifts, and the phone has no C key anyway.
 */
export function condQuickPointerPrice({ pointer, hostRect, toPrice } = {}) {
  if (!pointer || pointer.type === 'touch' || typeof toPrice !== 'function') return null;
  const top = Number(hostRect?.top);
  const y = Number(pointer.y);
  if (!Number.isFinite(top) || !Number.isFinite(y)) return null;
  const price = Number(toPrice(y - top));
  return Number.isFinite(price) && price > 0 ? price : null;
}

/**
 * Where the 按 C sheet goes: its top-left `gap` below-right of the pointer, so the cursor neither hides the 触发价 it was
 * read from nor sits under the buttons. When that would leave the window it flips to the other side of the pointer (left /
 * above) and is then clamped inside a `pad` margin — a window narrower or shorter than the panel pins it to the top-left
 * corner. `maxHeight` is the room left under the chosen top, so a taller panel scrolls instead of running off screen. All
 * numbers are whole pixels: this is written straight into left/top/max-height.
 */
export function condQuickPlacement({ pointer, size, viewport } = {}) {
  const vw = Math.max(0, Number(viewport?.w) || 0);
  const vh = Math.max(0, Number(viewport?.h) || 0);
  const w = Math.max(0, Number(size?.w) || 0);
  const h = Math.max(0, Number(size?.h) || 0);
  const x = Number(pointer?.x) || 0;
  const y = Number(pointer?.y) || 0;
  const right = x + COND_QUICK_GAP;
  const below = y + COND_QUICK_GAP;
  // Flipped side first (it may still be outside the window when the window is smaller than the panel), then clamped.
  const left = right + w <= vw - COND_QUICK_PAD ? right : Math.max(COND_QUICK_PAD, x - COND_QUICK_GAP - w);
  const top = below + h <= vh - COND_QUICK_PAD ? below : Math.max(COND_QUICK_PAD, y - COND_QUICK_GAP - h);
  const clampedLeft = Math.round(Math.max(COND_QUICK_PAD, Math.min(left, vw - COND_QUICK_PAD - w)));
  const clampedTop = Math.round(Math.max(COND_QUICK_PAD, Math.min(top, vh - COND_QUICK_PAD - h)));
  return { left: clampedLeft, top: clampedTop, maxHeight: Math.round(Math.max(0, vh - COND_QUICK_PAD - clampedTop)) };
}

/**
 * The orange dashed preview of a fixed-price form (the chart's counterpart of the typed 触发价), or null when the form is
 * not a fixed-price one or has no usable price. Mirrors formToDragPreview so the sheet draws one line either way.
 */
export function formToPricePreview({ form, color = COND_DOT_COLOR } = {}) {
  if (!form || form.kind !== 'price') return null;
  const price = parseCondPrice(form.price);
  if (price === null) return null;
  return { price: Number(price), title: COND_QUICK_PREVIEW_TITLE, color };
}

/**
 * Vertical scroll delta (px) to uncover a chart host above the bottom sheet.
 * Returns 0 when the sheet does not overlap the host or the host is already visible above it.
 */
export function sheetScrollDelta({ hostRect, sheetRect, pad = 12 }) {
  if (!hostRect || !sheetRect || !(sheetRect.width > 0) || !(sheetRect.height > 0)) return 0;
  const horizOverlap = sheetRect.left < hostRect.right && sheetRect.right > hostRect.left;
  if (!horizOverlap) return 0;
  const limitY = sheetRect.top - pad;
  if (hostRect.top >= 0 && hostRect.bottom <= limitY) return 0;
  if (hostRect.top < 8) return Math.round(hostRect.top - 8);
  const delta = hostRect.bottom - limitY;
  if (delta <= 0) return 0;
  return Math.round(Math.min(delta, Math.max(0, hostRect.top - 8)));
}

/**
 * Pure state machine for the conditional-order sheet/modal & selected indicator line.
 * Closing the sheet (× / Esc / outside click) keeps `selected: true` so the user can immediately re-drag;
 * submitting an order or closing the modal dialog clears `selected`.
 */
export function createCondSheetState(initial = { mode: 'closed', selected: false }) {
  let state = { mode: initial.mode ?? 'closed', selected: Boolean(initial.selected) };
  return {
    snapshot: () => ({ ...state }),
    isSheetOpen: () => state.mode === 'sheet',
    isModalOpen: () => state.mode === 'modal',
    canArmDrag: () => state.selected,
    selectLine() { state = { ...state, selected: true }; return { ...state }; },
    clearSelection() { state = { ...state, selected: false }; return { ...state }; },
    openSheet() { state = { mode: 'sheet', selected: true }; return { ...state }; },
    openModal() { state = { mode: 'modal', selected: state.selected }; return { ...state }; },
    close({ clearSelection = false } = {}) {
      const keepSelected = !clearSelection && state.mode !== 'modal' && state.selected;
      state = { mode: 'closed', selected: keepSelected };
      return { ...state };
    },
  };
}

// ---- Phase 3: trigger lines on the chart ----------------------------------------------------------------------------
export const COND_LINE_COLORS = { dry: '#8a94a6', live: '#f08c00' }; // rehearsal grey, real-money orange

/** The id `indicatorLineChoices` gives the line an indicator order follows (so a chart line can be matched to it). */
export function condIndicatorLineId(indicator) {
  if (!indicator) return '';
  if (indicator.type === 'MAGROUP') return `MAGROUP:${indicator.mode}:${indicator.line_period}`;
  if (indicator.type === 'BOLL') return `BOLL:${indicator.period}:${indicator.deviation}:${indicator.band}`;
  return `${indicator.type}:${indicator.period}`;
}

/**
 * An indicator order's trigger price from a line value the page has on screen: the line itself (触碰), or the line
 * plus / minus the offset (价差 in price, 百分比 of the line value). Null when the value or the offset is unusable.
 */
export function condLocalTarget(order, lineValue) {
  const offset = order?.condition?.offset;
  const base = Number(lineValue);
  if (!Number.isFinite(base) || base <= 0) return null;
  if (!offset || !offset.mode || offset.mode === 'touch') return base;
  const value = Number(offset.value);
  if (!Number.isFinite(value) || value < 0) return null;
  const delta = offset.unit === 'pct' ? base * value / 100 : value;
  return offset.mode === 'above' ? base + delta : base - delta;
}

/** 「多」/「空」/「平」/「平多」/「平空」: compact label of a trigger line (the price axis already displays the price, so
 * repeating it here only doubles the label width and covers candles when several orders are stacked). */
export function condLineTitle(order, _price) {
  const action = order?.action ?? {};
  const side = { long: '多', short: '空' }[action.side] ?? '';
  return action.type === 'open' ? side : (action.type === 'close_position' ? `平${side}` : '平');
}

/**
 * What to draw: one spec {id, price, title, color} per order still waiting (status active, not past its expiry).
 * `priceOf(order)` may supply a fresher trigger price (an indicator order following its line on screen); when it gives
 * nothing the order's own price / the engine's `runtime.target` is used. Orders without a usable price are skipped.
 */
export function condLineSpecs(orders, { now = Date.now(), priceOf = null } = {}) {
  const specs = [];
  for (const order of orders ?? []) {
    if (!condIsActive(order)) continue;
    if (Number.isFinite(Number(order?.expires_ms)) && Number(order.expires_ms) <= now) continue;
    const fresh = priceOf ? priceOf(order) : null;
    const price = Number.isFinite(fresh) && fresh > 0 ? fresh : condTargetOf(order);
    if (!Number.isFinite(price) || price <= 0) continue;
    specs.push({ id: order.id, price, title: condLineTitle(order, price), color: COND_LINE_COLORS[order?.dry_run === false ? 'live' : 'dry'] });
  }
  return specs;
}

// ---- 条件单线悬停: the × that cancels one order right on the chart (T-chart-cond-cancel) --------------------------
// Hovering a dashed trigger line pops a small label with a × beside the price axis. Only the hit test and the placement
// are pure; market.mjs owns the element and the request.
export const COND_LINE_HOVER_TOLERANCE_PX = 10; // px: a mouse resting on a thin dashed line is within this of its row

/**
 * The trigger line the mouse rests on, or null. `specs` are condLineSpecs' entries ({id, price, title, color}) and
 * `yOf(price)` maps a price to its pixel row on the chart (the series' priceToCoordinate).
 *
 * A line is pointable only when its row is a finite number inside [minY, maxY]: an order priced outside the visible
 * price range has no row (the series answers null), and one scrolled out of the pane must not be caught at the edge.
 * Picking the nearest row within `tolerance` means two nearby orders never fight over the pointer: the closer line wins.
 * Returns {spec, y} or null.
 */
export function pickHoveredCondLine(specs, yOf, mouseY, { tolerance = COND_LINE_HOVER_TOLERANCE_PX, minY = 0, maxY = Infinity } = {}) {
  const mouse = Number(mouseY);
  if (!Number.isFinite(mouse) || typeof yOf !== 'function' || !Array.isArray(specs) || specs.length === 0) return null;
  const limit = Number.isFinite(Number(tolerance)) && Number(tolerance) >= 0 ? Number(tolerance) : COND_LINE_HOVER_TOLERANCE_PX;
  const low = Number.isFinite(Number(minY)) ? Number(minY) : 0;
  const high = Number.isFinite(Number(maxY)) ? Number(maxY) : Infinity;
  let best = null;
  let bestGap = Infinity;
  for (const spec of specs) {
    // A strict number check, not Number(): priceToCoordinate's null (price off the scale) would otherwise read as row 0.
    const row = yOf(spec?.price);
    const y = typeof row === 'number' ? row : NaN;
    if (!Number.isFinite(y) || y < low || y > high) continue;
    const gap = Math.abs(y - mouse);
    if (gap <= limit && gap < bestGap) { best = { spec, y }; bestGap = gap; }
  }
  return best;
}

/**
 * Where the hover label sits inside a chart host: `top` is the line's row clamped a little away from the host's edges
 * (the CSS shifts it up by half its own height, so it stays centred on the line), `right` hugs the price axis (the
 * axis' own width plus a small gap) so the × never covers the row of the line it belongs to. Whole pixels: this is
 * written straight into the inline top / right. `axisWidth` is the right price scale's width, 0 when it cannot be read.
 */
export function condLineHoverPlacement(y, hostHeight, axisWidth, { pad = 4, edge = 12 } = {}) {
  const height = Math.max(0, Number(hostHeight) || 0);
  const row = Number(y);
  const top = Math.min(Math.max(Number.isFinite(row) ? row : edge, edge), Math.max(edge, height - edge));
  const right = Math.max(0, Math.round(Number.isFinite(Number(axisWidth)) ? Number(axisWidth) : 0)) + pad;
  return { top, right };
}

export const COND_DOT_COLOR = '#f08c00';
export const COND_DOT_RADIUS_PX = 4; // small handle on the latest point of the selected line

/**
 * Lightweight Charts series primitive that draws a small orange handle dot at the latest point of the selected
 * indicator line, so the user sees where to grab and drag without obscuring candles.
 */
export class SelectedDotPrimitive {
  constructor(point = null) {
    this.point = point;
    this.chart = null;
    this.series = null;
    this.requestRedraw = null;
    this.views = [{
      zOrder: () => 'top',
      renderer: () => ({ draw: target => this.draw(target) }),
    }];
  }

  attached({ chart, series, requestUpdate } = {}) {
    this.chart = chart ?? null;
    this.series = series ?? null;
    this.requestRedraw = typeof requestUpdate === 'function' ? requestUpdate : null;
  }

  detached() {
    this.chart = null;
    this.series = null;
    this.requestRedraw = null;
  }

  setPoint(point) {
    this.point = point && Number.isFinite(point.price) && point.time !== undefined && point.time !== null
      ? { time: point.time, price: point.price }
      : null;
    this.requestRedraw?.();
  }

  paneViews() { return this.views; }

  draw(target) {
    if (!this.chart || !this.series || !this.point || typeof target?.useBitmapCoordinateSpace !== 'function') return;
    let x, y;
    try {
      x = this.chart.timeScale().timeToCoordinate(this.point.time);
      y = this.series.priceToCoordinate(this.point.price);
    } catch { return; }
    if (typeof x !== 'number' || !Number.isFinite(x) || typeof y !== 'number' || !Number.isFinite(y)) return;
    target.useBitmapCoordinateSpace(({ context, horizontalPixelRatio, verticalPixelRatio }) => {
      const ratio = (horizontalPixelRatio + verticalPixelRatio) / 2;
      context.save?.();
      context.beginPath();
      context.arc(x * horizontalPixelRatio, y * verticalPixelRatio, COND_DOT_RADIUS_PX * ratio, 0, Math.PI * 2);
      context.fillStyle = COND_DOT_COLOR;
      context.fill();
      context.lineWidth = 1.5 * ratio;
      context.strokeStyle = '#ffffff';
      context.stroke();
      context.restore?.();
    });
  }
}

/** Whether every switch inside an options value is off: the library never reports a plain `false`, it expands it. */
export const allSwitchesOff = value => value === false
  || (Boolean(value) && typeof value === 'object' && Object.values(value).every(allSwitchesOff));

/** The chart's scroll / scale switches as the page builds it (market.mjs makePanel): what a line drag restores to. */
export const CHART_INTERACTION = {
  handleScroll: { mouseWheel: false, pressedMouseMove: true, horzTouchDrag: true, vertTouchDrag: false },
  handleScale: { pinch: true, mouseWheel: true, axisPressedMouseMove: { time: true, price: true } },
};

/**
 * Drag the selected (bold) line up / down to set an 上浮 / 下浮 gap. Only a press within the hit radius of the selected
 * line while armed returns true; any other press is left entirely to the chart and priceZoom. While armed, chart scroll/scale
 * and priceZoom are suspended and restored by `finish` on every exit path.
 */
export function createLineDrag({ panel, host, canArm, getTarget, getLivePrice, onDragMove, onDragEnd, onOpenDialog, keepPreviewLine }) {
  let st = null;
  const rowY = event => event.clientY - host.getBoundingClientRect().top;

  function finish(openDialog) {
    const s = st;
    if (!s) return;
    st = null;
    const keepLine = Boolean(keepPreviewLine?.(openDialog, s));
    try {
      for (const [type, fn, opts] of s.listeners) window.removeEventListener(type, fn, opts);
      host.removeEventListener('touchmove', preventTouchScroll);
      host.style.touchAction = s.savedTouchAction;
      try { host.releasePointerCapture?.(s.pointerId); } catch { /* not captured */ }
    } finally {
      try { panel.chart.applyOptions(s.saved); } catch { /* chart rebuilt: its options are fresh anyway */ }
      if (!keepLine && panel.dragPreviewLine) {
        try { panel.series.removePriceLine(panel.dragPreviewLine); } catch { /* chart rebuilt */ }
        panel.dragPreviewLine = null;
      }
      panel.priceZoom?.resume?.();
    }
    if (s.dragging) onDragEnd?.();
    if (openDialog && s.dragging && s.result) {
      const { mode, value, target, direction } = s.result;
      onOpenDialog?.({
        kind: 'indicator', line: s.target.key, timeframe: panel.tf,
        offsetMode: mode, offsetUnit: 'abs', offsetValue: value,
        direction, target, label: s.target.label,
      });
    }
  }
  const preventTouchScroll = event => { if (event.cancelable) event.preventDefault(); };

  function onMove(event) {
    const s = st;
    if (!s || event.pointerId !== s.pointerId) return;
    try {
      const y = rowY(event);
      if (!s.dragging) {
        if (Math.abs(y - s.startY) < COND_DRAG_MIN_PX) return;
        s.dragging = true;
      }
      if (event.cancelable) event.preventDefault();
      const dragPrice = panel.series.coordinateToPrice(y);
      if (!Number.isFinite(dragPrice)) return;
      const patch = dragToFormPatch({ lineKey: s.target.key, timeframe: panel.tf, lineValue: s.target.value, dragPrice, livePrice: getLivePrice?.() });
      s.result = { mode: patch.offsetMode, value: patch.offsetValue, target: patch.target, direction: patch.direction };
      const options = { price: patch.target, color: COND_DOT_COLOR, lineWidth: 1, lineStyle: 2, axisLabelVisible: true,
        title: dragLabel({ label: s.target.label, mode: patch.offsetMode, value: patch.offsetValue }) };
      if (panel.dragPreviewLine) panel.dragPreviewLine.applyOptions(options);
      else panel.dragPreviewLine = panel.series.createPriceLine(options);
      onDragMove?.({ ...patch, label: s.target.label });
    } catch { finish(false); }
  }
  const onUp = event => { if (st && event.pointerId === st.pointerId) finish(true); };
  const onCancel = event => { if (st && event.pointerId === st.pointerId) finish(false); };
  const onKey = event => { if (event.key === 'Escape' && st) finish(false); };

  return {
    active: () => Boolean(st),
    cancel: () => finish(false),
    tryArm(event) {
      if (st || event.isPrimary === false || !canArm?.()) return false;
      if (event.pointerType === 'mouse' && event.button !== 0) return false;
      const touch = event.pointerType === 'touch';
      const target = getTarget?.();
      if (!target) return false;
      const hit = hitTestLine(rowY(event), [target], { radiusPx: touch ? COND_HIT_RADIUS_TOUCH : COND_HIT_RADIUS_DESKTOP });
      if (!hit) return false;
      let saved;
      try {
        // A COPY: the library's options() hands out its live internal object and applyOptions() rewrites it in place, so
        // keeping the references made `saved` turn into the switched-off values too, and the chart never got its
        // scrolling / scaling back after a press on the selected line (2026-11-24, the chart froze after the order).
        const current = panel.chart.options();
        saved = structuredClone({ handleScroll: current.handleScroll, handleScale: current.handleScale });
        // Already switched off by something else (an earlier press that never finished): restore the page's own defaults.
        if (allSwitchesOff(saved.handleScroll) || allSwitchesOff(saved.handleScale)) saved = structuredClone(CHART_INTERACTION);
      } catch { return false; }
      st = { pointerId: event.pointerId, startY: rowY(event), target, touch, dragging: false, saved, result: null,
        savedTouchAction: host.style.touchAction, listeners: [] };
      const listeners = [['pointermove', onMove, { capture: true, passive: false }], ['pointerup', onUp, { capture: true }],
        ['pointercancel', onCancel, { capture: true }], ['keydown', onKey, { capture: true }], ['blur', () => finish(false), {}]];
      try {
        for (const [type, fn, opts] of listeners) window.addEventListener(type, fn, opts);
        st.listeners = listeners;
        panel.priceZoom?.suspend?.();
        panel.chart.applyOptions({ handleScroll: false, handleScale: false });
        host.style.touchAction = 'none';
        host.addEventListener('touchmove', preventTouchScroll, { passive: false });
      } catch { finish(false); return false; }
      return true;
    },
  };
}

/**
 * What dragging an existing order's trigger line to `dragPrice` should send: {body, targetPrice, direction, label}, or
 * null when the drag cannot become an update (no usable price, no side to cross from, no line value to measure against).
 * The price is snapped to 0.1 (BTC's tick) so the dragged line, the API body and the label all read the same number.
 * The direction follows the live price — an order always crosses towards it — so dragging a line across the current price
 * flips 上穿 / 下穿 instead of submitting a trigger the market has already met. Without a live price, or exactly on it, the
 * order keeps its own direction.
 * `lineValue` is the on-screen value of the line an indicator order follows: the server rebuilds the target from it, so an
 * indicator order cannot be re-priced without it. `body` is the POST /review/market/cond/update payload.
 */
export function buildCondDragUpdate(order, dragPrice, { livePrice = null, lineValue = null } = {}) {
  const raw = Number(dragPrice);
  if (!Number.isFinite(raw) || raw <= 0) return null;
  const snapped = Math.round(raw * 10) / 10;
  if (!(snapped > 0)) return null;
  const own = order?.condition?.direction;
  const direction = condDirectionFor(livePrice, snapped) ?? (own === 'up' || own === 'down' ? own : null);
  if (!direction) return null;
  const crossing = direction === 'up' ? '上穿' : '下穿';
  if (order?.condition?.kind === 'price') {
    // toFixed(1) keeps one decimal, the strip drops a pointless '.0' — the price box takes 2 decimals and the server
    // needs a plain positive decimal, both of which this satisfies.
    const price = snapped.toFixed(1).replace(/\.0$/, '');
    return { body: { id: order.id, price, direction }, targetPrice: snapped, direction, label: `松手改到 ${price}（${crossing}）` };
  }
  if (order?.condition?.kind === 'indicator') {
    const line = Number(lineValue);
    if (!Number.isFinite(line) || line <= 0) return null;
    // The gap is sent as an absolute price offset (价差), the same unit the line drag writes into the dialog.
    const { mode, value } = dragOffset({ lineValue: line, dragPrice: snapped });
    return {
      body: { id: order.id, offset: { mode, unit: 'abs', value }, direction },
      targetPrice: snapped, direction, label: `松手改到 ${snapped.toFixed(1)}（${crossing}）`,
    };
  }
  return null;
}

// ---- Phase 4: prefill an order from an old one (「复制」) or from a position (「条件平」) ---------------------------
/**
 * The `openCondDialog` prefill of an existing order, so 复制 can re-place it with a few edits: the same kind (fixed price
 * or indicator line), the same direction / offset / action, and how long it was meant to live. Nothing is submitted here;
 * the dialog only fills its fields and the owner still has to confirm.
 */
export function condPrefillFromOrder(order) {
  const condition = order?.condition ?? {};
  const action = order?.action ?? {};
  const indicator = condition.kind === 'indicator';
  const prefill = { kind: indicator ? 'indicator' : 'price', direction: condition.direction, note: order?.note ?? '' };
  if (indicator) {
    // `line` must be the id indicatorLineChoices hands out, or the dialog would fall back to the first line on the page.
    prefill.line = condIndicatorLineId(condition.indicator);
    prefill.timeframe = condition.timeframe;
    prefill.offsetMode = condition.offset?.mode ?? 'touch';
    prefill.offsetUnit = condition.offset?.unit ?? 'pct';
    prefill.offsetValue = condition.offset?.value ?? '';
  } else {
    prefill.price = condition.price;
  }
  if (action.type === 'open') {
    prefill.action = action.side === 'short' ? 'short' : 'long';
    prefill.qtyMode = action.qty_mode ?? 'fixed';
    prefill.qty = action.qty ?? '';
  } else if (action.type === 'close_position') {
    prefill.action = 'close_position';
    prefill.position = { side: action.side, qty: action.qty, avgPx: action.avg_px };
  } else if (action.type === 'close_all') {
    prefill.action = 'close_all';
  }
  // 有效期: the form only takes whole hours in COND_MIN_HOURS..COND_MAX_HOURS, so a stored span outside that range is dropped
  // (the dialog then keeps its own default) instead of handing the form a value validateCondForm would refuse.
  const created = Number(order?.created_ms);
  const expires = Number(order?.expires_ms);
  if (Number.isFinite(created) && Number.isFinite(expires)) {
    const hours = Math.round((expires - created) / 3600000);
    if (hours >= COND_MIN_HOURS && hours <= COND_MAX_HOURS) prefill.hours = hours;
  }
  return prefill;
}

/**
 * The `openCondDialog` prefill for a position row's 条件平 button: 平指定持仓 with that exact position. Only Deepcoin's
 * BTC perpetual can be a conditional order's target (the backend rebuilds it from that chart), so every other row gets
 * null and the button is not drawn at all.
 */
export function condPrefillFromPosition(row) {
  if (!row || row.inst_id !== COND_INDICATOR_SYMBOL) return null;
  return {
    kind: 'price',
    action: 'close_position',
    position: { side: row.side, qty: String(row.qty ?? ''), avgPx: String(row.avg_px_str ?? row.avg_px ?? '') },
  };
}
