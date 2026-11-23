import test from 'node:test';
import assert from 'node:assert/strict';

import { newestPosition, closeNewestConfirmText, closeNewestReason } from '../jesse/static/review/market-positions.mjs';
import { tradeShortcutAction } from '../jesse/static/review/market-trade.mjs';

test('newestPosition picks the largest opened_ms, ties go to the later row', () => {
  assert.equal(newestPosition([]), null);
  const a = { id: 'a', opened_ms: 100 };
  const b = { id: 'b', opened_ms: 300 };
  const c = { id: 'c', opened_ms: 300 };
  assert.equal(newestPosition([a, b]).id, 'b');
  assert.equal(newestPosition([b, a]).id, 'b');
  assert.equal(newestPosition([b, c, a]).id, 'c');
  assert.equal(newestPosition([{ id: 'x' }, { id: 'y' }]).id, 'y');
});

test('confirm text names side, qty, avg price and age', () => {
  const row = { side: 'long', qty: 0.05, inst_id: 'BTC-USDT-SWAP', avg_px_str: '90000', opened_ms: 1000000 };
  assert.equal(closeNewestConfirmText(row, 1000000 + 3 * 60000), '多 0.05 BTC 均价 90000，开仓约 3 分钟前，将市价平掉');
  assert.match(closeNewestConfirmText({ ...row, side: 'short', opened_ms: undefined }, 5), /^空 .*开仓时间未知/);
});

test('closeNewestReason gates both the button and the shortcut', () => {
  const row = { side: 'long' };
  assert.notEqual(closeNewestReason(null, false, false), '');
  assert.notEqual(closeNewestReason(row, true, false), '');
  assert.notEqual(closeNewestReason(row, false, true), '');
  assert.equal(closeNewestReason(row, false, false), '');
});

const ev = (over = {}) => ({ code: 'KeyA', key: 'A', shiftKey: true, ctrlKey: false, metaKey: false, altKey: false, repeat: false, target: { tagName: 'BODY' }, ...over });

test('Shift+A shortcut: fires only for a bare Shift+A outside fields', () => {
  assert.equal(tradeShortcutAction(ev()), 'close_newest');
  assert.equal(tradeShortcutAction(ev({ shiftKey: false, key: 'a' })), null);
  assert.equal(tradeShortcutAction(ev({ target: { tagName: 'INPUT' } })), null);
  assert.equal(tradeShortcutAction(ev({ target: { tagName: 'TEXTAREA' } })), null);
  assert.equal(tradeShortcutAction(ev({ target: { tagName: 'SELECT' } })), null);
  for (const mod of ['ctrlKey', 'metaKey', 'altKey']) assert.equal(tradeShortcutAction(ev({ [mod]: true })), null);
  assert.equal(tradeShortcutAction(ev({ repeat: true })), null);
});
