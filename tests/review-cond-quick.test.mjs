// 「按 C 在十字线价格设条件单」: the shortcut has to ignore held modifiers and typing targets, the crosshair price has to be
// rounded by the same rule the price box accepts (0.1 for BTC), the direction follows the live price like every other
// conditional-order entry, the panel opens beside the pointer without leaving the window, and an open panel must never be
// replaced by a second one.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  COND_QUICK_GAP, COND_QUICK_LOGGED_OUT, COND_QUICK_NO_HOVER, COND_QUICK_PAD, condQuickPlacement, condQuickPlan,
  condQuickPrice, condQuickRoute, condQuickShortcut, formToPricePreview, parseCondPrice,
} from '../jesse/static/review/market-cond.mjs?v=20261124j';

const key = (over = {}) => ({ code: 'KeyC', key: 'c', target: { tagName: 'BODY' }, ...over });

// --- Whether the key is ours at all -------------------------------------------------------------------------------

test('a lone C press on the chart is the shortcut', () => {
  assert.equal(condQuickShortcut(key()), true);
  assert.equal(condQuickShortcut(key({ target: { tagName: 'BUTTON' } })), true);
});

test('holding Shift / Ctrl / Alt / Cmd makes it a different shortcut', () => {
  for (const modifier of ['shiftKey', 'ctrlKey', 'altKey', 'metaKey']) {
    assert.equal(condQuickShortcut(key({ [modifier]: true })), false, modifier);
  }
});

test('a held-down key, an IME composition and another key do not count', () => {
  assert.equal(condQuickShortcut(key({ repeat: true })), false);
  assert.equal(condQuickShortcut(key({ isComposing: true })), false);
  assert.equal(condQuickShortcut(key({ code: 'KeyW', key: 'w' })), false);
  assert.equal(condQuickShortcut(null), false);
  assert.equal(condQuickShortcut(undefined), false);
});

test('typing into a field is never the shortcut', () => {
  for (const tagName of ['INPUT', 'TEXTAREA', 'SELECT']) {
    assert.equal(condQuickShortcut(key({ target: { tagName } })), false, tagName);
  }
  assert.equal(condQuickShortcut(key({ target: { tagName: 'DIV', isContentEditable: true } })), false);
  // Lowercase tags come from some synthetic events.
  assert.equal(condQuickShortcut(key({ target: { tagName: 'input' } })), false);
});

// --- The trigger price taken from the crosshair line ---------------------------------------------------------------

test('the crosshair price is rounded to the price box step (BTC: 0.1)', () => {
  assert.equal(condQuickPrice(91234.5678), '91234.6');
  assert.equal(condQuickPrice(91234.54), '91234.5');
  // Floating point: 91234.95 / 0.1 is a hair under 912349.5, so the library's own Math.round keeps the lower step.
  assert.equal(condQuickPrice(91234.95), '91234.9');
  assert.equal(condQuickPrice(1), '1');
  assert.equal(condQuickPrice('93333.33'), '93333.3');
});

test('the rounded price is always something the price box accepts', () => {
  for (const price of [0.4, 0.04, 7.77, 12345.678, 99999.999]) {
    const text = condQuickPrice(price);
    assert.equal(parseCondPrice(text), text, `${price} → ${text}`);
  }
});

test('a price below half a step keeps its own 2 decimals instead of rounding to zero', () => {
  assert.equal(condQuickPrice(0.04), '0.04');
  assert.equal(condQuickPrice(0.049), '0.05');
});

test('a step can be given (a coin quoted in whole units)', () => {
  assert.equal(condQuickPrice(91234.5678, { step: 10 }), '91230');
  assert.equal(condQuickPrice(91234.5678, { step: 0.01 }), '91234.57');
});

test('no real price means no trigger price', () => {
  for (const price of [null, undefined, '', NaN, 0, -1, Infinity]) {
    assert.equal(condQuickPrice(price), null, String(price));
  }
});

// --- Whether the page opens, updates or ignores the press ----------------------------------------------------------

test('the plan carries the rounded price and the direction the live price implies', () => {
  const support = { ok: true, message: '' };
  const above = condQuickPlan({ price: 92000.4, livePrice: 91234.56, loggedIn: true, support });
  assert.deepEqual(above, { ok: true, reason: '', price: '92000.4', direction: 'up' });
  const below = condQuickPlan({ price: 90000.2, livePrice: 91234.56, loggedIn: true, support });
  assert.equal(below.direction, 'down');
});

test('a trigger equal to the live price keeps the direction open instead of inventing one', () => {
  const plan = condQuickPlan({ price: 91234.5, livePrice: 91234.5, loggedIn: true, support: { ok: true, message: '' } });
  assert.equal(plan.ok, true);
  assert.equal(plan.direction, null);
});

test('a press with no crosshair price, logged out, or on an unsupported instrument opens nothing and says why', () => {
  const support = { ok: true, message: '' };
  assert.deepEqual(condQuickPlan({ price: null, livePrice: 1, loggedIn: true, support }),
    { ok: false, reason: COND_QUICK_NO_HOVER, price: null, direction: null });
  const loggedOut = condQuickPlan({ price: 92000.4, livePrice: 91234.5, loggedIn: false, support });
  assert.equal(loggedOut.ok, false);
  assert.equal(loggedOut.reason, COND_QUICK_LOGGED_OUT);
  const unsupported = condQuickPlan({ price: 92000.4, livePrice: 91234.5, loggedIn: true,
    support: { ok: false, message: '指标线只能用 Deepcoin BTC 永续的 K 线' } });
  assert.equal(unsupported.ok, false);
  assert.equal(unsupported.reason, '指标线只能用 Deepcoin BTC 永续的 K 线');
});

test('an open panel is never replaced: only a fixed-price sheet takes the new price', () => {
  assert.equal(condQuickRoute(), 'open');
  assert.equal(condQuickRoute({ sheetOpen: true, kind: 'price' }), 'update');
  assert.equal(condQuickRoute({ sheetOpen: true, kind: 'indicator' }), 'ignore');
  assert.equal(condQuickRoute({ dialogOpen: true }), 'ignore');
  assert.equal(condQuickRoute({ panelOpen: true }), 'ignore');
});

// --- The orange dashed preview line --------------------------------------------------------------------------------

test('a fixed-price form draws its dashed preview line at the typed price', () => {
  const spec = formToPricePreview({ form: { kind: 'price', price: '92000.4' } });
  assert.equal(spec.price, 92000.4);
  assert.equal(spec.color, '#f08c00');
  assert.match(spec.title, /触发价/);
});

test('an indicator form or an unparseable price has no preview line', () => {
  assert.equal(formToPricePreview({ form: { kind: 'indicator', price: '92000.4' } }), null);
  assert.equal(formToPricePreview({ form: { kind: 'price', price: '' } }), null);
  assert.equal(formToPricePreview({ form: { kind: 'price', price: '0' } }), null);
  assert.equal(formToPricePreview({}), null);
});

// --- Where the sheet opens: beside the pointer, not in the window's corner ------------------------------------------
// The shortcut is the one entry that may sit under the cursor (unlike the line-drag sheet, which must not cover a chart
// the owner still has to drag on): its panel opens just below-right of the mouse and flips to the other side of it when
// the window edge is too close. The gap and the viewport margin are part of the contract, hence the literal numbers.

const viewport = { w: 1440, h: 900 };
const sheet = { w: 380, h: 300 }; // the sheet's own width; its height with every field hidden hint

test('the two offsets around the pointer are 12 px of air and an 8 px window margin', () => {
  assert.equal(COND_QUICK_GAP, 12);
  assert.equal(COND_QUICK_PAD, 8);
});

test('under the pointer and to its right when the window has room there', () => {
  assert.deepEqual(condQuickPlacement({ pointer: { x: 100, y: 100 }, size: sheet, viewport }),
    { left: 112, top: 112, maxHeight: 780 });
});

test('a pointer close to the right edge flips the panel to its left', () => {
  const placement = condQuickPlacement({ pointer: { x: 1300, y: 100 }, size: sheet, viewport });
  assert.equal(placement.left, 908); // 1300 - 12 - 380
  assert.equal(placement.top, 112);  // still room below
  assert.ok(placement.left + sheet.w <= 1300, 'the panel must not run over the pointer');
});

test('a pointer close to the bottom edge flips the panel above it', () => {
  assert.deepEqual(condQuickPlacement({ pointer: { x: 100, y: 800 }, size: sheet, viewport }),
    { left: 112, top: 488, maxHeight: 404 });
});

test('in the bottom-right corner both flips happen at once', () => {
  assert.deepEqual(condQuickPlacement({ pointer: { x: 1400, y: 880 }, size: sheet, viewport }),
    { left: 1008, top: 568, maxHeight: 324 });
});

test('a pointer in the top-left corner keeps the 8 px margin', () => {
  assert.deepEqual(condQuickPlacement({ pointer: { x: 0, y: 0 }, size: sheet, viewport }),
    { left: 12, top: 12, maxHeight: 880 });
});

test('a window smaller than the panel pins it to the corner and caps its height', () => {
  assert.deepEqual(condQuickPlacement({ pointer: { x: 150, y: 100 }, size: sheet, viewport: { w: 300, h: 200 } }),
    { left: 8, top: 8, maxHeight: 184 });
});

test('a panel taller than the window gets a max-height so it scrolls instead of leaving the screen', () => {
  const placement = condQuickPlacement({ pointer: { x: 100, y: 100 }, size: { w: 380, h: 600 }, viewport: { w: 1440, h: 500 } });
  assert.equal(placement.top, 8);
  assert.equal(placement.maxHeight, 484); // 500 - 8 - 8
  assert.ok(placement.maxHeight < 600);
});

test('a panel that fits is never given a smaller max-height than it needs', () => {
  for (const pointer of [{ x: 10, y: 10 }, { x: 700, y: 400 }, { x: 1200, y: 850 }]) {
    const { maxHeight } = condQuickPlacement({ pointer, size: sheet, viewport });
    assert.ok(maxHeight >= sheet.h, `${pointer.x},${pointer.y}: ${maxHeight}`);
  }
});

test('every placement stays inside the window (or as close as a too-small window allows)', () => {
  for (const x of [0, 3, 40, 500, 1000, 1439]) {
    for (const y of [0, 3, 40, 300, 700, 899]) {
      const { left, top, maxHeight } = condQuickPlacement({ pointer: { x, y }, size: sheet, viewport });
      assert.ok(left >= COND_QUICK_PAD && left + sheet.w <= viewport.w - COND_QUICK_PAD, `${x},${y}: left ${left}`);
      assert.ok(top >= COND_QUICK_PAD && top + Math.min(sheet.h, maxHeight) <= viewport.h - COND_QUICK_PAD, `${x},${y}: top ${top}`);
    }
  }
});

test('the answer is whole pixels, and a missing argument is not a crash', () => {
  const fractional = condQuickPlacement({ pointer: { x: 100.6, y: 100.4 }, size: { w: 380.4, h: 300.6 }, viewport });
  for (const value of Object.values(fractional)) assert.ok(Number.isInteger(value), String(value));
  const empty = condQuickPlacement();
  for (const value of Object.values(empty)) assert.ok(Number.isFinite(value), String(value));
});
