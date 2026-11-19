import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildIntentBody,
  calcClockOffset,
  computeTradeButtonStates,
  createDebouncer,
  describeHealthState,
  formatTradeReason,
  formatTradeStatusText,
  loadPendingSignals,
  parseDecimalScaled,
  prunePendingSignals,
  removePendingSignal,
  savePendingSignal,
  stepQty,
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
    health: { ok: true, chrome: true, page_ok: true },
    rttMs: 120,
    consecutiveFailures: 0,
    qtyValidation: validQty,
    now: 1000,
  });
  assert.deepEqual(online, {
    longDisabled: false,
    shortDisabled: false,
    closeAllDisabled: false,
    healthOk: true,
  });

  // High RTT (> 1500ms) -> open disabled, closeAll still enabled
  const slow = computeTradeButtonStates({
    configured: true,
    loggedIn: true,
    health: { ok: true },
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
    health: { ok: true },
    rttMs: 50,
    consecutiveFailures: 2,
    qtyValidation: validQty,
    now: 1000,
  });
  assert.equal(failed2.longDisabled, true);
  assert.equal(failed2.shortDisabled, true);
  assert.equal(failed2.closeAllDisabled, false);

  // 1s button lock only locks that button
  const locked = computeTradeButtonStates({
    configured: true,
    loggedIn: true,
    health: { ok: true },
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
  assert.equal(describeHealthState({ health: { ok: true }, rttMs: 1600 }).rttWarn, true);
  assert.equal(formatTradeReason('rate_limited'), '已达每分钟 3 单上限');
  assert.equal(formatTradeReason('too_slow'), '网络太慢，未下单');
  assert.match(formatTradeStatusText('unknown'), /Deepcoin/);
});

test('formatTradeReason strips the receiver\'s rejected: prefix and knows bad_request', async () => {
  const { formatTradeReason } = await import('../jesse/static/review/market-trade.mjs');
  assert.equal(formatTradeReason('rejected:rate_limited'), '已达每分钟 3 单上限');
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
