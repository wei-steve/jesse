// 「按 C 在十字线价格设条件单」: the shortcut has to ignore held modifiers and typing targets, the crosshair price has to be
// rounded by the same rule the price box accepts (0.1 for BTC), the direction follows the live price like every other
// conditional-order entry, and an open panel must never be replaced by a second one.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  COND_QUICK_LOGGED_OUT, COND_QUICK_NO_HOVER, condQuickPlan, condQuickPrice, condQuickRoute, condQuickShortcut,
  formToPricePreview, parseCondPrice,
} from '../jesse/static/review/market-cond.mjs?v=20261124i';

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
