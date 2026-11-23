import test from 'node:test';
import assert from 'node:assert/strict';

import {
  positionsSignature, positionsChanged, createBurstRefresher, signalActionLabel, signalBannerView,
} from '../jesse/static/review/market-positions.mjs?v=20261123a';

// Fake clock: timers fire only when advance() is called; `load` may be async.
function fakeEnv() {
  let t = 0, nextId = 1;
  const timers = new Map();
  return {
    now: () => t,
    setTimer: (fn, ms) => { const id = nextId++; timers.set(id, { at: t + ms, fn }); return id; },
    clearTimer: id => timers.delete(id),
    count: () => timers.size,
    async advance(ms) {
      const end = t + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, v]) => v.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        t = due[1].at;
        await due[1].fn();
        await Promise.resolve();
      }
      t = end;
    },
  };
}

const pos = (side, qty, px) => ({ side, qty, avg_px_str: px });

test('signature ignores order, detects side/qty/avg changes', () => {
  const a = [pos('long', 1, '100'), pos('short', 2, '90')];
  assert.equal(positionsChanged(a, [a[1], a[0]]), false);
  assert.equal(positionsChanged(a, [pos('long', 1, '100')]), true);
  assert.equal(positionsChanged(a, [pos('long', 1, '100'), pos('short', 3, '90')]), true);
  assert.equal(positionsChanged(a, [pos('long', 1, '101'), pos('short', 2, '90')]), true);
  assert.equal(positionsSignature(null), '');
});

test('burst reloads every second and stops when positions change', async () => {
  const env = fakeEnv();
  let rows = [], loads = 0;
  const burst = createBurstRefresher({ load: async () => { loads++; if (loads === 3) rows = [pos('long', 1, '5')]; }, getRows: () => rows, ...env });
  burst.start();
  await env.advance(2500);
  assert.equal(loads, 2);
  assert.equal(burst.isActive(), true);
  await env.advance(1000);
  assert.equal(loads, 3);
  assert.equal(burst.isActive(), false);
  assert.equal(env.count(), 0);
});

test('burst gives up after 15 seconds', async () => {
  const env = fakeEnv();
  let loads = 0;
  const burst = createBurstRefresher({ load: async () => { loads++; }, getRows: () => [], ...env });
  burst.start();
  await env.advance(30000);
  assert.equal(loads, 15);
  assert.equal(burst.isActive(), false);
});

test('pause keeps remaining time, resume continues; restart never stacks timers', async () => {
  const env = fakeEnv();
  let loads = 0;
  const burst = createBurstRefresher({ load: async () => { loads++; }, getRows: () => [], ...env });
  burst.start();
  await env.advance(5000);
  assert.equal(loads, 5);
  burst.pause();
  assert.equal(env.count(), 0);
  await env.advance(60000);
  assert.equal(loads, 5);
  burst.resume();
  await env.advance(30000);
  assert.equal(loads, 15); // 10 s of visible time were left
  burst.start();
  burst.start();
  assert.equal(env.count(), 1);
  await env.advance(1000);
  assert.equal(loads, 16);
  burst.stop();
  assert.equal(env.count(), 0);
});

test('a failing load does not kill the burst', async () => {
  const env = fakeEnv();
  let loads = 0;
  const burst = createBurstRefresher({ load: async () => { loads++; throw new Error('x'); }, getRows: () => [], ...env });
  burst.start();
  await env.advance(3000);
  assert.equal(loads, 3);
  burst.stop();
});

test('banner labels and views', () => {
  assert.equal(signalActionLabel('open', { side: 'long', qty: '0.001' }), '开多 0.001');
  assert.equal(signalActionLabel('open', { side: 'short', qty: '0.002' }), '开空 0.002');
  assert.equal(signalActionLabel('close_all'), '全平');
  assert.equal(signalActionLabel('close_position', { qty: '0.5' }), '平仓 0.5');
  assert.deepEqual(signalBannerView('sent', '开多 0.001', 3.9), { text: '已发出 开多 0.001，等待成交确认… 3 秒', tone: 'wait' });
  assert.deepEqual(signalBannerView('done', 'x', 7.2), { text: '已成交确认（用时 7 秒）', tone: 'ok' });
  assert.equal(signalBannerView('fail', '开多 0.001', 2, '失败：余额不足').tone, 'error');
});
