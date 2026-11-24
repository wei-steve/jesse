// The crosshair of the market page follows the pointer across every timeframe. The library reports no `time` while
// the pointer is in the empty space right of the newest candle, so that moment is derived from the pointer's logical
// position instead (hoverTimeInWhitespace), and a timeframe that has no such bar yet keeps its vertical line on its
// own newest bar (linkedBarTime) instead of losing the crosshair entirely.
import test from 'node:test';
import assert from 'node:assert/strict';
import { hoverTimeInWhitespace, linkedBarTime } from '../jesse/static/review/market-data.mjs';
import { barOpen } from '../jesse/static/review/market-sources.mjs';

// --- The moment the empty space right of the newest candle stands for ---------------------------------------------

test('one bar right of the newest candle is one step past it', () => {
  // The newest 1m candle is the last index of the data set; the pointer sits over the next slot.
  assert.equal(hoverTimeInWhitespace({ logical: 11, lastIndex: 10, lastTime: 1763000000 - 60, stepSeconds: 60 }),
    1763000000);
});

test('the third bar right of the newest candle is three steps past it', () => {
  assert.equal(hoverTimeInWhitespace({ logical: 13, lastIndex: 10, lastTime: 1763000000 - 60, stepSeconds: 60 }),
    1763000000 + 120);
});

test('a pointer between two slots snaps to the nearer bar of the timeframe', () => {
  const last = { lastIndex: 10, lastTime: 1762999940 };
  // 10.4 is still the newest bar's own slot, 10.6 the one after it.
  assert.equal(hoverTimeInWhitespace({ ...last, logical: 10.4, stepSeconds: 60 }), 1762999940);
  assert.equal(hoverTimeInWhitespace({ ...last, logical: 10.6, stepSeconds: 60 }), 1763000000);
  assert.equal(hoverTimeInWhitespace({ ...last, logical: 11.4, stepSeconds: 60 }), 1763000000);
  assert.equal(hoverTimeInWhitespace({ ...last, logical: 11.6, stepSeconds: 60 }), 1763000060);
});

test('the step is the timeframe of the hovered chart (4h bars, a daily bar)', () => {
  assert.equal(hoverTimeInWhitespace({ logical: 401, lastIndex: 400, lastTime: 1762992000, stepSeconds: 4 * 3600 }),
    1762992000 + 4 * 3600);
  assert.equal(hoverTimeInWhitespace({ logical: 21, lastIndex: 20, lastTime: 1762905600, stepSeconds: 86400 }),
    1762905600 + 86400);
});

test('a logical position that is not past the newest bar is not whitespace', () => {
  // The pointer is over the bars (or left of them): the library gives a real time there, nothing to derive.
  for (const logical of [10, 9, 0, -3]) {
    assert.equal(hoverTimeInWhitespace({ logical, lastIndex: 10, lastTime: 1762999940, stepSeconds: 60 }), null, String(logical));
  }
});

test('without a logical position, a bar time or a bar step there is no hover time', () => {
  const all = { logical: 13, lastIndex: 10, lastTime: 1762999940, stepSeconds: 60 };
  for (const broken of [{ logical: undefined }, { logical: NaN }, { lastIndex: null },
    { lastTime: undefined }, { lastTime: Infinity }, { stepSeconds: 0 }, { stepSeconds: -1 },
    { stepSeconds: undefined }, { stepSeconds: NaN }]) {
    assert.equal(hoverTimeInWhitespace({ ...all, ...broken }), null, JSON.stringify(broken));
  }
  assert.equal(hoverTimeInWhitespace(), null);
});

test('the derived moment lands on the bar grid of every other timeframe', () => {
  // The newest 1m bar (16:00 UTC) plus three minutes is 16:03, which barOpen folds into the 16:00 15m bar.
  const time = hoverTimeInWhitespace({ logical: 3, lastIndex: 0, lastTime: 1763136000, stepSeconds: 60 });
  assert.equal(time, 1763136180);
  assert.equal(barOpen(time, '15m', 'binance'), 1763136000);
  assert.equal(barOpen(time, '4h', 'binance'), 1763136000);
});

// --- Which bar a linked chart points at ---------------------------------------------------------------------------

const panelOf = ({ closed = [], forming = null } = {}) => ({
  candles: closed.map(time => ({ time, open: 1, close: 1 })),
  closes: new Map(closed.map(time => [time, 1])),
  forming: forming === null ? null : { time: forming, open: 1, close: 1 },
});

test('a chart that draws the hovered bar marks that bar', () => {
  const panel = panelOf({ closed: [100, 200, 300] });
  assert.equal(linkedBarTime(panel, 200), 200);
  assert.equal(linkedBarTime(panel, 300), 300);
});

test('a chart whose newest bar is still forming marks that bar too', () => {
  const panel = panelOf({ closed: [100, 200], forming: 300 });
  assert.equal(linkedBarTime(panel, 300), 300);
});

test('a moment past the newest bar clamps to the newest bar the chart draws', () => {
  // The pointer is right of the newest candle of a slower chart: its vertical line stays on that candle.
  assert.equal(linkedBarTime(panelOf({ closed: [100, 200, 300] }), 400), 300);
  assert.equal(linkedBarTime(panelOf({ closed: [100, 200, 300] }), 300 + 7 * 86400), 300);
  // The forming bar is newer than the last closed one, so it is the one to keep.
  assert.equal(linkedBarTime(panelOf({ closed: [100, 200], forming: 300 }), 400), 300);
});

test('a moment before the oldest bar of a chart has nothing to point at', () => {
  assert.equal(linkedBarTime(panelOf({ closed: [200, 300] }), 100), null);
});

test('a chart with no bars, or no moment, marks nothing', () => {
  assert.equal(linkedBarTime(panelOf(), 200), null);
  assert.equal(linkedBarTime(panelOf({ closed: [100] }), null), null);
  assert.equal(linkedBarTime(panelOf({ closed: [100] }), undefined), null);
  assert.equal(linkedBarTime(panelOf({ closed: [100] }), NaN), null);
  assert.equal(linkedBarTime(null, 100), null);
});
