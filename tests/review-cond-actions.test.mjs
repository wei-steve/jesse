import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { condDialogIntent, runCondIntent, validateCondForm } from '../jesse/static/review/market-cond.mjs?v=20261124c';

const click = (action, state = {}) => condDialogIntent({ type: 'action', action }, state);
const enter = (state = {}) => condDialogIntent({ type: 'enter' }, state);
const confirm = (state = {}) => condDialogIntent({ type: 'confirm' }, state);
const cancel = (state = {}) => condDialogIntent({ type: 'cancel' }, state);

/**
 * A DOM-free copy of the dialog wiring in market.mjs (applyCondIntent / submitCondOrder): the fake keeps the form and
 * records what the page would do, so the tests below cover the whole "button → action → create or not" path.
 * `mode` is the real dialog's 'sheet' (half-screen panel) or 'modal' (full-screen dialog) state.
 */
function createHarness({ mode = 'sheet', form = {}, createResult = { ok: true, order: { summary: '价格上穿 93500.5 → 市价做多 0.05 BTC' } } } = {}) {
  const state = {
    mode,
    selected: true, // a chart line stays bold after the sheet closes; closing the modal drops it
    form: { direction: 'up', kind: 'price', price: '93500.5', action: 'long', qtyMode: 'fixed', qty: '0.05', hours: 24, note: '', position: null, ...form },
    error: '',
    closed: false,
    creates: [],
  };
  const run = async intent => {
    // closeCondDialog(): the cancel button and Esc keep the selected line in sheet mode only.
    if (intent.close) {
      state.closed = true;
      if (state.mode === 'modal') state.selected = false;
      return { created: false, closed: true, error: '' };
    }
    if (intent.action && intent.action !== state.form.action) state.form.action = intent.action;
    return runCondIntent(intent, {
      read: action => ({ ...state.form, action }),
      validate: value => validateCondForm(value, { maxQty: '0.3' }),
      create: async value => { state.creates.push({ ...value }); return createResult; },
      showError: text => { state.error = text; },
      close: () => { state.closed = true; state.selected = false; },
    });
  };
  return {
    state,
    clickAction: action => run(click(action, { action: state.form.action })),
    pressEnter: () => run(enter({ action: state.form.action })),
    pressConfirm: () => run(confirm({ action: state.form.action })),
    pressCancel: () => run(cancel()),
  };
}

test('condDialogIntent: 开多 / 开空 / 全平 are their own confirmation', () => {
  for (const action of ['long', 'short', 'close_all']) {
    assert.deepEqual(click(action, { action: 'long' }), { action, submit: true, close: false }, action);
  }
});

test('condDialogIntent: 平指定持仓 only arms the picker, so it never submits by itself', () => {
  const armed = click('close_position', { action: 'long' });
  assert.deepEqual(armed, { action: 'close_position', submit: false, close: false });
  assert.deepEqual(confirm({ action: 'close_position' }), { action: 'close_position', submit: true, close: false });
  assert.equal(click('nope', { action: 'long' }).submit, false);
});

test('condDialogIntent: Enter only confirms an armed 平指定持仓', () => {
  for (const action of ['long', 'short', 'close_all', null]) {
    assert.deepEqual(enter({ action }), { action: null, submit: false, close: false }, String(action));
  }
  assert.deepEqual(enter({ action: 'close_position' }), { action: 'close_position', submit: true, close: false });
});

test('condDialogIntent: a create already in flight never starts a second one', () => {
  assert.equal(click('long', { action: 'long', busy: true }).submit, false);
  assert.equal(confirm({ action: 'close_position', busy: true }).submit, false);
});

test('condDialogIntent: 取消 closes without creating and Esc has the same effect', () => {
  assert.deepEqual(cancel(), { action: null, submit: false, close: true });
});

test('each action button creates exactly one order with its own action', async () => {
  for (const action of ['long', 'short', 'close_all']) {
    const h = createHarness();
    const result = await h.clickAction(action);
    assert.equal(h.state.creates.length, 1, action);
    assert.equal(h.state.creates[0].action, action);
    assert.equal(result.created, true);
    assert.equal(h.state.closed, true);
    assert.equal(h.state.error, '');
  }
});

test('平指定持仓 creates only after 确认创建 (or Enter) and sends the chosen position', async () => {
  const position = { side: 'long', qty: '0.05', avgPx: '60196.4' };
  const h = createHarness({ form: { action: 'long', position } });
  const armed = await h.clickAction('close_position');
  assert.equal(h.state.creates.length, 0);
  assert.equal(h.state.closed, false);
  assert.equal(armed.created, false);
  assert.equal(h.state.form.action, 'close_position');

  const made = await h.pressConfirm();
  assert.equal(h.state.creates.length, 1);
  assert.equal(h.state.creates[0].action, 'close_position');
  assert.equal(h.state.creates[0].position.side, 'long');
  assert.equal(made.created, true);
  assert.equal(h.state.closed, true);

  const byEnter = createHarness({ form: { action: 'close_position', position } });
  await byEnter.pressEnter();
  assert.equal(byEnter.state.creates.length, 1);
  assert.equal(byEnter.state.closed, true);
});

test('Enter in an ordinary form never creates 开多 / 开空 / 全平', async () => {
  for (const action of ['long', 'short', 'close_all']) {
    const h = createHarness({ form: { action } });
    const result = await h.pressEnter();
    assert.equal(h.state.creates.length, 0, action);
    assert.equal(h.state.closed, false);
    assert.equal(result.created, false);
  }
});

test('a form that does not validate keeps the panel open and shows the first reason', async () => {
  const bad = createHarness({ form: { price: '1.234' } });
  const result = await bad.clickAction('long');
  assert.equal(bad.state.creates.length, 0);
  assert.equal(bad.state.closed, false);
  assert.match(bad.state.error, /触发价/);
  assert.equal(result.error, bad.state.error);

  const noPosition = createHarness({ form: { action: 'long', position: null } });
  await noPosition.clickAction('close_position');
  await noPosition.pressConfirm();
  assert.equal(noPosition.state.creates.length, 0);
  assert.equal(noPosition.state.closed, false);
  assert.match(noPosition.state.error, /持仓/);
});

test('an order the server refuses keeps the panel open with the refusal text', async () => {
  const h = createHarness({ createResult: { ok: false, reason: 'already_crossed' } });
  const result = await h.clickAction('short');
  assert.equal(h.state.creates.length, 1);
  assert.equal(h.state.closed, false);
  assert.match(h.state.error, /现价/);
  assert.equal(result.created, false);
});

test('likewise a create request that throws leaves the panel open', async () => {
  const closed = [];
  const result = await runCondIntent(click('long', { action: 'long' }), {
    read: action => ({ direction: 'up', price: '100', action, qtyMode: 'fixed', qty: '0.05', hours: 24, note: '' }),
    validate: value => validateCondForm(value, { maxQty: '0.3' }),
    create: async () => { throw new Error('断网'); },
    showError: text => closed.push(text),
    close: () => { throw new Error('the panel must stay open'); },
  });
  assert.equal(result.created, false);
  assert.match(closed[0], /断网/);
});

test('取消 creates nothing: the sheet keeps the line selected, the modal drops it', async () => {
  for (const mode of ['sheet', 'modal']) {
    const h = createHarness({ mode });
    await h.pressCancel();
    assert.equal(h.state.creates.length, 0, mode);
    assert.equal(h.state.closed, true);
    assert.equal(h.state.selected, mode === 'sheet');
  }
});

test('the confirm buttons behave the same in the sheet and in the modal', async () => {
  for (const mode of ['sheet', 'modal']) {
    for (const action of ['long', 'short', 'close_all']) {
      const h = createHarness({ mode });
      await h.clickAction(action);
      assert.equal(h.state.creates.length, 1, `${mode} ${action}`);
      assert.equal(h.state.creates[0].action, action);
      assert.equal(h.state.closed, true);
      assert.equal(h.state.selected, false);
    }
  }
});

test('the page wires the bottom bar and no longer ships #cond-submit', () => {
  const html = readFileSync(new URL('../jesse/static/review/market.html', import.meta.url), 'utf8');
  const page = readFileSync(new URL('../jesse/static/review/market.mjs', import.meta.url), 'utf8');
  for (const action of ['long', 'short', 'close_all', 'close_position']) {
    assert.match(html, new RegExp(`id="cond-act-[\\w-]+"[^>]*data-act="${action}"`), action);
  }
  assert.ok(html.includes('id="cond-confirm"'));
  assert.ok(html.includes('id="cond-cancel-dlg"'));
  assert.ok(!html.includes('id="cond-submit"'), '#cond-submit was replaced by the action buttons');
  assert.ok(page.includes('condDialogIntent('));
  assert.ok(page.includes('runCondIntent('));
  assert.ok(page.includes('readCondForm(action'));
});
