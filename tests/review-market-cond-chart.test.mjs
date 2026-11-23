import test from 'node:test';
import assert from 'node:assert/strict';
import { hitTestLine, isTap, COND_HIT_RADIUS_DESKTOP, COND_HIT_RADIUS_TOUCH } from '../jesse/static/review/market-cond.mjs?v=20261122a';

const lines = [{ key: 'a', label: 'EMA20', y: 100 }, { key: 'b', label: 'EMA60', y: 110 }, { key: 'c', label: 'BOLL 上轨', y: 300 }];

test('hitTestLine hits a line inside the radius and misses outside it', () => {
  assert.equal(hitTestLine(103, lines, { radiusPx: 8 }).key, 'a');
  assert.equal(hitTestLine(200, lines, { radiusPx: 8 }), null);
  assert.equal(hitTestLine(300, [], { radiusPx: 8 }), null);
});

test('hitTestLine takes the nearest of several lines', () => {
  assert.equal(hitTestLine(107, lines, { radiusPx: 8 }).key, 'b');
  assert.equal(hitTestLine(104, lines, { radiusPx: 8 }).key, 'a');
});

test('hitTestLine radius is inclusive; the phone radius is wider than the desktop one', () => {
  assert.equal(hitTestLine(308, lines, { radiusPx: 8 }).key, 'c');
  assert.equal(hitTestLine(309, lines, { radiusPx: 8 }), null);
  assert.equal(hitTestLine(314, lines, { radiusPx: 14 }).key, 'c');
  assert.equal(hitTestLine(315, lines, { radiusPx: 14 }), null);
  assert.equal(COND_HIT_RADIUS_DESKTOP, 8);
  assert.equal(COND_HIT_RADIUS_TOUCH, 14);
});

test('hitTestLine ignores lines without a usable y and bad clicks', () => {
  const odd = [{ key: 'x', y: null }, { key: 'y', y: NaN }, { key: 'z', y: undefined }, { key: 'ok', y: 50 }];
  assert.equal(hitTestLine(50, odd).key, 'ok');
  assert.equal(hitTestLine(NaN, odd), null);
  assert.equal(hitTestLine(undefined, odd), null);
  assert.equal(hitTestLine(50, null), null);
});

test('isTap needs a quick, still, single-finger touch', () => {
  assert.equal(isTap({ downMs: 0, upMs: 300, dx: 2, dy: 3 }), true);
  assert.equal(isTap({ downMs: 0, upMs: 1001 }), false);
  assert.equal(isTap({ downMs: 0, upMs: 200, dx: 12, dy: 0 }), false);
  assert.equal(isTap({ downMs: 0, upMs: 200, pointers: 2 }), false);
});
