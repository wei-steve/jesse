// The 条件单 popover on 看行情: the list is no longer parked in the right column (it squeezed the 自选 list out), it only
// shows when the 「条件单」 button opens it, and the button's count says what is pending while it is closed. The state
// machine, the outside-press rule, the button's chrome and the placement maths live in market-cond.mjs as pure
// functions, so this file drives them directly with node.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  COND_POPOVER_MAX_RATIO, COND_POPOVER_MIN_HEIGHT, COND_POPOVER_WIDTH,
  condPopoverAction, condPopoverChrome, condPopoverPlacement, condPopoverState,
} from '../jesse/static/review/market-cond.mjs?v=20261124g';

// Every action the page sends, so a new one cannot quietly fall through the state machine.
const ACTIONS = ['toggle', 'open', 'close', 'outside', 'escape'];

test('the popover is closed until the 条件单 button opens it', () => {
  assert.equal(condPopoverState(false, 'toggle'), true);
  assert.equal(condPopoverState(true, 'toggle'), false);
  // A second press of the button closes it again: toggle is a flip, not an open.
  assert.equal(condPopoverState(condPopoverState(false, 'toggle'), 'toggle'), false);
});

test('关闭, a press outside and Esc close the popover, from either state', () => {
  for (const action of ['close', 'outside', 'escape']) {
    assert.equal(condPopoverState(true, action), false, `${action} closes an open popover`);
    assert.equal(condPopoverState(false, action), false, `${action} leaves a closed popover closed`);
  }
});

test('an action the page does not know changes nothing', () => {
  assert.equal(condPopoverState(true, 'scroll'), true);
  assert.equal(condPopoverState(false, 'scroll'), false);
  assert.equal(condPopoverState(true, undefined), true);
  assert.equal(condPopoverState(true, null), true);
});

test('every known action lands on a boolean state', () => {
  for (const action of ACTIONS) {
    for (const open of [true, false]) assert.equal(typeof condPopoverState(open, action), 'boolean');
  }
});

test('a press on the page closes the open popover, but not from inside the panel or the create dialog', () => {
  const base = { open: true, source: 'pointer' };
  assert.equal(condPopoverAction(base), 'outside');
  assert.equal(condPopoverAction({ ...base, insidePanel: true }), null);
  // The half-screen sheet and the full-screen dialog dismiss themselves; a press inside them must not reach the list.
  assert.equal(condPopoverAction({ ...base, insideDialog: true }), null);
  // The button itself flips the popover on its own click; treating the press as an outside click would close and reopen it.
  assert.equal(condPopoverAction({ ...base, insideToggle: true }), null);
  assert.equal(condPopoverAction({ open: false, source: 'pointer' }), null, 'a closed popover has nothing to close');
  for (const open of [true, false]) {
    const action = condPopoverAction({ open, source: 'pointer' });
    assert.equal(condPopoverState(open, action), false, 'a press outside always leaves it closed');
  }
});

test('Esc closes the popover, and a closed popover has nothing to close', () => {
  assert.equal(condPopoverAction({ open: true, source: 'escape' }), 'escape');
  assert.equal(condPopoverState(true, condPopoverAction({ open: true, source: 'escape' })), false);
  // Esc inside the panel or the dialog is still Esc: those layers do not swallow it.
  assert.equal(condPopoverAction({ open: true, source: 'escape', insidePanel: true }), 'escape');
  assert.equal(condPopoverAction({ open: false, source: 'escape' }), null);
});

test('the count on the 条件单 button is painted whether or not the popover is open', () => {
  const closed = condPopoverChrome({ open: false, loggedIn: true, active: 3 });
  const opened = condPopoverChrome({ open: true, loggedIn: true, active: 3 });
  assert.equal(closed.open, false);
  assert.equal(opened.open, true);
  assert.equal(closed.countText, '3');
  assert.equal(opened.countText, '3');
  assert.equal(closed.countHidden, false);
  // The count does not wait for the panel: it follows the orders the page already has.
  assert.equal(condPopoverChrome({ open: false, loggedIn: true, active: 0 }).countText, '0');
  assert.equal(condPopoverChrome({ open: false, loggedIn: true, active: 0 }).countHidden, true);
  assert.equal(condPopoverChrome({ open: false, loggedIn: true, active: 12 }).countText, '12');
});

test('the chrome never opens the layer for a logged-out page and never shows a broken count', () => {
  const out = condPopoverChrome({ open: true, loggedIn: false, active: 2 });
  assert.equal(out.open, false);
  assert.equal(out.expanded, false);
  assert.equal(out.panelHidden, true);
  assert.equal(out.countText, '2');
  for (const active of [-1, NaN, undefined, null, 'x', 2.6]) {
    const chrome = condPopoverChrome({ open: false, loggedIn: true, active });
    assert.match(chrome.countText, /^\d+$/, `active ${String(active)} becomes a whole number`);
  }
  assert.equal(condPopoverChrome({ open: false, loggedIn: true, active: -1 }).countHidden, true);
  assert.equal(condPopoverChrome({ open: false, loggedIn: true, active: 2.6 }).countText, '2');
});

test('the aria-expanded flag follows the panel, not the login state', () => {
  assert.equal(condPopoverChrome({ open: true, loggedIn: true, active: 1 }).expanded, true);
  assert.equal(condPopoverChrome({ open: false, loggedIn: true, active: 1 }).expanded, false);
  assert.equal(condPopoverChrome({ open: true, loggedIn: false, active: 1 }).expanded, false);
});

// The popover is fixed next to the right column: level with the 条件单 button, its right edge short of the column, and
// never taller than 70% of the viewport or outside it.
const viewport = { width: 1400, height: 900 };

test('the popover sits left of the button and level with it', () => {
  const place = condPopoverPlacement({ anchor: { left: 1300, top: 520 }, viewport });
  assert.equal(place.width, COND_POPOVER_WIDTH);
  assert.equal(place.left + place.width < 1300, true, 'the right column keeps its width');
  assert.equal(place.top, 520, 'the panel starts at the button');
  assert.equal(place.maxHeight <= viewport.height * COND_POPOVER_MAX_RATIO, true);
  assert.equal(place.top + place.maxHeight <= viewport.height, true, 'the panel fits under the viewport bottom');
});

test('a button near the bottom of a short viewport pulls the popover up instead of shrinking it to nothing', () => {
  const place = condPopoverPlacement({ anchor: { left: 1300, top: 860 }, viewport });
  assert.equal(place.top + place.maxHeight <= viewport.height - 8, true);
  assert.equal(place.maxHeight >= COND_POPOVER_MIN_HEIGHT, true);
  assert.equal(place.top < 860, true);
  assert.equal(place.top >= 8, true);
});

test('a viewport with no room on the left keeps the popover on the page', () => {
  const narrow = { width: 760, height: 900 };
  const place = condPopoverPlacement({ anchor: { left: 300, top: 200 }, viewport: narrow });
  assert.equal(place.left, 8);
  assert.equal(place.left + place.width <= narrow.width - 8, true);
  assert.equal(place.top, 200);
});

test('the popover never exceeds the viewport it is placed in', () => {
  for (const size of [viewport, { width: 760, height: 600 }, { width: 360, height: 480 }, { width: 0, height: 0 }]) {
    for (const top of [0, 120, 480, 2000]) {
      const place = condPopoverPlacement({ anchor: { left: 1300, top }, viewport: size });
      assert.equal(place.width <= Math.max(0, size.width - 16), true, `${size.width}x${size.height} width`);
      assert.equal(place.left >= 8 || size.width < 16, true, `${size.width}x${size.height} left`);
      assert.equal(place.top >= 8 || size.height < 16, true, `${size.width}x${size.height} top`);
      assert.equal(place.maxHeight >= 0, true);
      assert.equal(place.maxHeight <= size.height * COND_POPOVER_MAX_RATIO + 1, true, `${size.width}x${size.height} cap`);
    }
  }
});
