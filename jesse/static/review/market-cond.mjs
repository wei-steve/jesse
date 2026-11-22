// Conditional-order (条件单) pure helpers for the 看行情 page, phase 1 (fixed price orders).
// No DOM, no fetch: tests/review-market-cond.test.mjs runs every function here directly with node.
// The server (jesse/services/cond_model.py) owns every rule and answers with Chinese messages; the checks here only
// catch typos before a request goes out, so a rule changed on the server never needs a matching change here to stay safe.
import { validateTradeQty } from './market-trade.mjs?v=20261121v';

export const COND_ENDPOINTS = {
  list: '/review/market/cond/list',
  create: '/review/market/cond/create',
  cancel: '/review/market/cond/cancel',
  preview: '/review/market/cond/preview',
  wait: '/review/market/cond/wait',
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

// Phase 1 is rehearsal only: every order is created with dry_run on, and the server forces it while LIVE_ALLOWED is off.
export const COND_PHASE_NOTE = '第一阶段只演练：触发后只检查下单器能否找到按钮，不会真下单。';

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

const TERMINAL = new Set(['done', 'failed', 'unknown', 'cancelled', 'expired', 'missed']);
const BAD = new Set(['failed', 'unknown', 'missed']);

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
  if (parseCondPrice(form.price) === null) errors.price = '触发价要填正数，最多 2 位小数';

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
  return { kind: 'price', direction: form.direction, price: parseCondPrice(form.price) ?? decimalText(form.price) };
}

/**
 * The body of POST /cond/create. `ctx`: {clientId, dryRun, maxPositions}. `dryRun` defaults to true: phase 1 never
 * asks for a live order (the server would force it back anyway). Call validateCondForm first.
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

export const condIsActive = order => order?.status === 'active';
export const condIsOpen = order => order?.status === 'active' || order?.status === 'triggering' || order?.status === 'sent';
export const condModeLabel = order => (order?.dry_run === false ? '实盘' : '演练');

/** Badge colour class for a status: ok (done), bad (failed / unknown / missed), wait (waiting), neutral (the rest). */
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
  const when = `价格${condition.direction === 'up' ? '上穿' : '下穿'} ${condition.price}`;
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
  const target = Number(order?.condition?.price);
  const last = Number(price);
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
    detail: String(order?.status_detail ?? ''),
    note: String(order?.note ?? ''),
  };
}

/** Waiting orders first (nearest to the current price first when it is known), then the finished ones, newest first. */
export function sortCondOrders(orders, price = null) {
  const last = Number(price);
  const gap = order => {
    const target = Number(order?.condition?.price);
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
  const status = event?.status ?? order?.status;
  const label = order?.status_label || { triggering: '触发中', sent: '已发出', done: '已完成', failed: '失败', unknown: '状态未知',
    cancelled: '已撤销', expired: '已过期', missed: '已错过' }[status] || status || '';
  const what = order ? `（${order.summary || describeCondOrder(order)}）` : '';
  const detail = String(event?.text ?? '').trim();
  const text = `条件单${what}：${label}${detail ? `，${detail}` : ''}${status === 'unknown' ? '。请到 Deepcoin 确认' : ''}`;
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
  const price = Number(res.price);
  if (!Number.isFinite(price)) return '';
  const pct = Number(res.distance_pct);
  const base = `现价 ${price.toFixed(1)}，距触发价 ${Number(res.distance).toFixed(1)}${Number.isFinite(pct) ? `（${pct.toFixed(2)}%）` : ''}`;
  return res.crossed ? `${base}。按这个方向现价已越过，创建会被拒绝` : base;
}
