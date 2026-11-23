import test from 'node:test';
import assert from 'node:assert/strict';
import {
  aggregateCandles, sma, lastClosedCandle, contextAt, executionMarkers, centeredRange, contextPointsFor, linkTimeRanges,
} from '../jesse/static/review/data.mjs';

// UTC-aligned, complete minute bars; asymmetric OHLC catches swapped fields.
const minutes = (count, start = 0) => Array.from({ length: count }, (_, i) => ({
  time: start + i * 60, open: 100 + i, high: 106 + i,
  low: 97 + i, close: 102 + i, volume: i + 1,
}));

test('aggregates UTC-aligned OHLCV and preserves source bars', () => {
  const source = minutes(6).reverse();
  const before = structuredClone(source);
  assert.deepEqual(aggregateCandles(source, 3), {
    candles: [
      { time: 0, open: 100, high: 108, low: 97, close: 104, volume: 6 },
      { time: 180, open: 103, high: 111, low: 100, close: 107, volume: 15 },
    ], omittedBuckets: 0,
  });
  assert.deepEqual(source, before);
});

test('does not fabricate incomplete boundary or gapped context candles', () => {
  const source = minutes(10, 60).filter(c => c.time !== 240);
  const result = aggregateCandles(source, 3);
  assert.deepEqual(result.candles.map(c => c.time), [360]);
  assert.equal(result.omittedBuckets, 3);
});

test('rejects duplicate timestamps, non-minute inputs, invalid OHLC and unsupported intervals', () => {
  assert.throws(() => aggregateCandles([...minutes(2), ...minutes(1)], 3), /duplicate/i);
  assert.throws(() => aggregateCandles(minutes(2, 1), 3), /minute/i);
  assert.throws(() => aggregateCandles([{ ...minutes(1)[0], high: 0 }], 3), /OHLC/);
  assert.throws(() => aggregateCandles([{ ...minutes(1)[0], close: NaN }], 3), /finite/i);
  assert.throws(() => aggregateCandles(minutes(3), 2.5), /interval/i);
});

test('SMA5 has no values before five available candles and restarts across gaps', () => {
  assert.deepEqual(sma(minutes(6), 5, 1), [
    { time: 240, value: 104 }, { time: 300, value: 105 },
  ]);
  assert.deepEqual(sma([...minutes(3), ...minutes(5, 600)], 5, 1), [
    { time: 840, value: 104 },
  ]);
});

test('as-of summary excludes forming candles including exact entry boundary', () => {
  const bars = aggregateCandles(minutes(9), 3).candles;
  assert.equal(lastClosedCandle(bars, 3, 179), null);
  assert.equal(lastClosedCandle(bars, 3, 180).time, 0);
  assert.equal(lastClosedCandle(bars, 3, 359).time, 0);
  assert.equal(lastClosedCandle(bars, 3, 360).time, 180);
});

test('recorded context becomes available only at the close of the source candle', () => {
  const points = [{ time: 0, value: 3 }, { time: 60, value: 15 }];
  assert.equal(contextAt(points, 59, 1), null);
  assert.equal(contextAt(points, 60, 1), 3);
  assert.equal(contextAt(points, 119, 1), 3);
  assert.equal(contextAt(points, 120, 1), 15);
});

test('actual executions map to containing timeframe candle, preserving side and price', () => {
  const bars = aggregateCandles(minutes(9), 3).candles;
  const trade = {
    id: 't1', opened_at: 120000, closed_at: 360000, type: 'short',
    entry_price: 104, exit_price: 108,
    orders: [
      { id: 'entry', executed_at: 120000, price: 104, side: 'sell', reduce_only: false, status: 'EXECUTED' },
      { id: 'exit', executed_at: 360000, price: 108, side: 'buy', reduce_only: true, status: 'EXECUTED' },
    ],
  };
  const markers = executionMarkers([trade], bars, 3);
  assert.deepEqual(markers.map(m => [m.time, m.position, m.text]), [
    [0, 'aboveBar', '开空 104.00'], [360, 'belowBar', '平空 108.00'],
  ]);
  assert.equal(executionMarkers([trade], bars.filter(c => c.time !== 0), 3).length, 1);
});

test('view range is a time range shared by all intervals', () => {
  assert.deepEqual(centeredRange(10000, 3600), { from: 7300, to: 10900 });
});

test('reads the strategy chart title without changing its case', () => {
  // These titles come from MA5TrendRiderV1.update_chart(), not the uppercase UI.
  assert.deepEqual(contextPointsFor({ extra_charts: {
    'MA5 context': { 'Selected minutes': { data: [{ time: 60, value: 15 }, { time: 0, value: 5 }] } },
  } }), [{ time: 0, value: 5 }, { time: 60, value: 15 }]);
  assert.deepEqual(contextPointsFor({}), []);
});

test('SMA inserts whitespace instead of drawing through missing history', () => {
  assert.deepEqual(sma([...minutes(5), ...minutes(5, 600)], 5, 1), [
    { time: 240, value: 104 }, { time: 600 }, { time: 840, value: 104 },
  ]);
});

test('range synchronization ignores asynchronous programmatic feedback', async () => {
  let writes = 0;
  const panels = [1, 3, 5, 15].map(interval => {
    let listener;
    const scale = {
      subscribeVisibleTimeRangeChange: f => { listener = f; },
      setVisibleRange: range => {
        writes++;
        // Real charts round to their own candle interval and deliver later.
        queueMicrotask(() => listener({ from: Math.floor(range.from / (interval * 60)) * interval * 60, to: range.to }));
      },
    };
    return { chart: { timeScale: () => scale }, emit: range => listener(range) };
  });
  const linked = linkTimeRanges(panels);
  linked.set({ from: 1001, to: 10000 });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(writes, 4);
  linked.activate(panels[1]);
  panels[1].emit({ from: 2001, to: 12000 });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(writes, 7);
});

test('linked charts follow position but keep their own zoom', () => {
  const panels = ['a', 'b', 'c'].map(name => {
    let listener; const writes = [];
    const scale = { subscribeVisibleTimeRangeChange: f => { listener = f; }, setVisibleRange: r => writes.push(r) };
    return { name, writes, chart: { timeScale: () => scale }, emit: r => listener(r) };
  });
  // a and b are one group (a main chart and its indicator pane); c is another timeframe.
  const linked = linkTimeRanges(panels, () => {}, p => (p.name === 'c' ? 'c' : 'ab'));
  linked.set({ from: 0, to: 1000 });
  assert.deepEqual(panels[2].writes.at(-1), { from: 0, to: 1000 });
  // Zoom c in to 200 seconds around 500: a/b keep 1000 seconds, centred on the same moment.
  linked.activate(panels[2]); panels[2].emit({ from: 400, to: 600 });
  assert.deepEqual(panels[0].writes.at(-1), { from: 0, to: 1000 });
  // Zoom a: its pane b gets the exact range, c keeps its 200 seconds.
  linked.activate(panels[0]); panels[0].emit({ from: 1000, to: 1400 });
  assert.deepEqual(panels[1].writes.at(-1), { from: 1000, to: 1400 });
  assert.deepEqual(panels[2].writes.at(-1), { from: 1100, to: 1300 });
  // Navigating with keepSpan keeps each zoom, the moment at 3/4 of each chart.
  linked.set({ from: 2000, to: 3000 }, { keepSpan: true, at: 0.75 });
  assert.deepEqual(panels[0].writes.at(-1), { from: 2450, to: 2850 });
  assert.deepEqual(panels[2].writes.at(-1), { from: 2600, to: 2800 });
  // A plain set (new window choice) resets every zoom.
  linked.set({ from: 0, to: 1000 });
  assert.deepEqual(panels[2].writes.at(-1), { from: 0, to: 1000 });
});

test('the first placement records each chart span even with keepSpan', () => {
  const panels = ['a', 'b'].map(name => {
    let listener; const writes = [];
    const scale = { subscribeVisibleTimeRangeChange: f => { listener = f; }, setVisibleRange: r => writes.push(r) };
    return { name, writes, chart: { timeScale: () => scale }, emit: r => listener(r) };
  });
  const linked = linkTimeRanges(panels);
  linked.set({ from: 0, to: 1000 }, { keepSpan: true, at: 0.95 });
  linked.activate(panels[1]); panels[1].emit({ from: 0, to: 5000 });
  assert.deepEqual(panels[0].writes.at(-1), { from: 2000, to: 3000 });
});

test('dragging one chart scrolls the other timeframes by bars and keeps their candle width', () => {
  const make = (name, interval, count, logical) => {
    let listener; const writes = [], logicalWrites = [];
    const state = { logical };
    const scale = { subscribeVisibleTimeRangeChange: f => { listener = f; }, setVisibleRange: r => writes.push(r),
      getVisibleLogicalRange: () => state.logical, setVisibleLogicalRange: r => logicalWrites.push(r),
      width: () => 500, coordinateToLogical: x => state.logical.from + (state.logical.to - state.logical.from) * x / 500 };
    const candles = Array.from({ length: count }, (_, i) => ({ time: i * interval * 60 }));
    return { name, interval, candles, writes, logicalWrites, state, chart: { timeScale: () => scale }, emit: r => listener(r) };
  };
  const m5 = make('5m', 5, 1000, { from: 250, to: 350 });
  const h1 = make('1h', 60, 100, { from: 60, to: 100 });
  const linked = linkTimeRanges([m5, h1]);
  // No pointer position: the 5m centre (bar 300 = 25h = 1h bar 25) goes to the 1h centre, which keeps 40 bars.
  linked.activate(m5);
  m5.emit({ from: 250 * 300, to: 350 * 300 });
  assert.deepEqual(h1.logicalWrites.at(-1), { from: 5, to: 45 });
  assert.equal(h1.writes.length, 0);
  // Pointer at 3/4 of the 5m chart (bar 325 = 27.083h): the 1h chart puts that moment at 3/4 of its 40 bars.
  linked.activate(m5, 375);
  m5.emit({ from: 250 * 300, to: 350 * 300 });
  const at = 325 * 5 / 60;
  assert.deepEqual(h1.logicalWrites.at(-1), { from: at - 30, to: at + 10 });
  // Past the newest 1h bar (99) the 1h chart stops with its newest bars on screen (100 bars + 4 pad), same width,
  // instead of following into the empty space where none of its bars would show.
  m5.state.logical = { from: 6100, to: 6200 };
  linked.activate(m5);
  m5.emit({ from: 6100 * 300, to: 6200 * 300 });
  assert.deepEqual(h1.logicalWrites.at(-1), { from: 64, to: 104 });
  // A follower the user already scrolled further right itself is not pulled back.
  h1.state.logical = { from: 80, to: 120 };
  m5.emit({ from: 6100 * 300, to: 6200 * 300 });
  assert.deepEqual(h1.logicalWrites.at(-1), { from: 80, to: 120 });
});

test('a chart stops dragging the other timeframes once the owner let go of it', async () => {
  // The library scrolls a chart that shows its newest bar when a bar is appended: that range change is programmatic,
  // yet the chart used to stay "active" forever after one press, so the peers were pulled to the moment under that
  // old pointer (a lower timeframe jumped hours back, 2026-11-23).
  const make = (name, interval, count, logical) => {
    let listener; const writes = [], logicalWrites = [];
    const state = { logical };
    const scale = { subscribeVisibleTimeRangeChange: f => { listener = f; }, setVisibleRange: r => writes.push(r),
      getVisibleLogicalRange: () => state.logical, setVisibleLogicalRange: r => { logicalWrites.push(r); state.logical = r; },
      width: () => 500, coordinateToLogical: x => state.logical.from + (state.logical.to - state.logical.from) * x / 500 };
    const candles = Array.from({ length: count }, (_, i) => ({ time: i * interval * 60 }));
    // What the chart does when a bar arrives while it shows the newest one: the window moves one bar, same width.
    const newBar = () => {
      candles.push({ time: candles.at(-1).time + interval * 60 });
      state.logical = { from: state.logical.from + 1, to: state.logical.to + 1 };
      listener({ from: state.logical.from * interval * 60, to: state.logical.to * interval * 60 });
    };
    return { name, interval, candles, writes, logicalWrites, state, newBar, passed: null,
      emit: r => listener(r), chart: { timeScale: () => scale } };
  };
  const m1 = make('1m', 1, 600, { from: 300, to: 420 });
  const m5 = make('5m', 5, 100, { from: 60, to: 90 });
  const linked = linkTimeRanges([m1, m5]);
  // Pointer at the middle of the 5m chart (bar 76 = 22800s = 1m bar 380): m1 puts that moment at its middle.
  linked.activate(m5, 250);
  m5.newBar();
  assert.deepEqual(m1.logicalWrites.at(-1), { from: 320, to: 440 });
  assert.equal(m1.logicalWrites.length, 1);
  // A wheel gesture drives the peers too, and stops driving them once the wheel has been idle for a moment.
  linked.wheel(m5, 250);
  m5.newBar();
  assert.equal(m1.logicalWrites.length, 2);
  await new Promise(resolve => setTimeout(resolve, 350));
  m5.newBar();
  assert.equal(m1.logicalWrites.length, 2, 'the peers must not follow a wheel that stopped');
  // A press keeps driving until it is released, then a moment later (inertial scrolling lasts a little longer) the
  // chart is a plain chart again: its newly arriving bars do not move anyone.
  linked.activate(m5, 250);
  m5.newBar();
  assert.equal(m1.logicalWrites.length, 3);
  linked.release();
  m5.newBar();
  assert.equal(m1.logicalWrites.length, 4, 'a press still drives up to the release');
  await new Promise(resolve => setTimeout(resolve, 450));
  m5.newBar();
  assert.equal(m1.logicalWrites.length, 4, 'a released chart must not drag the others');
  // The same holds for a chart that was dragged and then rebuilt its window with set(): set() ends the gesture.
  linked.activate(m5, 250);
  linked.set({ from: 0, to: 1000 });
  m5.newBar();
  assert.equal(m1.logicalWrites.length, 4);
});
