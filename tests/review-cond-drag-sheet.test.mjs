import test from 'node:test';
import assert from 'node:assert/strict';
import {
  COND_DOT_COLOR, createCondSheetState, createLineDrag, dragToFormPatch, formToDragPreview, sheetScrollDelta,
} from '../jesse/static/review/market-cond.mjs?v=20261124e';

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
      for (const entry of [...(listeners.get(event.type) ?? [])]) {
        if (entry.capture) entry.fn(event);
      }
      for (const entry of [...(listeners.get(event.type) ?? [])]) {
        if (!entry.capture) entry.fn(event);
      }
    },
  };
}

function setupDragHarness({ lineValue = 100, livePrice = 98 } = {}) {
  const win = createFakeTarget();
  const prevWindow = globalThis.window;
  globalThis.window = win;

  const host = {
    ...createFakeTarget(),
    style: { touchAction: '' },
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 400, bottom: 300, width: 400, height: 300 }),
    releasePointerCapture() {},
  };

  let chartOptions = { handleScroll: { vertTouchDrag: false }, handleScale: true };
  const priceLines = [];
  const priceToY = price => ((110 - price) / 20) * 300;
  const yToPrice = y => 110 - (y / 300) * 20;

  const panel = {
    tf: '5m',
    dragPreviewLine: null,
    chart: {
      options: () => structuredClone(chartOptions),
      applyOptions(opts) { chartOptions = { ...chartOptions, ...opts }; },
    },
    series: {
      priceToCoordinate: priceToY,
      coordinateToPrice: yToPrice,
      createPriceLine(opts) {
        const pl = { opts: { ...opts }, applyOptions(next) { Object.assign(this.opts, next); } };
        priceLines.push(pl);
        return pl;
      },
      removePriceLine(pl) {
        const idx = priceLines.indexOf(pl);
        if (idx >= 0) priceLines.splice(idx, 1);
      },
    },
    priceZoom: { suspendCalls: 0, resumeCalls: 0, suspend() { this.suspendCalls++; }, resume() { this.resumeCalls++; } },
  };

  return {
    win,
    host,
    panel,
    priceLines,
    priceToY,
    target: { key: 'MA:20', label: 'MA20', y: priceToY(lineValue), value: lineValue },
    getLivePrice: () => livePrice,
    cleanup() { globalThis.window = prevWindow; },
  };
}

test('dragToFormPatch converts drag price to indicator form offset and direction', () => {
  const up = dragToFormPatch({ lineKey: 'MA:20', timeframe: '5m', lineValue: 61700, dragPrice: 61813.84, livePrice: 61249.8 });
  assert.deepEqual(up, {
    kind: 'indicator',
    line: 'MA:20',
    timeframe: '5m',
    offsetMode: 'above',
    offsetUnit: 'abs',
    offsetValue: '113.8',
    direction: 'up',
    target: 61813.8,
  });

  const down = dragToFormPatch({ lineKey: 'MA:20', timeframe: '5m', lineValue: 61700, dragPrice: 61150, livePrice: 61249.8 });
  assert.equal(down.offsetMode, 'below');
  assert.equal(down.offsetValue, '550.0');
  assert.equal(down.direction, 'down');

  const touch = dragToFormPatch({ lineKey: 'MA:20', timeframe: '5m', lineValue: 61700, dragPrice: 61700.02, livePrice: 61249.8 });
  assert.equal(touch.offsetMode, 'touch');
  assert.equal(touch.offsetValue, '');
  assert.equal(touch.direction, 'up');
});

test('formToDragPreview maps form offset fields back to chart dashed preview line', () => {
  const abs = formToDragPreview({
    form: { kind: 'indicator', offsetMode: 'above', offsetUnit: 'abs', offsetValue: '98.2' },
    lineValue: 61715.6,
    lineLabel: 'MA20',
  });
  assert.ok(Math.abs(abs.price - 61813.8) < 1e-9);
  assert.equal(abs.title, 'MA20 +98.2');
  assert.equal(abs.color, COND_DOT_COLOR);

  const pct = formToDragPreview({
    form: { kind: 'indicator', offsetMode: 'below', offsetUnit: 'pct', offsetValue: '2' },
    lineValue: 60000,
    lineLabel: 'EMA21',
  });
  assert.equal(pct.price, 58800);
  assert.equal(pct.title, 'EMA21 -2%');

  const touch = formToDragPreview({
    form: { kind: 'indicator', offsetMode: 'touch', offsetUnit: 'abs', offsetValue: '' },
    lineValue: 61715.6,
    lineLabel: 'MA20',
  });
  assert.equal(touch.price, 61715.6);
  assert.equal(touch.title, 'MA20 触碰');

  assert.equal(formToDragPreview({ form: { kind: 'indicator', offsetMode: 'above', offsetUnit: 'abs', offsetValue: '' }, lineValue: 61715.6, lineLabel: 'MA20' }), null);
  assert.equal(formToDragPreview({ form: { kind: 'price', offsetMode: 'above', offsetUnit: 'abs', offsetValue: '10' }, lineValue: 61715.6, lineLabel: 'MA20' }), null);
});

test('sheetScrollDelta scrolls only when the sheet overlaps and hides the chart', () => {
  // Already visible above the sheet -> no scroll
  assert.equal(sheetScrollDelta({
    hostRect: { left: 0, right: 390, top: 60, bottom: 320 },
    sheetRect: { left: 0, right: 390, top: 420, bottom: 840, width: 390, height: 420 },
  }), 0);

  // Desktop bottom-right sheet does not horizontally overlap left chart -> no scroll
  assert.equal(sheetScrollDelta({
    hostRect: { left: 16, right: 800, top: 200, bottom: 520 },
    sheetRect: { left: 900, right: 1280, top: 300, bottom: 760, width: 380, height: 460 },
  }), 0);

  // Mobile sheet covers bottom of chart -> scroll down to uncover it
  assert.equal(sheetScrollDelta({
    hostRect: { left: 0, right: 390, top: 260, bottom: 560 },
    sheetRect: { left: 0, right: 390, top: 420, bottom: 840, width: 390, height: 420 },
  }), 152);
});

test('createCondSheetState keeps line selected after closing sheet, clears on submit or modal close', () => {
  const sm = createCondSheetState();
  assert.equal(sm.canArmDrag(), false);

  sm.selectLine();
  assert.equal(sm.canArmDrag(), true);

  sm.openSheet();
  assert.equal(sm.isSheetOpen(), true);
  assert.equal(sm.canArmDrag(), true);

  // Closing sheet via × / Esc / outside click keeps the line bold & draggable
  sm.close();
  assert.equal(sm.isSheetOpen(), false);
  assert.equal(sm.canArmDrag(), true);

  // Re-opening sheet via another drag, then submitting clears selection
  sm.openSheet();
  sm.close({ clearSelection: true });
  assert.equal(sm.isSheetOpen(), false);
  assert.equal(sm.canArmDrag(), false);

  // Modal dialog close still clears selection
  sm.selectLine();
  sm.openModal();
  assert.equal(sm.isModalOpen(), true);
  sm.close();
  assert.equal(sm.canArmDrag(), false);
});

test('mouse drag streams live offset to sheet, keeps preview line on release, and allows immediate re-drag', () => {
  const h = setupDragHarness({ lineValue: 100, livePrice: 98 });
  const sm = createCondSheetState();
  sm.selectLine();
  const movePayloads = [];
  const openPayloads = [];

  try {
    const drag = createLineDrag({
      panel: h.panel,
      host: h.host,
      canArm: () => sm.canArmDrag(),
      getTarget: () => h.target,
      getLivePrice: h.getLivePrice,
      keepPreviewLine: (openDialog, s) => Boolean(s.dragging && (openDialog || sm.isSheetOpen())),
      onDragMove: payload => movePayloads.push(payload),
      onOpenDialog: payload => { sm.openSheet(); openPayloads.push(payload); },
    });

    // First mouse drag: 100 -> 105 (y = 150 -> y = 75)
    assert.equal(drag.tryArm({ pointerId: 1, pointerType: 'mouse', button: 0, clientY: h.priceToY(100), isPrimary: true }), true);
    h.win.dispatchEvent({ type: 'pointermove', pointerId: 1, clientY: h.priceToY(105), cancelable: true, preventDefault() {} });
    assert.equal(movePayloads.length, 1);
    assert.equal(movePayloads[0].offsetMode, 'above');
    assert.equal(movePayloads[0].offsetValue, '5.0');
    assert.equal(h.priceLines.length, 1);
    assert.equal(h.priceLines[0].opts.title, 'MA20 +5.0');

    h.win.dispatchEvent({ type: 'pointerup', pointerId: 1 });
    assert.equal(openPayloads.length, 1);
    assert.equal(sm.isSheetOpen(), true);
    assert.equal(h.priceLines.length, 1, 'orange dashed preview line remains visible after release');

    // Close the sheet, then immediately re-drag with mouse without re-clicking the line
    sm.close();
    assert.equal(sm.canArmDrag(), true);
    assert.equal(drag.tryArm({ pointerId: 2, pointerType: 'mouse', button: 0, clientY: h.priceToY(100), isPrimary: true }), true);
    h.win.dispatchEvent({ type: 'pointermove', pointerId: 2, clientY: h.priceToY(96), cancelable: true, preventDefault() {} });
    h.win.dispatchEvent({ type: 'pointerup', pointerId: 2 });
    assert.equal(openPayloads.length, 2);
    assert.equal(openPayloads[1].offsetMode, 'below');
    assert.equal(openPayloads[1].offsetValue, '4.0');
    assert.equal(h.priceLines.length, 1, 'reuses the same preview line without duplicating');
    assert.equal(h.priceLines[0].opts.title, 'MA20 -4.0');
  } finally {
    h.cleanup();
  }
});

test('touch drag updates sheet live and keeps preview line on release', () => {
  const h = setupDragHarness({ lineValue: 100, livePrice: 102 });
  const sm = createCondSheetState();
  sm.selectLine();
  sm.openSheet();
  const movePayloads = [];
  const openPayloads = [];

  try {
    const drag = createLineDrag({
      panel: h.panel,
      host: h.host,
      canArm: () => sm.canArmDrag(),
      getTarget: () => h.target,
      getLivePrice: h.getLivePrice,
      keepPreviewLine: (openDialog, s) => Boolean(s.dragging && (openDialog || sm.isSheetOpen())),
      onDragMove: payload => movePayloads.push(payload),
      onOpenDialog: payload => { sm.openSheet(); openPayloads.push(payload); },
    });

    assert.equal(drag.tryArm({ pointerId: 11, pointerType: 'touch', clientY: h.priceToY(100), isPrimary: true }), true);
    h.win.dispatchEvent({ type: 'pointermove', pointerId: 11, clientY: h.priceToY(103.5), cancelable: true, preventDefault() {} });
    assert.equal(movePayloads.length, 1);
    assert.equal(movePayloads[0].offsetMode, 'above');
    assert.equal(movePayloads[0].offsetValue, '3.5');
    assert.equal(movePayloads[0].direction, 'up');

    h.win.dispatchEvent({ type: 'pointerup', pointerId: 11 });
    assert.equal(openPayloads.length, 1);
    assert.equal(h.priceLines.length, 1);
    assert.equal(h.priceLines[0].opts.price, 103.5);
  } finally {
    h.cleanup();
  }
});
