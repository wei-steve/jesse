// C14: live conditional orders on the 看行情 page - which mode a new order gets, and how the position check shows.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  COND_DRY_NOTE, COND_LIVE_NOTE, COND_LOCKED_NOTE, buildCondCreateBody, condCreateMode, condEventNotice, condOrderView,
  condReconcileView,
} from '../jesse/static/review/market-cond.mjs?v=20261123e';

const form = { direction: 'up', price: '93500.5', action: 'long', qtyMode: 'fixed', qty: '0.05', hours: 24, note: '', position: null };

test('a new order is live only with the 实盘 switch on and the server master switch not off', () => {
  assert.deepEqual(condCreateMode(false, { live_allowed: true }), { live: false, label: '演练', note: COND_DRY_NOTE });
  assert.deepEqual(condCreateMode(true, { live_allowed: true }), { live: true, label: '实盘', note: COND_LIVE_NOTE });
  assert.deepEqual(condCreateMode(true, { live_allowed: false }), { live: false, label: '演练', note: COND_LOCKED_NOTE });
  assert.equal(condCreateMode(true, null).live, true); // before the first list the server decides (and says so)
  assert.equal(condCreateMode('true', { live_allowed: true }).live, false); // only a real boolean counts
  assert.equal(condCreateMode(undefined).live, false);
});

test('the request body follows the mode', () => {
  assert.equal(buildCondCreateBody(form, { clientId: 'a', dryRun: !condCreateMode(true, { live_allowed: true }).live }).dry_run, false);
  assert.equal(buildCondCreateBody(form, { clientId: 'a', dryRun: !condCreateMode(false, { live_allowed: true }).live }).dry_run, true);
});

test('the reconcile line: yellow on mismatch / unavailable, a quiet 对账一致 when it matched, nothing otherwise', () => {
  assert.equal(condReconcileView({}), null);
  assert.equal(condReconcileView({ reconcile: { status: 'checking' } }), null);
  assert.deepEqual(condReconcileView({ reconcile: { status: 'ok', detail: '新增多仓 0.05 BTC' } }), { text: '对账一致', tone: 'ok', title: '新增多仓 0.05 BTC' });
  const bad = condReconcileView({ reconcile: { status: 'mismatch', detail: '期望多仓多一张 0.05 BTC，实际多仓 1 张 → 1 张' } });
  assert.equal(bad.tone, 'warn');
  assert.equal(bad.text, '对账不一致：期望多仓多一张 0.05 BTC，实际多仓 1 张 → 1 张，请到 Deepcoin 确认');
  const unread = condReconcileView({ reconcile: { status: 'unavailable', detail: '触发前没读到持仓，无法对账' } });
  assert.equal(unread.tone, 'warn');
  assert.match(unread.text, /^无法对账：.*请到 Deepcoin 确认$/);
  const order = { id: 'x', status: 'done', dry_run: false, action: { type: 'close_all' }, condition: { kind: 'price', direction: 'up', price: '1' },
    reconcile: { status: 'mismatch', detail: '全平后 BTC 仍有 1 张持仓' } };
  const view = condOrderView(order, { now: 0 });
  assert.equal(view.live, true);
  assert.equal(view.modeLabel, '实盘');
  assert.equal(view.reconcile.tone, 'warn');
});

test('a reconcile event is a yellow banner unless it matched', () => {
  const order = { id: 'x', status: 'done', summary: '价格上穿 93500 → 全部平仓 · 实盘' };
  const bad = condEventNotice({ kind: 'reconcile', status: 'done', reconcile: 'mismatch', text: '对账不一致：全平后 BTC 仍有 1 张持仓，请到 Deepcoin 确认' }, order);
  assert.equal(bad.tone, 'warn');
  assert.equal(bad.text, '条件单（价格上穿 93500 → 全部平仓 · 实盘）：对账不一致：全平后 BTC 仍有 1 张持仓，请到 Deepcoin 确认');
  const ok = condEventNotice({ kind: 'reconcile', status: 'done', reconcile: 'ok', text: '对账一致：BTC 持仓已为 0' }, order);
  assert.equal(ok.tone, 'ok');
});
