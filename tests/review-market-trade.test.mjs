import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildIntentBody,
  calcClockOffset,
  computeTradeButtonStates,
  createDebouncer,
  describeHealthState,
  extractServerMaxQty,
  formatTradeReason,
  formatTradeStatusText,
  loadPendingSignals,
  parseDecimalScaled,
  parseMaxPositions,
  positionQtyString,
  prunePendingSignals,
  removePendingSignal,
  savePendingSignal,
  stepQty,
  syncServerMaxQty,
  TRADE_PENDING_KEY,
  validateTradeQty,
} from '../jesse/static/review/market-trade.mjs';

test('decimal precision avoids 0.1 + 0.2 float drift', () => {
  assert.equal(stepQty('0.1', 200), '0.3');
  assert.equal(stepQty('0.001', -5), '0.001'); // clamped to min 0.001
  assert.equal(stepQty('0.001', 1), '0.002');
  assert.equal(parseDecimalScaled('0.3'), 300000);
  assert.equal(parseDecimalScaled('-0.1'), null);
  assert.equal(parseDecimalScaled('abc'), null);
});

test('validateTradeQty checks min, format, and max limit', () => {
  assert.deepEqual(validateTradeQty('0.1', '0.3'), {
    valid: true,
    overLimit: false,
    qtyStr: '0.1',
    maxQtyStr: '0.3',
    reason: '',
  });
  assert.equal(validateTradeQty('0.3', '0.3').valid, true);
  const over = validateTradeQty('0.301', '0.3');
  assert.equal(over.valid, false);
  assert.equal(over.overLimit, true);
  assert.equal(over.reason, 'qty_over_limit');

  const tooSmall = validateTradeQty('0', '0.3');
  assert.equal(tooSmall.valid, false);
  assert.equal(tooSmall.reason, 'qty_invalid');
});

test('computeTradeButtonStates disables open on offline/high rtt/2 failures/invalid qty while keeping 全平 enabled', () => {
  const validQty = validateTradeQty('0.05', '0.3');
  const online = computeTradeButtonStates({
    configured: true,
    loggedIn: true,
    health: { ok: true, chrome: true, page_ok: true, page_state: { qty: '0.050' } },
    rttMs: 120,
    uiQty: '0.05',
    consecutiveFailures: 0,
    qtyValidation: validQty,
    now: 1000,
  });
  assert.equal(online.longDisabled, false);
  assert.equal(online.shortDisabled, false);
  assert.equal(online.closeAllDisabled, false);
  assert.equal(online.healthOk, true);

  // High RTT (> 1500ms) -> open disabled, closeAll still enabled
  const slow = computeTradeButtonStates({
    configured: true,
    loggedIn: true,
    health: { ok: true, page_state: { qty: '0.05' } },
    uiQty: '0.05',
    rttMs: 1600,
    consecutiveFailures: 0,
    qtyValidation: validQty,
    now: 1000,
  });
  assert.equal(slow.longDisabled, true);
  assert.equal(slow.shortDisabled, true);
  assert.equal(slow.closeAllDisabled, false);

  // 2 consecutive failures -> open disabled, closeAll still enabled
  const failed2 = computeTradeButtonStates({
    configured: true,
    loggedIn: true,
    health: { ok: true, page_state: { qty: '0.05' } },
    uiQty: '0.05',
    rttMs: 50,
    consecutiveFailures: 2,
    qtyValidation: validQty,
    now: 1000,
  });
  assert.equal(failed2.longDisabled, true);
  assert.equal(failed2.shortDisabled, true);
  assert.equal(failed2.closeAllDisabled, true); // v1.2: unreachable dims 全平 too

  // 1s button lock only locks that button
  const locked = computeTradeButtonStates({
    configured: true,
    loggedIn: true,
    health: { ok: true, page_state: { qty: '0.05' } },
    uiQty: '0.05',
    rttMs: 50,
    consecutiveFailures: 0,
    qtyValidation: validQty,
    locks: { long: 2000 },
    now: 1500,
  });
  assert.equal(locked.longDisabled, true);
  assert.equal(locked.shortDisabled, false);
  assert.equal(locked.closeAllDisabled, false);
});

test('calcClockOffset accounts for half RTT', () => {
  // Server says 10500 when client receives at 10000 with RTT 100ms -> sent/midpoint at 9950 -> offset +550
  assert.equal(calcClockOffset({ serverMs: 10500, clientRecvMs: 10000, rttMs: 100 }), 550);
  assert.equal(calcClockOffset({ serverMs: 10000, clientRecvMs: 10000, rttMs: 0 }), 0);
});

test('createDebouncer coalesces rapid calls and fires once after delay', () => {
  let nextId = 1;
  const scheduled = new Map();
  const timers = {
    setTimeout(fn, ms) {
      const id = nextId++;
      scheduled.set(id, { fn, ms });
      return id;
    },
    clearTimeout(id) {
      scheduled.delete(id);
    },
  };
  const calls = [];
  const debouncer = createDebouncer(val => calls.push(val), 400, timers);
  debouncer.call('0.001');
  debouncer.call('0.002');
  debouncer.call('0.003');
  assert.equal(scheduled.size, 1);
  const [{ fn, ms }] = scheduled.values();
  assert.equal(ms, 400);
  fn();
  assert.deepEqual(calls, ['0.003']);
});

test('buildIntentBody constructs string qty/symbol/side and dry_run flag', () => {
  const dryBody = buildIntentBody({
    type: 'open',
    id: 'uuid-1',
    seq: 3,
    clickedMs: 1700000000123.4,
    symbol: 'btcusdt',
    side: 'long',
    qty: '0.05',
    refPrice: 90000,
    dryRun: true,
  });
  assert.deepEqual(dryBody, {
    type: 'open',
    id: 'uuid-1',
    seq: 3,
    clicked_ms: 1700000000123,
    symbol: 'BTCUSDT',
    side: 'long',
    qty: '0.05',
    ref_price: 90000,
    dry_run: true,
  });
  assert.equal(typeof dryBody.qty, 'string');

  const liveLimit = buildIntentBody({
    type: 'set_limit',
    id: 'uuid-2',
    seq: 4,
    clickedMs: 1700000000200,
    maxQty: '0.2',
    dryRun: false,
  });
  assert.equal(liveLimit.max_qty, '0.2');
  assert.equal(liveLimit.dry_run, false);
});

test('pending signal storage saves only id/type/ts/ttl_ms and prunes expired entries', () => {
  const store = new Map();
  const storage = {
    getItem: k => store.get(k) ?? null,
    setItem: (k, v) => store.set(k, v),
    removeItem: k => store.delete(k),
  };

  savePendingSignal(storage, { id: 'old', type: 'open', ts: 1000, ttl_ms: 3000, secret: 'nope' }, 1000);
  savePendingSignal(storage, { id: 'new', type: 'open', ts: 400_000, ttl_ms: 3000 }, 400_000);

  const loaded = loadPendingSignals(storage, 401_000);
  assert.deepEqual(loaded, [{ id: 'new', type: 'open', ts: 400_000, ttl_ms: 3000 }]);
  assert.ok(!store.get(TRADE_PENDING_KEY).includes('secret'));

  removePendingSignal(storage, 'new', 401_000);
  assert.equal(store.has(TRADE_PENDING_KEY), false);
  assert.equal(prunePendingSignals('bad').length, 0);
});

test('health state & Chinese reason labels', () => {
  assert.equal(describeHealthState({ health: { ok: false, chrome: false }, rttMs: 10 }).label, '调试 Chrome 未连');
  assert.equal(describeHealthState({ health: { ok: false, chrome: true, page_ok: false }, rttMs: 10 }).label, '页面体检未过');
  assert.equal(describeHealthState({ health: { ok: true, page_state: { qty: '0.05' } },
    uiQty: '0.05', rttMs: 1600 }).rttWarn, true);
  assert.equal(formatTradeReason('rate_limited'), '已达每分钟开仓数上限');
  assert.equal(formatTradeReason('too_slow'), '网络太慢，未下单');
  assert.match(formatTradeStatusText('unknown'), /Deepcoin/);
});

test('formatTradeReason strips the receiver\'s rejected: prefix and knows bad_request', async () => {
  const { formatTradeReason } = await import('../jesse/static/review/market-trade.mjs');
  assert.equal(formatTradeReason('rejected:rate_limited'), '已达每分钟开仓数上限');
  assert.equal(formatTradeReason('bad_request'), '请求格式不对（接收器拒绝）');
});

test('validateTradeQty only accepts whole multiples of the 0.001 step', async () => {
  const { validateTradeQty } = await import('../jesse/static/review/market-trade.mjs');
  assert.equal(validateTradeQty('0.0015', '0.3').valid, false);
  assert.equal(validateTradeQty('0.0015', '0.3').reason, 'qty_invalid');
  assert.equal(validateTradeQty('0.002', '0.3').valid, true);
  assert.equal(validateTradeQty('0.3', '0.3').valid, true);
});

test('effectiveReceiptState never lets a duplicate of a refused id read as accepted', async () => {
  const { effectiveReceiptState } = await import('../jesse/static/review/market-trade.mjs');
  assert.deepEqual(effectiveReceiptState({ ok: true, status: 'duplicate', reason: 'rejected:rate_limited' }),
    { status: 'rejected', reason: 'rejected:rate_limited' });
  assert.deepEqual(effectiveReceiptState({ ok: true, status: 'duplicate', reason: 'done' }), { status: 'done', reason: '' });
  assert.deepEqual(effectiveReceiptState({ ok: true, status: 'duplicate', reason: '' }), { status: 'queued', reason: '' });
  assert.deepEqual(effectiveReceiptState({ ok: true, status: 'queued', reason: '' }), { status: 'queued', reason: '' });
});


test('contract v1.2: 9 receiver situations dim 做多/做空/全平 exactly as agreed', async () => {
  const { computeTradeButtonStates, evaluateTradeGate, validateTradeQty } = await import('../jesse/static/review/market-trade.mjs');
  const required = { symbol: 'BTCUSDT', margin_mode: '全仓', position_mode: '分仓', leverage: 'max' };
  const ps = over => ({ symbol: 'BTCUSDT', qty: '0.05', lev_long: 125, lev_short: 125, lev_max: 125, margin_mode: '全仓', position_mode: '分仓', unit: '币', ...over });
  const h = (over, blocking = []) => ({ ok: blocking.length === 0, required, page_state: ps(over), blocking });
  const cases = [
    ['normal', h({}), 100, 0, false, false],
    ['lev20', h({ lev_long: 20 }, [{ code: 'lev_long_not_max', text: '多头杠杆 20x，应为 125x' }]), 100, 0, true, false],
    ['isolated', h({ margin_mode: '逐仓' }, [{ code: 'margin_mode_mismatch', text: '逐仓，应为 全仓' }]), 100, 0, true, false],
    ['merged', h({ position_mode: '合仓' }, [{ code: 'position_mode_mismatch', text: '合仓，应为 分仓' }]), 100, 0, true, false],
    ['eth', h({ symbol: 'ETHUSDT' }, [{ code: 'symbol_mismatch', text: 'ETHUSDT，应为 BTCUSDT' }]), 100, 0, true, false],
    ['qty_other', h({ qty: '0.07' }), 100, 0, true, false],
    ['stale', h({}, [{ code: 'heartbeat_stale', text: '心跳过期' }]), 100, 0, true, false],
    ['chrome_down', h({ qty: null }, [{ code: 'chrome_down', text: 'Chrome 未连' }]), 100, 0, true, true],
    ['timeout', h({}), 1800, 0, true, false],
    ['two failures', null, null, 2, true, true],
  ];
  for (const [name, health, rtt, fails, openDim, closeDim] of cases) {
    const st = computeTradeButtonStates({
      configured: true, loggedIn: true, health, rttMs: rtt, consecutiveFailures: fails,
      qtyValidation: validateTradeQty('0.05', '0.3'), uiQty: '0.05', now: 1,
    });
    assert.equal(st.longDisabled, openDim, `${name} long`);
    assert.equal(st.shortDisabled, openDim, `${name} short`);
    assert.equal(st.closeAllDisabled, closeDim, `${name} close`);
    if (openDim) assert.ok(st.openReasons.length > 0, `${name} shows a reason`);
  }
  // qty text and numeric equality
  assert.equal(evaluateTradeGate({ health: h({ qty: '0.07' }), uiQty: '0.05' }).qtyText, '页面数量 0.07 ≠ 看盘页 0.05');
  assert.equal(evaluateTradeGate({ health: h({ qty: null }), uiQty: '0.05' }).qtyText, '页面数量 — ≠ 看盘页 0.05');
  assert.equal(evaluateTradeGate({ health: h({ qty: '0.050' }), uiQty: '0.05' }).qtyOk, true);
  // check rows: lev20 flags only the long-leverage row
  const rows = evaluateTradeGate({ health: h({ lev_long: 20 }, [{ code: 'lev_long_not_max', text: 'x' }]), uiQty: '0.05' }).checks;
  assert.deepEqual(rows.filter(r => !r.ok).map(r => r.key), ['lev_long']);
  assert.equal(rows.find(r => r.key === 'lev_long').expect, '最大 125x');
});

test('ratioQty: every 100U = 0.01 BTC, truncated to 0.01, never rounded up', async () => {
  const { ratioQty, restoreTradePanel } = await import('../jesse/static/review/market-trade.mjs');
  assert.equal(ratioQty('3080', 'full'), '0.3');
  assert.equal(ratioQty('3080', 'half'), '0.15');
  assert.equal(ratioQty('3080.99', 'full'), '0.3');
  assert.equal(ratioQty('3735.93', 'full'), '0.37');
  assert.equal(ratioQty('3735.93', 'half'), '0.18'); // 18.67 -> 18, not 19
  assert.equal(ratioQty('2880', 'full'), '0.28');
  assert.equal(ratioQty('99.99', 'full'), '');
  assert.equal(ratioQty('199.99', 'half'), '');
  assert.equal(ratioQty(null, 'full'), '');
  assert.equal(ratioQty('abc', 'half'), '');
  assert.equal(ratioQty('3080', 'third'), '0.1');
  assert.equal(ratioQty('900', 'third'), '0.03');
  assert.equal(ratioQty('299.99', 'third'), '');
  assert.equal(ratioQty('3080', 'fifth'), '0.06');
  assert.equal(ratioQty('6109.5', 'fifth'), '0.12');
  assert.equal(ratioQty('500', 'fifth'), '0.01');
  assert.equal(ratioQty('499.99', 'fifth'), '');
  assert.equal(restoreTradePanel({ getItem: () => 'ratio' }), 'ratio');
  assert.equal(restoreTradePanel({ getItem: () => 'x' }), 'standard');
  assert.equal(restoreTradePanel({ getItem: () => { throw new Error('blocked'); } }), 'standard');
});

test('Shift+Q shortcut: only a bare Shift+Q outside input fields, no key repeat', async () => {
  const { isCloseAllShortcut } = await import('../jesse/static/review/market-trade.mjs');
  const ev = (over = {}) => ({ code: 'KeyQ', shiftKey: true, ctrlKey: false, metaKey: false, altKey: false, repeat: false, target: { tagName: 'BODY' }, ...over });
  assert.equal(isCloseAllShortcut(ev()), true);
  assert.equal(isCloseAllShortcut(ev({ shiftKey: false })), false);
  assert.equal(isCloseAllShortcut(ev({ metaKey: true })), false);
  assert.equal(isCloseAllShortcut(ev({ ctrlKey: true })), false);
  assert.equal(isCloseAllShortcut(ev({ altKey: true })), false);
  assert.equal(isCloseAllShortcut(ev({ repeat: true })), false);
  assert.equal(isCloseAllShortcut(ev({ code: 'KeyW' })), false);
  assert.equal(isCloseAllShortcut(ev({ target: { tagName: 'INPUT' } })), false);
  assert.equal(isCloseAllShortcut(ev({ target: { tagName: 'TEXTAREA' } })), false);
  assert.equal(isCloseAllShortcut(ev({ target: { tagName: 'DIV', isContentEditable: true } })), false);
});

test('Shift+W / Shift+E map to long / short with the same input-field and repeat guards', async () => {
  const { tradeShortcutAction } = await import('../jesse/static/review/market-trade.mjs');
  const ev = (code, over = {}) => ({ code, shiftKey: true, ctrlKey: false, metaKey: false, altKey: false, repeat: false, target: { tagName: 'BODY' }, ...over });
  assert.equal(tradeShortcutAction(ev('KeyW')), 'long');
  assert.equal(tradeShortcutAction(ev('KeyE')), 'short');
  assert.equal(tradeShortcutAction(ev('KeyQ')), 'close_all');
  assert.equal(tradeShortcutAction(ev('KeyR')), 'fifth');
  assert.equal(tradeShortcutAction(ev('KeyS')), 'third');
  assert.equal(tradeShortcutAction(ev('KeyD')), 'half');
  assert.equal(tradeShortcutAction(ev('KeyF')), 'full');
  assert.equal(tradeShortcutAction(ev('KeyT')), null);
  assert.equal(tradeShortcutAction(ev('KeyW', { shiftKey: false })), null);
  assert.equal(tradeShortcutAction(ev('KeyW', { repeat: true })), null);
  assert.equal(tradeShortcutAction(ev('KeyE', { target: { tagName: 'INPUT' } })), null);
  assert.equal(tradeShortcutAction(ev('KeyE', { metaKey: true })), null);
});

test('parseMaxPositions: empty / 0 mean no limit, 1-99 whole numbers are limits, anything else is invalid', () => {
  assert.deepEqual(parseMaxPositions(''), { valid: true, value: null });
  assert.deepEqual(parseMaxPositions(' 0 '), { valid: true, value: null });
  assert.deepEqual(parseMaxPositions('4'), { valid: true, value: 4 });
  for (const bad of ['-1', '1.5', 'abc', '100', '4个']) assert.equal(parseMaxPositions(bad).valid, false, bad);
});

test('same-symbol position cap dims 做多/做空 only (never 全平) and fails closed when the count is unknown', () => {
  const base = {
    configured: true, loggedIn: true, health: { ok: true, page_state: { qty: '0.05' } }, rttMs: 100, uiQty: '0.05',
    qtyValidation: validateTradeQty('0.05', '0.3'), now: 1000,
  };
  const free = computeTradeButtonStates({ ...base, positionCount: 3, maxPositions: 4 });
  assert.equal(free.longDisabled, false);
  const full = computeTradeButtonStates({ ...base, positionCount: 4, maxPositions: 4 });
  assert.equal(full.longDisabled, true);
  assert.equal(full.shortDisabled, true);
  assert.equal(full.closeAllDisabled, false);
  assert.ok(full.openReasons.some(text => text.includes('已有 4 个持仓') && text.includes('上限 4')));
  const unknown = computeTradeButtonStates({ ...base, positionCount: null, maxPositions: 4 });
  assert.equal(unknown.longDisabled, true);
  // No limit set: the count is irrelevant, even when unknown.
  assert.equal(computeTradeButtonStates({ ...base, positionCount: null, maxPositions: null }).longDisabled, false);
});

test('buildIntentBody sends max_positions only on open and only as a positive integer', () => {
  const common = { id: 'a', clickedMs: 1000, qty: '0.01', side: 'long' };
  assert.equal(buildIntentBody({ ...common, type: 'open', maxPositions: 4 }).max_positions, 4);
  assert.equal('max_positions' in buildIntentBody({ ...common, type: 'open' }), false);
  assert.equal('max_positions' in buildIntentBody({ ...common, type: 'set_qty', maxPositions: 4 }), false);
});

test('close_position: intent body carries the card identity; qty string has no float tails; gate follows 全平', () => {
  const body = buildIntentBody({ type: 'close_position', id: 'c1', clickedMs: 1000, side: 'long', qty: '0.001', avgPx: '60196.4', liqPx: '1234.5', maxPositions: 3 });
  assert.deepEqual(
    { side: body.side, qty: body.qty, avg_px: body.avg_px, liq_px: body.liq_px, mp: body.max_positions, ref: body.ref_price },
    { side: 'long', qty: '0.001', avg_px: '60196.4', liq_px: '1234.5', mp: undefined, ref: undefined },
  );
  assert.equal('liq_px' in buildIntentBody({ type: 'close_position', id: 'c', clickedMs: 1, side: 'short', qty: '1', avgPx: '2' }), false);
  assert.equal(positionQtyString(0.001), '0.001');
  assert.equal(positionQtyString(0.30000000000000004), '0.3');
  assert.equal(positionQtyString(1e-7), '0.0000001');
  assert.equal(positionQtyString(0), '');
  const base = { configured: true, loggedIn: true, qtyValidation: validateTradeQty('0.05', '0.3'), uiQty: '0.05', now: 1000 };
  // Healthy, but a position cap is reached: opens dim, closing a position does not.
  const capped = computeTradeButtonStates({ ...base, health: { ok: true, page_state: { qty: '0.05' } }, positionCount: 4, maxPositions: 4 });
  assert.equal(capped.longDisabled, true);
  assert.equal(capped.closePositionDisabled, false);
  // Only an unreachable receiver or a down Chrome stops it (same as 全平).
  assert.equal(computeTradeButtonStates({ ...base, health: null }).closePositionDisabled, true);
  assert.equal(computeTradeButtonStates({ ...base, health: { ok: false, blocking: [{ code: 'chrome_down', text: 'x' }] } }).closePositionDisabled, true);
  assert.equal(computeTradeButtonStates({ ...base, health: { ok: false, blocking: [{ code: 'lev_long_not_max', text: 'x' }] } }).closePositionDisabled, false);
  assert.equal(computeTradeButtonStates({ ...base, health: { ok: true }, loggedIn: false }).closePositionDisabled, true);
});

test('extractServerMaxQty: normalizes a positive cap, null for missing / zero / negative / garbage', async () => {
  const { extractServerMaxQty } = await import('../jesse/static/review/market-trade.mjs');
  assert.equal(extractServerMaxQty({ limits: { max_qty: '0.3' } }), '0.3');
  assert.equal(extractServerMaxQty({ limits: { max_qty: '0.30' } }), '0.3');
  assert.equal(extractServerMaxQty({ limits: { max_qty: 0.5 } }), '0.5');
  assert.equal(extractServerMaxQty({ limits: { max_qty: '0' } }), null);
  assert.equal(extractServerMaxQty({ limits: { max_qty: '-0.1' } }), null);
  assert.equal(extractServerMaxQty({ limits: { max_qty: 'abc' } }), null);
  assert.equal(extractServerMaxQty({ limits: { max_qty: '' } }), null);
  assert.equal(extractServerMaxQty({ limits: {} }), null);
  assert.equal(extractServerMaxQty({}), null);
  assert.equal(extractServerMaxQty(null), null);
});

test('syncServerMaxQty: the receiver is authoritative unless the owner is typing or a set_limit is in flight', async () => {
  const { syncServerMaxQty } = await import('../jesse/static/review/market-trade.mjs');
  const health = qty => ({ limits: { max_qty: qty } });

  // Receiver restarted and reports its default 0.3 while the page cached 0.8 -> follow the receiver.
  assert.deepEqual(syncServerMaxQty({ currentMaxQty: '0.8', health: health('0.3'), now: 1000 }),
    { maxQty: '0.3', changed: true, clearPending: true });

  // The owner just sent set_limit; the receiver has not applied it yet, so the box keeps 0.8.
  assert.deepEqual(syncServerMaxQty({ currentMaxQty: '0.8', health: health('0.3'), now: 1000, pendingUntil: 2000 }),
    { maxQty: '0.8', changed: false, clearPending: false });

  // ...but once the receiver caught up inside that window, the window is settled.
  assert.deepEqual(syncServerMaxQty({ currentMaxQty: '0.8', health: health('0.80'), now: 1000, pendingUntil: 2000 }),
    { maxQty: '0.8', changed: false, clearPending: true });

  // Typing in the box is never overwritten.
  assert.deepEqual(syncServerMaxQty({ currentMaxQty: '0.8', health: health('0.3'), now: 5000, pendingUntil: 0, isEditing: true }),
    { maxQty: '0.8', changed: false, clearPending: false });

  // No limits in the health answer: nothing to sync.
  assert.deepEqual(syncServerMaxQty({ currentMaxQty: '0.8', health: { ok: true }, now: 5000 }),
    { maxQty: '0.8', changed: false, clearPending: false });
  assert.deepEqual(syncServerMaxQty({ currentMaxQty: '0.8', health: null }),
    { maxQty: '0.8', changed: false, clearPending: false });
});

test('formatTradeStatusText names the real cap only when one is passed', () => {
  // Default output is untouched (the page passes maxQty only on a qty_over_limit rejection).
  assert.equal(formatTradeStatusText('rejected', 'qty_over_limit'), '已拒绝：数量超过单笔上限');
  assert.equal(formatTradeStatusText('rejected', 'rejected:qty_over_limit'),
    '已拒绝：数量超过单笔上限');
  assert.equal(formatTradeStatusText('rejected', 'qty_over_limit', { maxQty: '0.3' }),
    '已拒绝：数量超过当前单笔上限 0.3 BTC，请先调高单笔上限');
  assert.equal(formatTradeStatusText('rejected', 'rejected:qty_over_limit', { maxQty: '0.3' }),
    '已拒绝：数量超过当前单笔上限 0.3 BTC，请先调高单笔上限');
  // A cap must never leak into other reasons or into an empty reason.
  assert.equal(formatTradeStatusText('rejected', 'rate_limited', { maxQty: '0.3' }), '已拒绝：已达每分钟开仓数上限');
  assert.equal(formatTradeStatusText('queued', '', { maxQty: '0.3' }), '已接收');
  assert.equal(formatTradeStatusText('rejected', 'qty_over_limit', { maxQty: '' }), '已拒绝：数量超过单笔上限');
});

test('createBalanceLoader: a click during the background poll shares its request instead of getting nothing', async () => {
  const { createBalanceLoader } = await import('../jesse/static/review/market-trade.mjs');
  let calls = 0;
  let release;
  const load = createBalanceLoader(() => { calls++; return new Promise(resolve => { release = resolve; }); });
  const poll = load();
  const click = load(); // lands while the poll is still waiting (the old code returned null here)
  assert.equal(calls, 1);
  release({ configured: true, balance: { bal: '6700.5' } });
  assert.deepEqual(await click, { balance: { bal: '6700.5' }, error: '' });
  assert.deepEqual(await poll, { balance: { bal: '6700.5' }, error: '' });
  // once settled, the next call asks Deepcoin again
  const next = load();
  assert.equal(calls, 2);
  release({ configured: true, balance: { bal: '1' } });
  assert.equal((await next).balance.bal, '1');
});

test('createBalanceLoader: failures resolve to a reason, never throw', async () => {
  const { createBalanceLoader } = await import('../jesse/static/review/market-trade.mjs');
  assert.deepEqual(await createBalanceLoader(async () => { throw new Error('超时'); })(), { balance: null, error: '超时' });
  assert.equal((await createBalanceLoader(async () => ({ configured: false }))()).error, '后端没配置 Deepcoin 接口');
  assert.equal((await createBalanceLoader(async () => ({ configured: true, balance: null }))()).error, 'Deepcoin 没返回 USDT 余额');
});

test('ratioFailureText: a failed read and a too-small balance are told apart', async () => {
  const { ratioFailureText } = await import('../jesse/static/review/market-trade.mjs');
  assert.equal(ratioFailureText({ balance: null, error: '超时' }, 'half'), '读取总资金失败（超时），数量未改，可稍后再点');
  assert.equal(ratioFailureText({ balance: { bal: '450' }, error: '' }, 'fifth'), '总资金 450 U 不够1/5量（至少需 500U），数量未改');
  assert.equal(ratioFailureText({ balance: { bal: '80' }, error: '' }, 'full'), '总资金 80 U 不够全量（至少需 100U），数量未改');
});
