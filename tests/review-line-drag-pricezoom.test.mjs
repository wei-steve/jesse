import test from 'node:test';
import assert from 'node:assert/strict';
import { enablePriceZoom } from '../jesse/static/review/pricezoom.mjs?v=20261123l';
import {
  COND_HIT_RADIUS_DESKTOP, COND_HIT_RADIUS_TOUCH, SelectedDotPrimitive, createLineDrag,
} from '../jesse/static/review/market-cond.mjs?v=20261123l';

function createFakeTarget() {
  const listeners = new Map();
  return {
    addEventListener(type, fn, opts) {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push({ fn, capture });
    },
    removeEventListener(type, fn, opts) {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
      const list = listeners.get(type);
      if (!list) return;
      listeners.set(type, list.filter(entry => entry.fn !== fn || entry.capture !== capture));
    },
    dispatchEvent(event) {
      const list = [...(listeners.get(event.type) ?? [])];
      for (const entry of list) {
        if (entry.capture) entry.fn(event);
      }
      for (const entry of list) {
        if (!entry.capture) entry.fn(event);
      }
    },
  };
}

function setupChartHarness() {
  const win = createFakeTarget();
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCancelRaf = globalThis.cancelAnimationFrame;

  const rafQueue = [];
  let nextRafId = 1;
  globalThis.window = win;
  globalThis.document = {
    createElement() {
      return {
        type: '', className: '', textContent: '', title: '',
        attrs: {},
        setAttribute(k, v) { this.attrs[k] = v; },
        addEventListener() {},
      };
    },
  };
  globalThis.requestAnimationFrame = fn => {
    const id = nextRafId++;
    rafQueue.push({ id, fn });
    return id;
  };
  globalThis.cancelAnimationFrame = id => {
    const idx = rafQueue.findIndex(item => item.id === id);
    if (idx >= 0) rafQueue.splice(idx, 1);
  };
  const flushRaf = () => {
    while (rafQueue.length) {
      const item = rafQueue.shift();
      item.fn();
    }
  };

  const hostTarget = createFakeTarget();
  const host = {
    ...hostTarget,
    clientHeight: 300,
    style: { touchAction: '' },
    append() {},
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 400, bottom: 300, width: 400, height: 300 }),
    releasePointerCapture() {},
  };

  const scaleOptions = { autoScale: true, scaleMargins: { top: 0.1, bottom: 0.1 } };
  let chartOptions = { handleScroll: { vertTouchDrag: false }, handleScale: true };
  let provider = null;
  const plotHeight = 272; // 300 - 28 timeScale height

  const visibleRange = () => {
    const base = { priceRange: { minValue: 90, maxValue: 110 }, margins: { above: 0, below: 0 } };
    return (provider ? provider(() => base) : base).priceRange;
  };

  const chart = {
    priceScale: () => ({
      options: () => ({ ...scaleOptions }),
      applyOptions(opts) { Object.assign(scaleOptions, opts); },
      width: () => 50,
    }),
    timeScale: () => ({ height: () => 28, timeToCoordinate: () => 300 }),
    options: () => structuredClone(chartOptions),
    applyOptions(opts) {
      chartOptions = {
        ...chartOptions,
        ...opts,
        handleScroll: typeof opts.handleScroll === 'object' && typeof chartOptions.handleScroll === 'object'
          ? { ...chartOptions.handleScroll, ...opts.handleScroll }
          : opts.handleScroll ?? chartOptions.handleScroll,
      };
    },
  };

  const priceLines = [];
  const series = {
    applyOptions(opts) { if (opts.autoscaleInfoProvider) provider = opts.autoscaleInfoProvider; },
    priceToCoordinate(price) {
      const { minValue, maxValue } = visibleRange();
      return ((maxValue - price) / (maxValue - minValue)) * plotHeight;
    },
    coordinateToPrice(y) {
      const { minValue, maxValue } = visibleRange();
      return maxValue - (y / plotHeight) * (maxValue - minValue);
    },
    createPriceLine(opts) {
      const line = { ...opts, applyOptions(next) { Object.assign(line, next); } };
      priceLines.push(line);
      return line;
    },
    removePriceLine(line) {
      const idx = priceLines.indexOf(line);
      if (idx >= 0) priceLines.splice(idx, 1);
    },
  };

  const cleanup = () => {
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCancelRaf;
  };

  return { win, host, chart, series, visibleRange, flushRaf, priceLines, cleanup };
}

function makeEvent(type, props = {}) {
  return {
    type,
    pointerId: 1,
    pointerType: 'mouse',
    button: 0,
    isPrimary: true,
    clientX: 300,
    clientY: 136,
    deltaY: 0,
    cancelable: true,
    target: null,
    preventDefault() {},
    stopPropagation() {},
    ...props,
  };
}

test('mouse: dragging selected line after price zoom keeps visible price range fixed and computes dragOffset, then resumes pricezoom', () => {
  const h = setupChartHarness();
  try {
    const opened = [];
    let dragEnded = 0;
    const panel = { chart: h.chart, series: h.series, tf: '15m' };
    const target = { key: 'EMA:20', label: 'EMA20', value: 100, time: 1000, y: h.series.priceToCoordinate(100) };

    const drag = createLineDrag({
      panel,
      host: h.host,
      canArm: () => true,
      getTarget: () => ({ ...target, y: h.series.priceToCoordinate(100) }),
      getLivePrice: () => 99,
      onDragEnd: () => { dragEnded += 1; },
      onOpenDialog: payload => opened.push(payload),
    });

    // Register line drag pointerdown before enablePriceZoom (matches market.mjs order)
    h.host.addEventListener('pointerdown', event => { drag.tryArm(event); }, { capture: true, passive: true });
    panel.priceZoom = enablePriceZoom(h.chart, h.series, h.host);

    // Stretch price scale via wheel over right scale
    h.host.dispatchEvent(makeEvent('wheel', { clientX: 380, deltaY: -120 }));
    const rangeBeforeDrag = h.visibleRange();
    assert.ok(rangeBeforeDrag.maxValue - rangeBeforeDrag.minValue < 20, 'price scale should be stretched');

    // Arm and drag near the selected line/dot (y=136)
    h.host.dispatchEvent(makeEvent('pointerdown', { pointerType: 'mouse', clientX: 300, clientY: 136 }));
    assert.equal(drag.active(), true);
    h.win.dispatchEvent(makeEvent('pointermove', { pointerType: 'mouse', clientX: 300, clientY: 96 }));
    h.flushRaf();

    assert.deepEqual(h.visibleRange(), rangeBeforeDrag, 'chart visible price range must not move while dragging line');
    assert.equal(h.priceLines.length, 1, 'orange preview line should be created');

    h.win.dispatchEvent(makeEvent('pointerup', { pointerType: 'mouse', clientX: 300, clientY: 96 }));
    assert.equal(drag.active(), false);
    assert.equal(dragEnded, 1);
    assert.equal(opened.length, 1);
    assert.equal(opened[0].offsetMode, 'above');
    assert.ok(Number(opened[0].offsetValue) > 0);

    // Unarmed press after finish should pan pricezoom normally
    h.host.dispatchEvent(makeEvent('pointerdown', { pointerType: 'mouse', clientX: 200, clientY: 20 }));
    assert.equal(drag.active(), false);
    h.win.dispatchEvent(makeEvent('pointermove', { pointerType: 'mouse', clientX: 200, clientY: 70 }));
    h.flushRaf();
    assert.notDeepEqual(h.visibleRange(), rangeBeforeDrag, 'pricezoom should resume and pan on unarmed drag');
    h.win.dispatchEvent(makeEvent('pointerup', { pointerType: 'mouse', clientX: 200, clientY: 70 }));
  } finally {
    h.cleanup();
  }
});

test('touch: dragging selected line within touch radius after price zoom keeps visible price range and vertTouchDrag paused, then resumes', () => {
  const h = setupChartHarness();
  try {
    const opened = [];
    const panel = { chart: h.chart, series: h.series, tf: '15m' };
    const target = { key: 'EMA:20', label: 'EMA20', value: 100, time: 1000 };

    const drag = createLineDrag({
      panel,
      host: h.host,
      canArm: () => true,
      getTarget: () => ({ ...target, y: h.series.priceToCoordinate(100) }),
      getLivePrice: () => 101,
      onDragEnd: () => {},
      onOpenDialog: payload => opened.push(payload),
    });

    h.host.addEventListener('pointerdown', event => { drag.tryArm(event); }, { capture: true, passive: true });
    panel.priceZoom = enablePriceZoom(h.chart, h.series, h.host);

    // Stretch price scale via touch on right scale
    h.host.dispatchEvent(makeEvent('touchstart', { touches: [{ clientX: 380, clientY: 150 }] }));
    h.host.dispatchEvent(makeEvent('touchmove', { touches: [{ clientX: 380, clientY: 110 }] }));
    h.host.dispatchEvent(makeEvent('touchend', { touches: [] }));

    assert.equal(h.chart.options().handleScroll.vertTouchDrag, true);
    const rangeBeforeDrag = h.visibleRange();

    // Press within touch hit radius (14px) but outside desktop radius (8px): 136 + 11 = 147
    assert.ok(11 > COND_HIT_RADIUS_DESKTOP && 11 <= COND_HIT_RADIUS_TOUCH);
    h.host.dispatchEvent(makeEvent('pointerdown', { pointerType: 'touch', clientX: 300, clientY: 147 }));
    assert.equal(drag.active(), true);
    assert.equal(h.chart.options().handleScroll, false);

    h.win.dispatchEvent(makeEvent('pointermove', { pointerType: 'touch', clientX: 300, clientY: 190 }));
    h.flushRaf();

    assert.deepEqual(h.visibleRange(), rangeBeforeDrag, 'chart visible price range must stay fixed during touch line drag');
    assert.equal(h.chart.options().handleScroll, false, 'vertTouchDrag must remain disabled while line drag is active');

    h.win.dispatchEvent(makeEvent('pointerup', { pointerType: 'touch', clientX: 300, clientY: 190 }));
    assert.equal(drag.active(), false);
    assert.equal(opened.length, 1);
    assert.equal(opened[0].offsetMode, 'below');
    assert.ok(Number(opened[0].offsetValue) > 0);
    assert.equal(h.chart.options().handleScroll.vertTouchDrag, true, 'vertTouchDrag must be restored after finish');

    // Unarmed touch press after finish pans pricezoom
    h.host.dispatchEvent(makeEvent('pointerdown', { pointerType: 'touch', clientX: 200, clientY: 20 }));
    assert.equal(drag.active(), false);
    h.win.dispatchEvent(makeEvent('pointermove', { pointerType: 'touch', clientX: 200, clientY: 70 }));
    h.flushRaf();
    assert.notDeepEqual(h.visibleRange(), rangeBeforeDrag, 'pricezoom should pan on unarmed touch drag after finish');
    h.win.dispatchEvent(makeEvent('pointerup', { pointerType: 'touch', clientX: 200, clientY: 70 }));
  } finally {
    h.cleanup();
  }
});

test('SelectedDotPrimitive draws at the latest point only while selected and clears cleanly', () => {
  const dot = new SelectedDotPrimitive();
  let redraws = 0;
  const chart = { timeScale: () => ({ timeToCoordinate: t => (t === 1000 ? 300 : null) }) };
  const series = { priceToCoordinate: p => (p === 100 ? 136 : null) };
  dot.attached({ chart, series, requestUpdate: () => { redraws += 1; } });

  const calls = [];
  const target = {
    useBitmapCoordinateSpace(fn) {
      fn({
        horizontalPixelRatio: 2,
        verticalPixelRatio: 2,
        context: {
          save() {}, restore() {}, beginPath() {}, fill() { calls.push('fill'); }, stroke() { calls.push('stroke'); },
          arc(x, y, r) { calls.push({ x, y, r }); },
        },
      });
    },
  };

  dot.draw(target);
  assert.equal(calls.length, 0, 'nothing drawn when no point is set');

  dot.setPoint({ time: 1000, price: 100 });
  assert.equal(redraws, 1);
  dot.draw(target);
  assert.equal(calls[0].x, 600);
  assert.equal(calls[0].y, 272);
  assert.ok(calls[0].r > 0);

  dot.setPoint(null);
  assert.equal(redraws, 2);
  calls.length = 0;
  dot.draw(target);
  assert.equal(calls.length, 0, 'nothing drawn after deselection');

  dot.setPoint({ time: 1000, price: 100 });
  dot.detached();
  calls.length = 0;
  dot.draw(target);
  assert.equal(calls.length, 0, 'nothing drawn after detach');
});
