import test from 'node:test';
import assert from 'node:assert/strict';

import {
  POSITIONS_POLL_MS,
  POSITIONS_WAIT_ENDPOINT,
  isNewerPositions,
  positionsWaitBackoff,
  positionsWaitBody,
  positionsWaitSeq,
  readPositionsWait,
} from '../jesse/static/review/market-positions.mjs';

test('the plain positions poll is only the 20-second fallback of the long poll', () => {
  assert.equal(POSITIONS_POLL_MS, 20000);
  assert.equal(POSITIONS_WAIT_ENDPOINT, '/review/market/positions/wait');
});

test('the long poll asks from a non-negative integer counter', () => {
  assert.deepEqual(positionsWaitBody(7), { after_seq: 7 });
  for (const value of [undefined, null, -3, 'later', NaN, Infinity]) {
    assert.deepEqual(positionsWaitBody(value), { after_seq: 0 });
  }
  assert.equal(positionsWaitSeq({ seq: '12.9' }), 12);
  assert.equal(positionsWaitSeq(null), 0);
});

test('a failed long poll backs off 2 / 5 / 10 seconds and stays at 10', () => {
  assert.deepEqual([0, 1, 2, 3, 9, -1, 'x'].map(positionsWaitBackoff), [2000, 5000, 10000, 10000, 10000, 2000, 2000]);
});

test('an answer is drawn only when it changed and carries a positions list', () => {
  const positions = [{ inst_id: 'BTC-USDT-SWAP', side: 'short', contracts: 1 }];
  assert.deepEqual(readPositionsWait({ configured: true, positions, fetched_at: 5, seq: 3, changed: true }),
    { seq: 3, configured: true, changed: true });
  assert.deepEqual(readPositionsWait({ configured: true, seq: 3, changed: false }),
    { seq: 3, configured: true, changed: false });
  // `changed` without a list is nothing to draw (never an empty panel by accident).
  assert.deepEqual(readPositionsWait({ seq: 4, changed: true }), { seq: 4, configured: true, changed: false });
  // Not configured ends the loop.
  assert.deepEqual(readPositionsWait({ configured: false, seq: 0, changed: false }),
    { seq: 0, configured: false, changed: false });
  // A restarted Jesse answers with a lower counter, and the page follows it.
  assert.equal(readPositionsWait({ configured: true, seq: 1, changed: false }).seq, 1);
  assert.deepEqual(readPositionsWait(null), { seq: 0, configured: true, changed: false });
});

test('an older positions answer never paints over a newer one', () => {
  assert.equal(isNewerPositions(1794839801, 1794839800), true);
  assert.equal(isNewerPositions(1794839800, 1794839800), true);
  assert.equal(isNewerPositions(1794839799, 1794839800), false);
  // Nothing drawn yet, or an answer without a stamp: accepted.
  assert.equal(isNewerPositions(1794839799, 0), true);
  assert.equal(isNewerPositions(undefined, 1794839800), true);
});
