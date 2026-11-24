// A line drag switches the chart's scroll / scale off and must switch them back on afterwards. The real library hands
// out its live options object from options() and rewrites it in place in applyOptions(); the fake below does the same
// (the older fakes returned copies, which hid the bug: the chart stayed frozen after a press on the selected line,
// 2026-11-24).
import test from 'node:test';
import assert from 'node:assert/strict';
import { CHART_INTERACTION, createLineDrag } from '../jesse/static/review/market-cond.mjs?v=20261124c';

// The library expands a boolean handleScroll / handleScale into its sub-switches and merges them into the SAME nested
// object (its `ji` + `merge`), which is why references kept from options() flip too.
function setAll(object, value) {
  for (const key of Object.keys(object)) {
    if (object[key] && typeof object[key] === 'object') setAll(object[key], value);
    else object[key] = value;
  }
}
function merge(into, patch) {
  for (const [key, value] of Object.entries(patch)) {
    if (typeof value === 'boolean' && into[key] && typeof into[key] === 'object') setAll(into[key], value);
    else if (value && typeof value === 'object' && into[key] && typeof into[key] === 'object') merge(into[key], value);
    else into[key] = value;
  }
}

function setup() {
  const listeners = new Map();
  const add = (type, fn, opts) => { const list = listeners.get(type) ?? []; list.push({ fn, capture: Boolean(opts?.capture ?? opts === true) }); listeners.set(type, list); };
  const remove = (type, fn) => listeners.set(type, (listeners.get(type) ?? []).filter(item => item.fn !== fn));
  const fire = (target, type, extra = {}) => { for (const item of [...(listeners.get(`${target}:${type}`) ?? [])]) item.fn({ type, pointerId: 1, isPrimary: true, button: 0, pointerType: 'mouse', clientX: 10, clientY: 100, cancelable: true, preventDefault() {}, ...extra }); };
  const win = { addEventListener: (t, f, o) => add(`win:${t}`, f, o), removeEventListener: (t, f) => remove(`win:${t}`, f) };
  const prev = globalThis.window;
  globalThis.window = win;
  const host = {
    style: { touchAction: '' },
    addEventListener: (t, f, o) => add(`host:${t}`, f, o), removeEventListener: (t, f) => remove(`host:${t}`, f),
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 400, height: 300 }),
    releasePointerCapture() {},
  };
  // The library's way: one live object, merged in place.
  const live = structuredClone(CHART_INTERACTION);
  const chart = { options: () => live, applyOptions: patch => merge(live, patch) };
  const series = { coordinateToPrice: y => 200 - y, createPriceLine: () => ({ applyOptions() {} }), removePriceLine() {} };
  const panel = { chart, series, tf: '15m' };
  const drag = createLineDrag({
    panel, host, canArm: () => true, getTarget: () => ({ key: 'sma_5', label: 'MA5', y: 100, value: 100 }),
    getLivePrice: () => 100, onDragMove() {}, onDragEnd() {}, onOpenDialog() {},
  });
  return { drag, live, fire, cleanup: () => { globalThis.window = prev; } };
}

const SCROLL_ON = { pressedMouseMove: true, horzTouchDrag: true };

test('a press and a drag on the selected line give the chart its scrolling and scaling back', () => {
  const t = setup();
  try {
    for (const move of [false, true]) {
      assert.equal(t.drag.tryArm({ pointerId: 1, isPrimary: true, button: 0, pointerType: 'mouse', clientX: 10, clientY: 100 }), true);
      assert.equal(t.live.handleScroll.pressedMouseMove, false, 'off while armed');
      if (move) t.fire('win', 'pointermove', { clientY: 140 });
      t.fire('win', 'pointerup', { clientY: 140 });
      assert.equal(t.drag.active(), false);
      assert.deepEqual({ pressedMouseMove: t.live.handleScroll.pressedMouseMove, horzTouchDrag: t.live.handleScroll.horzTouchDrag }, SCROLL_ON, `scroll restored (move=${move})`);
      assert.equal(t.live.handleScale.mouseWheel, true);
      assert.equal(t.live.handleScale.pinch, true);
    }
  } finally { t.cleanup(); }
});

test('Escape ends the drag and restores the chart too', () => {
  const t = setup();
  try {
    t.drag.tryArm({ pointerId: 1, isPrimary: true, button: 0, pointerType: 'mouse', clientX: 10, clientY: 100 });
    t.fire('win', 'keydown', { key: 'Escape' });
    assert.equal(t.drag.active(), false);
    assert.equal(t.live.handleScroll.pressedMouseMove, true);
    assert.equal(t.live.handleScale.mouseWheel, true);
  } finally { t.cleanup(); }
});

test('a chart that is already switched off is restored to the page defaults, not kept off', () => {
  const t = setup();
  try {
    setAll(t.live.handleScroll, false);
    setAll(t.live.handleScale, false);
    assert.equal(t.drag.tryArm({ pointerId: 1, isPrimary: true, button: 0, pointerType: 'mouse', clientX: 10, clientY: 100 }), true);
    t.fire('win', 'pointerup');
    assert.equal(t.live.handleScroll.pressedMouseMove, true);
    assert.equal(t.live.handleScale.axisPressedMouseMove.price, true);
  } finally { t.cleanup(); }
});
