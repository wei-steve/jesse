import test from 'node:test';
import assert from 'node:assert/strict';
import {
  COND_ENDPOINTS, buildCondCreateBody, condDirectionFor, condEngineNotice, condEventNotice, condOrderView,
  condPrefillFromOrder, condPrefillFromPosition, condPreviewText, condRefusalText, condRemaining, condStatusTone,
  countActiveCondOrders, describeCondOrder, mergeCondEvents, parseCondPrice, sortCondOrders, stepCondPrice, validateCondForm,
  COND_LINE_HOVER_TOLERANCE_PX, condLineHoverPlacement, pickHoveredCondLine,
  COND_ORDER_DRAG_MIN_PX, buildCondDragUpdate,
} from '../jesse/static/review/market-cond.mjs?v=20261121u';

const form = (over = {}) => ({ direction: 'up', price: '93500.5', action: 'long', qtyMode: 'fixed', qty: '0.05', hours: 24, note: '', position: null, ...over });

test('endpoints are the six POST routes of the conditional-order API', () => {
  assert.deepEqual(Object.keys(COND_ENDPOINTS), ['list', 'create', 'cancel', 'preview', 'wait', 'update']);
  assert.equal(COND_ENDPOINTS.update, '/review/market/cond/update');
  for (const path of Object.values(COND_ENDPOINTS)) assert.match(path, /^\/review\/market\/cond\//);
});

test('parseCondPrice accepts positive prices with up to 2 decimals only', () => {
  assert.equal(parseCondPrice('93500.5'), '93500.5');
  assert.equal(parseCondPrice(' 100 '), '100');
  for (const bad of ['', '0', '0.00', '-5', '1.234', 'abc', '1e5', '12345678901', null]) assert.equal(parseCondPrice(bad), null, String(bad));
});

test('stepCondPrice adds a step, rounds to 2 decimals and never goes to zero', () => {
  assert.equal(stepCondPrice('100', '0.1'), '100.1');
  assert.equal(stepCondPrice('100.1', '-0.1'), '100');
  assert.equal(stepCondPrice('', '10', '90000'), '90010');
  assert.equal(stepCondPrice('5', '-10'), '5');
  assert.equal(stepCondPrice('', '10'), '');
});

test('condDirectionFor picks the side the trigger lies on', () => {
  assert.equal(condDirectionFor(90000, 91000), 'up');
  assert.equal(condDirectionFor(90000, 89000), 'down');
  assert.equal(condDirectionFor(90000, 90000), null);
  assert.equal(condDirectionFor(null, 90000), null);
});

test('validateCondForm accepts a good fixed-qty open and names each bad field', () => {
  assert.deepEqual(validateCondForm(form()), { valid: true, errors: {} });
  const bad = validateCondForm(form({ direction: '', price: '1.234', qty: '0.0005', hours: 100, note: 'x'.repeat(61) }));
  assert.equal(bad.valid, false);
  assert.deepEqual(Object.keys(bad.errors).sort(), ['direction', 'hours', 'note', 'price', 'qty']);
  assert.ok(Object.values(bad.errors).every(text => /[一-鿿]/.test(text)));
});

test('validateCondForm checks the fixed qty against the 单笔上限 but not half/full or close_all', () => {
  assert.equal(validateCondForm(form({ qty: '0.5' }), { maxQty: '0.3' }).errors.qty !== undefined, true);
  assert.equal(validateCondForm(form({ qtyMode: 'half', qty: '' })).valid, true);
  assert.equal(validateCondForm(form({ qtyMode: 'full', qty: 'zzz' })).valid, true);
  assert.equal(validateCondForm(form({ action: 'close_all', qty: '' })).valid, true);
  assert.equal(validateCondForm(form({ qtyMode: 'weird' })).errors.qty !== undefined, true);
});

test('validateCondForm needs a chosen position for close_position', () => {
  assert.ok(validateCondForm(form({ action: 'close_position' })).errors.position);
  const position = { side: 'long', qty: '0.05', avgPx: '60196.4' };
  assert.equal(validateCondForm(form({ action: 'close_position', position })).valid, true);
  assert.ok(validateCondForm(form({ action: 'nope' })).errors.action);
});

test('buildCondCreateBody builds the request for each action', () => {
  const open = buildCondCreateBody(form(), { clientId: 'abc-1', maxPositions: 3 });
  assert.deepEqual(open, {
    client_id: 'abc-1',
    condition: { kind: 'price', direction: 'up', price: '93500.5' },
    action: { type: 'open', side: 'long', qty_mode: 'fixed', qty: '0.05', max_positions: 3 },
    expires_hours: 24, dry_run: true, note: '',
  });
  const half = buildCondCreateBody(form({ action: 'short', qtyMode: 'half', direction: 'down', note: ' 回踩 ' }), { clientId: 'abc-2' });
  assert.deepEqual(half.action, { type: 'open', side: 'short', qty_mode: 'half', max_positions: null });
  assert.equal(half.note, '回踩');
  assert.deepEqual(buildCondCreateBody(form({ action: 'close_all' }), { clientId: 'x' }).action, { type: 'close_all' });
  const close = buildCondCreateBody(form({ action: 'close_position', position: { side: 'short', qty: '0.2', avgPx: '61000.1' } }), { clientId: 'y' });
  assert.deepEqual(close.action, { type: 'close_position', side: 'short', qty: '0.2', avg_px: '61000.1' });
});

test('buildCondCreateBody always asks for a rehearsal unless told otherwise', () => {
  assert.equal(buildCondCreateBody(form(), { clientId: 'a' }).dry_run, true);
  assert.equal(buildCondCreateBody(form(), { clientId: 'a', dryRun: undefined }).dry_run, true);
  assert.equal(buildCondCreateBody(form(), { clientId: 'a', dryRun: false }).dry_run, false);
});

test('condRefusalText prefers the server message and falls back by reason', () => {
  assert.equal(condRefusalText({ ok: false, reason: 'already_crossed', message: '现价已在上方' }), '现价已在上方');
  assert.match(condRefusalText({ ok: false, reason: 'feed_down' }), /行情中断/);
  assert.match(condRefusalText({ ok: false, reason: 'weird_new' }), /weird_new/);
  assert.match(condRefusalText(null), /没有成功/);
});

test('condRemaining words the time left', () => {
  const now = 1_000_000_000_000;
  assert.equal(condRemaining(now + (23 * 60 + 5) * 60000, now), '23 小时 5 分后过期');
  assert.equal(condRemaining(now + 30 * 60000, now), '30 分后过期');
  assert.equal(condRemaining(now + 20000, now), '不到 1 分钟后过期');
  assert.equal(condRemaining(now - 60000, now), '已到期');
  assert.equal(condRemaining(null, now), '');
});

const order = (over = {}) => ({
  id: 'aaaaaaaaaaaa', status: 'active', status_label: '等待触发', dry_run: true, created_ms: 1, updated_ms: 1, expires_ms: 1_000_000_000_000 + 3600000,
  condition: { kind: 'price', direction: 'up', price: '93500.5' },
  action: { type: 'open', side: 'long', qty_mode: 'fixed', qty: '0.05' }, ...over,
});

test('describeCondOrder mirrors the server sentence', () => {
  assert.equal(describeCondOrder(order()), '价格上穿 93500.5 → 市价做多 0.05 BTC · 演练');
  assert.equal(describeCondOrder(order({ condition: { direction: 'down', price: '90000' }, action: { type: 'open', side: 'short', qty_mode: 'full' } })), '价格下穿 90000 → 市价做空 全量 · 演练');
  assert.equal(describeCondOrder(order({ dry_run: false, action: { type: 'close_all' } })), '价格上穿 93500.5 → 全部平仓 · 实盘');
  assert.match(describeCondOrder(order({ action: { type: 'close_position', side: 'long', qty: '0.1', avg_px: '60000' } })), /平指定多仓 0\.1 BTC（均价 60000）/);
});

test('condOrderView uses the server summary, shows rehearsal and the distance of a waiting order', () => {
  const now = 1_000_000_000_000;
  const view = condOrderView(order({ summary: '服务端一句话' }), { now, price: 93000 });
  assert.equal(view.summary, '服务端一句话');
  assert.equal(view.modeLabel, '演练');
  assert.equal(view.live, false);
  assert.equal(view.active, true);
  assert.equal(view.remaining, '1 小时 0 分后过期');
  assert.equal(view.distance, '距现价 +500.5（0.54%）');
  const done = condOrderView(order({ status: 'done', status_label: '已完成' }), { now, price: 93000 });
  assert.equal(done.remaining, '');
  assert.equal(done.distance, '');
  assert.equal(done.terminal, true);
  assert.equal(condOrderView(order({ dry_run: false })).live, true);
});

test('condStatusTone groups statuses', () => {
  assert.equal(condStatusTone('active'), 'wait');
  assert.equal(condStatusTone('sent'), 'wait');
  assert.equal(condStatusTone('done'), 'ok');
  for (const status of ['failed', 'needs_check', 'unknown', 'missed']) assert.equal(condStatusTone(status), 'bad');
  for (const status of ['cancelled', 'expired']) assert.equal(condStatusTone(status), 'neutral');
});

test('a needs_check order is finished and reads as 需人工核对', () => {
  const view = condOrderView(order({ status: 'needs_check', status_label: '需人工核对' }), { now: 1_000_000_000_000, price: 93000 });
  assert.equal(view.terminal, true);
  assert.equal(view.active, false);
  assert.equal(view.modeLabel, '演练');
  assert.equal(view.tone, 'bad');
  assert.equal(view.statusLabel, '需人工核对');
  assert.equal(view.remaining, '');
  assert.equal(view.distance, '');
});

test('sortCondOrders: waiting first by distance, then the rest newest first', () => {
  const orders = [
    order({ id: 'old-done00000', status: 'done', updated_ms: 5 }),
    order({ id: 'far-active00', condition: { direction: 'up', price: '99000' } }),
    order({ id: 'new-done0000', status: 'failed', updated_ms: 9 }),
    order({ id: 'near-active0', condition: { direction: 'up', price: '93100' } }),
    order({ id: 'sent-order00', status: 'sent', updated_ms: 7 }),
  ];
  assert.deepEqual(sortCondOrders(orders, 93000).map(o => o.id), ['near-active0', 'far-active00', 'sent-order00', 'new-done0000', 'old-done00000']);
  assert.deepEqual(sortCondOrders(null), []);
  assert.equal(countActiveCondOrders(orders), 2);
});

test('mergeCondEvents keeps only new events and moves seq forward', () => {
  const first = mergeCondEvents(3, { seq: 5, events: [{ seq: 3, id: 'a' }, { seq: 4, id: 'b' }, { seq: 5, id: 'c' }] });
  assert.deepEqual(first.events.map(e => e.id), ['b', 'c']);
  assert.equal(first.seq, 5);
  assert.equal(first.resynced, false);
  const again = mergeCondEvents(5, { seq: 5, events: [{ seq: 5, id: 'c' }] });
  assert.deepEqual(again.events, []);
  assert.equal(again.seq, 5);
});

test('mergeCondEvents follows an engine restart (server seq below the page seq)', () => {
  const merged = mergeCondEvents(40, { seq: 2, events: [] });
  assert.deepEqual(merged, { seq: 2, events: [], resynced: true });
});

test('mergeCondEvents survives a missing or odd answer', () => {
  assert.deepEqual(mergeCondEvents(2, {}), { seq: 2, events: [], resynced: false });
  assert.deepEqual(mergeCondEvents(2, { seq: 'x', events: [{ seq: 'y' }, null] }), { seq: 2, events: [], resynced: false });
});

test('condEventNotice words an event with its order and flags unknown / failure', () => {
  const done = condEventNotice({ status: 'done', text: 'dry_run matches=1' }, order({ summary: '价格上穿 93500.5 → 市价做多 0.05 BTC · 演练', status: 'done', status_label: '已完成' }));
  assert.equal(done.tone, 'ok');
  assert.match(done.text, /条件单（价格上穿 93500\.5.*）：已完成，dry_run matches=1/);
  const unknown = condEventNotice({ status: 'unknown', text: '' }, null);
  assert.equal(unknown.tone, 'bad');
  assert.match(unknown.text, /请到 Deepcoin 确认/);
  assert.equal(condEventNotice({ status: 'cancelled', text: '' }).tone, '');
});

test('condEventNotice words a needs_check order and points at Deepcoin once', () => {
  const fallback = condEventNotice({ status: 'needs_check', text: '持仓已变化' });
  assert.equal(fallback.tone, 'bad');
  assert.match(fallback.text, /需人工核对/);
  assert.match(fallback.text, /持仓已变化。请到 Deepcoin 确认$/);
  // The engine's own detail already says 「请到 Deepcoin 人工核对」: the pointer is not repeated.
  const engine = condEventNotice({ status: 'needs_check', text: '下单器报失败（click_timeout），但持仓已变化（新增：多 0.05 BTC（均价 93500.2）），请到 Deepcoin 人工核对，切勿重复下单' });
  assert.equal(engine.text.match(/Deepcoin/g).length, 1);
});

test('condEngineNotice reports feed loss, a stopped engine and a damaged store', () => {
  assert.deepEqual(condEngineNotice(null), { text: '', tone: '' });
  assert.deepEqual(condEngineNotice({ state: 'running', feed: 'ws' }, 2), { text: '', tone: '' });
  assert.equal(condEngineNotice({ state: 'stopped', feed: 'off' }, 0).text, '');
  assert.equal(condEngineNotice({ state: 'stopped', feed: 'off' }, 1).tone, 'bad');
  const down = condEngineNotice({ state: 'feed_down', feed: 'down' }, 1);
  assert.equal(down.tone, 'bad');
  assert.match(down.text, /行情中断/);
  assert.match(down.text, /已错过/);
  assert.equal(condEngineNotice({ state: 'running', feed: 'rest' }, 1).tone, 'warn');
  assert.equal(condEngineNotice({ state: 'store_error', feed: 'off' }, 0).tone, 'bad');
  assert.equal(condEngineNotice({ state: 'locked_by_other', feed: 'off' }, 0).tone, 'bad');
});

test('condPreviewText shows distance, the crossed warning and refusals', () => {
  assert.equal(condPreviewText({ ok: true, price: 93000, distance: 500.5, distance_pct: 0.5355 }), '现价 93000.0，距触发价 500.5（0.54%）');
  assert.match(condPreviewText({ ok: true, price: 93000, distance: 5, distance_pct: 0.01, crossed: true }), /已越过/);
  assert.equal(condPreviewText({ ok: false, reason: 'feed_down', message: '行情中断，暂时拿不到现价' }), '行情中断，暂时拿不到现价');
  assert.equal(condPreviewText(null), '');
});

// ---- 复制为新单 / 条件平: the prefill objects openCondDialog takes (T-h4b) ----
const HOUR = 3600000;
const copyOrder = (over = {}) => ({
  id: 'copy-order01', status: 'active', created_ms: 1_000 * HOUR, expires_ms: 1_025 * HOUR, note: '',
  condition: { kind: 'price', direction: 'up', price: '93500.5' },
  action: { type: 'open', side: 'long', qty_mode: 'fixed', qty: '0.05' },
  ...over,
});

test('condPrefillFromOrder copies a fixed-price open long', () => {
  assert.deepEqual(condPrefillFromOrder(copyOrder()), {
    kind: 'price', direction: 'up', price: '93500.5', action: 'long', qtyMode: 'fixed', qty: '0.05', hours: 25, note: '',
  });
  // Half / full sizes carry no qty of their own; the dialog keeps the mode and falls back to the page's 数量 box.
  const half = condPrefillFromOrder(copyOrder({ action: { type: 'open', side: 'short', qty_mode: 'half', qty: null } }));
  assert.equal(half.action, 'short');
  assert.equal(half.qtyMode, 'half');
  assert.equal(half.qty, '');
});

test('condPrefillFromOrder copies an indicator line with its offset and timeframe', () => {
  const prefill = condPrefillFromOrder(copyOrder({
    note: ' 跌破就反向 ',
    condition: { kind: 'indicator', direction: 'down', timeframe: '15m', indicator: { type: 'BOLL', period: 20, deviation: 2, band: 'upper' },
      offset: { mode: 'below', unit: 'pct', value: '0.35' } },
    action: { type: 'open', side: 'short', qty_mode: 'fixed', qty: '0.01' },
  }));
  assert.deepEqual(prefill, {
    kind: 'indicator', direction: 'down', line: 'BOLL:20:2:upper', timeframe: '15m', offsetMode: 'below', offsetUnit: 'pct',
    offsetValue: '0.35', action: 'short', qtyMode: 'fixed', qty: '0.01', hours: 25, note: ' 跌破就反向 ',
  });
  // An absolute gap and a 触碰 order without an offset still prefill the three offset fields.
  const abs = condPrefillFromOrder(copyOrder({ condition: { kind: 'indicator', direction: 'up', timeframe: '1h', indicator: { type: 'MA', period: 200 },
    offset: { mode: 'above', unit: 'abs', value: '120.5' } } }));
  assert.equal(abs.line, 'MA:200');
  assert.equal(abs.offsetUnit, 'abs');
  assert.equal(abs.offsetValue, '120.5');
  const touch = condPrefillFromOrder(copyOrder({ condition: { kind: 'indicator', direction: 'up', timeframe: '4h', indicator: { type: 'EMA', period: 50 } } }));
  assert.equal(touch.offsetMode, 'touch');
  assert.equal(touch.offsetUnit, 'pct');
  assert.equal(touch.offsetValue, '');
});

test('condPrefillFromOrder copies 全平 and 平指定持仓 without inventing a quantity', () => {
  const all = condPrefillFromOrder(copyOrder({ action: { type: 'close_all' } }));
  assert.equal(all.action, 'close_all');
  assert.equal('qtyMode' in all, false);
  assert.equal('position' in all, false);
  const one = condPrefillFromOrder(copyOrder({ action: { type: 'close_position', side: 'long', qty: '0.05', avg_px: '60196.4' } }));
  assert.equal(one.action, 'close_position');
  assert.deepEqual(one.position, { side: 'long', qty: '0.05', avgPx: '60196.4' });
  assert.equal('qty' in one, false);
});

test('condPrefillFromOrder back-calculates the 有效期 and drops a span the form would refuse', () => {
  assert.equal(condPrefillFromOrder(copyOrder({ created_ms: 10 * HOUR, expires_ms: 82 * HOUR })).hours, 72);
  // Rounded to whole hours, and only 1..72 h survives: a 30 h order keeps 30, a 90 h or 0.4 h one keeps nothing.
  assert.equal(condPrefillFromOrder(copyOrder({ created_ms: 0, expires_ms: 30 * HOUR + 20 * 60000 })).hours, 30);
  assert.equal('hours' in condPrefillFromOrder(copyOrder({ created_ms: 0, expires_ms: 90 * HOUR })), false);
  assert.equal('hours' in condPrefillFromOrder(copyOrder({ created_ms: 0, expires_ms: 0.4 * HOUR })), false);
  assert.equal('hours' in condPrefillFromOrder(copyOrder({ created_ms: undefined, expires_ms: undefined })), false);
  assert.equal('hours' in condPrefillFromOrder(copyOrder({ created_ms: 0, expires_ms: 'soon' })), false);
});

test('condPrefillFromOrder survives a half-filled order without throwing', () => {
  // Nothing to copy but the kind: the dialog then keeps its own defaults (blank price, its own 数量 / 有效期).
  const blank = { kind: 'price', direction: undefined, price: undefined, note: '' };
  assert.deepEqual(condPrefillFromOrder(null), blank);
  assert.deepEqual(condPrefillFromOrder({}), blank);
  assert.deepEqual(condPrefillFromOrder({ condition: null, action: null }), blank);
});

test('condPrefillFromPosition targets one Deepcoin BTC perpetual position only', () => {
  // from the row
  const btc = { inst_id: 'BTC-USDT-SWAP', side: 'long', qty: '0.05', avg_px_str: '60196.4', avg_px: 60196.43 };
  assert.deepEqual(condPrefillFromPosition(btc), {
    kind: 'price', action: 'close_position', position: { side: 'long', qty: '0.05', avgPx: '60196.4' },
  });
  // avg_px_str missing: the number is used, as a string, because the form compares text.
  assert.deepEqual(condPrefillFromPosition({ inst_id: 'BTC-USDT-SWAP', side: 'short', qty: 0.01, avg_px: 61234.5 }).position,
    { side: 'short', qty: '0.01', avgPx: '61234.5' });
  // Another coin, another market, or nothing at all: no button is drawn for those rows.
  assert.equal(condPrefillFromPosition({ inst_id: 'ETH-USDT-SWAP', side: 'long', qty: '1.5', avg_px_str: '3000.1' }), null);
  assert.equal(condPrefillFromPosition({ inst_id: 'BTC-USDT', side: 'long', qty: '0.05', avg_px_str: '60196.4' }), null);
  assert.equal(condPrefillFromPosition(null), null);
});

// ---- 条件单线悬停 (T-chart-cond-cancel): the hover hit test and the × placement ----
const hoverSpec = (id, price) => ({ id, price, title: `条件 多 ${price}`, color: '#f08c00' });
// A fake chart: every price is its own row, so a test reads the tolerance in plain pixels.
const rowOf = price => ({ 93000: 100, 93500: 160, 94000: 260 })[price] ?? null;

test('pickHoveredCondLine hits the line under the mouse and misses beyond the tolerance', () => {
  const specs = [hoverSpec('a', 93000)];
  assert.deepEqual(pickHoveredCondLine(specs, rowOf, 104), { spec: specs[0], y: 100 });
  // Exactly on the tolerance still counts (the edge of the target), one pixel past it does not.
  assert.equal(pickHoveredCondLine(specs, rowOf, 100 + COND_LINE_HOVER_TOLERANCE_PX)?.spec.id, 'a');
  assert.equal(pickHoveredCondLine(specs, rowOf, 100 + COND_LINE_HOVER_TOLERANCE_PX + 1), null);
  assert.equal(COND_LINE_HOVER_TOLERANCE_PX, 10);
  // A caller may tighten the target.
  assert.equal(pickHoveredCondLine(specs, rowOf, 104, { tolerance: 2 }), null);
});

test('pickHoveredCondLine picks the nearer of two close lines', () => {
  // Two rows 10 px apart, both inside the default tolerance.
  const twoRows = price => ({ 93000: 100, 93500: 110 })[price] ?? null;
  const specs = [hoverSpec('upper', 93000), hoverSpec('lower', 93500)];
  assert.deepEqual(pickHoveredCondLine(specs, twoRows, 104), { spec: specs[0], y: 100 });
  assert.deepEqual(pickHoveredCondLine(specs, twoRows, 106), { spec: specs[1], y: 110 });
  // An exact tie goes to the earlier line, so a repaint cannot make the overlay jump between two orders.
  assert.equal(pickHoveredCondLine(specs, twoRows, 105).spec.id, 'upper');
});

test('pickHoveredCondLine ignores lines with no row or outside the visible range', () => {
  // 94000 has no row on this chart (off the visible price scale) and 99999 is not a price the fake knows either.
  const specs = [hoverSpec('offscreen', 94000), hoverSpec('unknown', 99999), hoverSpec('shown', 93500)];
  assert.equal(pickHoveredCondLine(specs, rowOf, 160).spec.id, 'shown');
  // Scrolled out of the pane: the same rows, but only 0..200 is visible.
  assert.equal(pickHoveredCondLine(specs, rowOf, 260, { maxY: 200 }), null);
  assert.equal(pickHoveredCondLine([hoverSpec('high', 94000)], rowOf, 260, { maxY: 200 }), null);
  assert.equal(pickHoveredCondLine([hoverSpec('high', 94000)], rowOf, 260, { minY: 0, maxY: 245 }), null);
});

test('pickHoveredCondLine is safe with a bad mouse position, no specs or a broken yOf', () => {
  const specs = [hoverSpec('a', 93000)];
  for (const mouseY of [NaN, Infinity, undefined, null, 'over the chart']) {
    assert.equal(pickHoveredCondLine(specs, rowOf, mouseY), null, String(mouseY));
  }
  assert.equal(pickHoveredCondLine([], rowOf, 100), null);
  assert.equal(pickHoveredCondLine(null, rowOf, 100), null);
  assert.equal(pickHoveredCondLine(specs, null, 100), null);
  assert.equal(pickHoveredCondLine(specs, () => NaN, 100), null);
  assert.equal(pickHoveredCondLine(specs, () => null, 100), null); // priceToCoordinate's answer off the scale
  assert.equal(pickHoveredCondLine([hoverSpec('a', undefined)], rowOf, 100), null);
});

test('condLineHoverPlacement sits on the line, just left of the price axis', () => {
  assert.deepEqual(condLineHoverPlacement(120, 245, 58), { top: 120, right: 62 });
  assert.deepEqual(condLineHoverPlacement(120.4, 245, 57.6), { top: 120.4, right: 62 });
  // pad and edge are the caller's to choose.
  assert.deepEqual(condLineHoverPlacement(120, 245, 58, { pad: 2, edge: 20 }), { top: 120, right: 60 });
});

test('condLineHoverPlacement clamps the row away from the top and bottom edges', () => {
  assert.deepEqual(condLineHoverPlacement(0, 245, 58), { top: 12, right: 62 });
  assert.deepEqual(condLineHoverPlacement(-40, 245, 58), { top: 12, right: 62 });
  assert.deepEqual(condLineHoverPlacement(245, 245, 58), { top: 233, right: 62 });
  assert.deepEqual(condLineHoverPlacement(1000, 245, 58), { top: 233, right: 62 });
  // A host shorter than two edges cannot honour both: the top edge wins so the label stays on screen.
  assert.deepEqual(condLineHoverPlacement(10, 16, 58), { top: 12, right: 62 });
  // A negative/absent height behaves like an unsized host.
  assert.deepEqual(condLineHoverPlacement(NaN, 0, 58), { top: 12, right: 62 });
});

test('condLineHoverPlacement falls back to a bare pad when the axis width is unreadable', () => {
  for (const axisWidth of [undefined, null, NaN, Infinity, -30]) {
    assert.equal(condLineHoverPlacement(120, 245, axisWidth).right, 4, String(axisWidth));
  }
  assert.equal(condLineHoverPlacement(120, 245, 0).right, 4);
  assert.equal(condLineHoverPlacement(120, 245).right, 4);
});

// ---- 拖动已有条件单线改价 (T-cond-drag-price-fe): the pure buildCondDragUpdate ----
const priceOrder = (over = {}) => ({ id: 'o1', status: 'active', dry_run: true,
  condition: { kind: 'price', direction: 'down', price: '59000' }, action: { type: 'open', side: 'long', qty_mode: 'fixed', qty: '0.05' }, ...over });
const lineOrder = (over = {}) => ({ id: 'o2', status: 'active', dry_run: true,
  condition: { kind: 'indicator', direction: 'up', timeframe: '15m', offset: { mode: 'above', unit: 'abs', value: '50' },
    indicator: { type: 'SMA', period: 7 } }, action: { type: 'open', side: 'long', qty_mode: 'fixed', qty: '0.05' }, ...over });

test('COND_ORDER_DRAG_MIN_PX is the 3 px a press must move to become a drag', () => {
  assert.equal(COND_ORDER_DRAG_MIN_PX, 3);
});

test('buildCondDragUpdate re-prices a fixed-price order, snapping to 0.1 and following the live price', () => {
  // Above the live price → 上穿, price formatted without a pointless '.0'.
  const up = buildCondDragUpdate(priceOrder(), 59200.04, { livePrice: 59100 });
  assert.deepEqual(up, {
    body: { id: 'o1', price: '59200', direction: 'up' },
    targetPrice: 59200, direction: 'up', label: '松手改到 59200（上穿）',
  });
  // Below the live price → 下穿, and the 0.1 tick is kept when the price is not whole.
  const down = buildCondDragUpdate(priceOrder(), 58999.46, { livePrice: 59100 });
  assert.deepEqual(down.body, { id: 'o1', price: '58999.5', direction: 'down' });
  assert.equal(down.targetPrice, 58999.5);
  assert.equal(down.label, '松手改到 58999.5（下穿）');
  // 0.1 snapping: 59200.06 is nearer 59200.1 than 59200.
  assert.equal(buildCondDragUpdate(priceOrder(), 59200.06, { livePrice: 59100 }).targetPrice, 59200.1);
  assert.equal(buildCondDragUpdate(priceOrder(), 59200.04, { livePrice: 59100 }).targetPrice, 59200);
});

test('buildCondDragUpdate flips the direction when the dragged line crosses the live price', () => {
  const order = priceOrder(); // the order itself is 下穿 at 59000, live price 59100
  assert.equal(buildCondDragUpdate(order, 59000, { livePrice: 59100 }).direction, 'down');
  assert.equal(buildCondDragUpdate(order, 59200, { livePrice: 59100 }).direction, 'up');
  // Exactly on the live price: no side can be derived from it, so the order keeps its own.
  const onIt = buildCondDragUpdate(order, 59100, { livePrice: 59100 });
  assert.equal(onIt.direction, 'down');
  assert.equal(onIt.body.price, '59100');
  // No live price at all: the order's own direction stands.
  assert.equal(buildCondDragUpdate(priceOrder({ condition: { kind: 'price', direction: 'up', price: '59000' } }), 58800).direction, 'up');
  // Neither a live price nor a stored direction: nothing safe to send.
  assert.equal(buildCondDragUpdate(priceOrder({ condition: { kind: 'price', price: '59000' } }), 58800), null);
  assert.equal(buildCondDragUpdate(priceOrder({ condition: { kind: 'price', direction: 'sideways', price: '59000' } }), 58800), null);
});

test('buildCondDragUpdate turns an indicator line drag into an absolute offset', () => {
  // Above the line → 上浮 (above), below → 下浮 (below), the same price always → 触碰.
  const above = buildCondDragUpdate(lineOrder(), 60125.04, { livePrice: 60000, lineValue: 60000 });
  assert.deepEqual(above, {
    body: { id: 'o2', offset: { mode: 'above', unit: 'abs', value: '125.0' }, direction: 'up' },
    targetPrice: 60125, direction: 'up', label: '松手改到 60125.0（上穿）',
  });
  const below = buildCondDragUpdate(lineOrder(), 59874.97, { livePrice: 60100, lineValue: 60000 });
  assert.deepEqual(below.body, { id: 'o2', offset: { mode: 'below', unit: 'abs', value: '125.0' }, direction: 'down' });
  const touch = buildCondDragUpdate(lineOrder(), 60000.04, { livePrice: 60100, lineValue: 60000 });
  assert.deepEqual(touch.body.offset, { mode: 'touch', unit: 'abs', value: '' });
  // An indicator order cannot be re-priced without the line value the server measures the offset against.
  assert.equal(buildCondDragUpdate(lineOrder(), 60125, { livePrice: 60000 }), null);
  assert.equal(buildCondDragUpdate(lineOrder(), 60125, { livePrice: 60000, lineValue: 0 }), null);
  assert.equal(buildCondDragUpdate(lineOrder(), 60125, { livePrice: 60000, lineValue: 'nope' }), null);
});

test('buildCondDragUpdate refuses prices that cannot be a trigger price', () => {
  for (const bad of [NaN, 0, -1, -0.04, Infinity, -Infinity, undefined, null, 'abc', '']) {
    assert.equal(buildCondDragUpdate(priceOrder(), bad, { livePrice: 59100 }), null, String(bad));
  }
  // A price that rounds to 0 must not become '0.0' either.
  assert.equal(buildCondDragUpdate(priceOrder(), 0.04, { livePrice: 59100 }), null);
  // Only the two known condition kinds can be dragged.
  assert.equal(buildCondDragUpdate({ id: 'x', condition: { kind: 'time', direction: 'up' } }, 59000, { livePrice: 59100 }), null);
  assert.equal(buildCondDragUpdate(null, 59000, { livePrice: 59100 }), null);
});

test('buildCondDragUpdate keeps the price a plain decimal the server accepts', () => {
  const body = buildCondDragUpdate(priceOrder(), 123456.789, { livePrice: 120000 }).body;
  assert.match(body.price, /^\d+(\.\d)?$/);
  assert.equal(body.price, '123456.8');
});
