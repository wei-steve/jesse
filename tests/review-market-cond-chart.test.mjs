import test from 'node:test';
import assert from 'node:assert/strict';
import {
  hitTestLine, isTap, COND_HIT_RADIUS_DESKTOP, COND_HIT_RADIUS_TOUCH, COND_LINE_COLORS, condIndicatorLineId, condLineSpecs,
  condLineTitle, condLocalTarget, indicatorLineChoices,
} from '../jesse/static/review/market-cond.mjs?v=20261122c';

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

const priceOrder = (over = {}) => ({ id: 'p1', status: 'active', dry_run: true, condition: { kind: 'price', direction: 'up', price: '93500' }, action: { type: 'open', side: 'long' }, ...over });
const lineOrder = (over = {}) => ({ id: 'i1', status: 'active', dry_run: false, condition: { kind: 'indicator', direction: 'down', timeframe: '15m', indicator: { type: 'EMA', period: 20 }, offset: { mode: 'touch' } },
  action: { type: 'close_all' }, runtime: { target: 92100.5 }, ...over });

test('condLineTitle words the side and groups the price', () => {
  assert.equal(condLineTitle(priceOrder(), 93500), '条件 多 93,500');
  assert.equal(condLineTitle(priceOrder({ action: { type: 'open', side: 'short' } }), 93500.5), '条件 空 93,500.5');
  assert.equal(condLineTitle(lineOrder(), 92100.5), '条件 平 92,100.5');
  assert.equal(condLineTitle({ action: { type: 'close_position', side: 'long' } }, 90000), '条件 平多 90,000');
});

test('condLineSpecs: only waiting, unexpired orders; grey for rehearsal, orange for live', () => {
  const now = 1_000_000;
  const specs = condLineSpecs([
    priceOrder(), lineOrder(),
    priceOrder({ id: 'done', status: 'triggered' }), priceOrder({ id: 'cancelled', status: 'cancelled' }),
    priceOrder({ id: 'late', expires_ms: now - 1 }), priceOrder({ id: 'bad', condition: { kind: 'price', price: 'x' } }),
    lineOrder({ id: 'no-runtime', runtime: null }),
  ], { now });
  assert.deepEqual(specs.map(spec => spec.id), ['p1', 'i1']);
  assert.equal(specs[0].color, COND_LINE_COLORS.dry);
  assert.equal(specs[1].color, COND_LINE_COLORS.live);
  assert.equal(specs[1].price, 92100.5);
  assert.deepEqual(condLineSpecs(null), []);
});

test('condLineSpecs lets a fresher on-screen price override runtime.target', () => {
  const [spec] = condLineSpecs([lineOrder()], { priceOf: () => 92200 });
  assert.equal(spec.price, 92200);
  assert.equal(spec.title, '条件 平 92,200');
  const [fallback] = condLineSpecs([lineOrder()], { priceOf: () => null });
  assert.equal(fallback.price, 92100.5);
});

test('condLocalTarget applies the offset to the line value', () => {
  const order = offset => lineOrder({ condition: { ...lineOrder().condition, offset } });
  assert.equal(condLocalTarget(order({ mode: 'touch' }), 100), 100);
  assert.equal(condLocalTarget(order({ mode: 'above', unit: 'pct', value: '0.2' }), 1000), 1002);
  assert.equal(condLocalTarget(order({ mode: 'below', unit: 'abs', value: '50' }), 1000), 950);
  assert.equal(condLocalTarget(order({ mode: 'above', unit: 'abs', value: 'x' }), 1000), null);
  assert.equal(condLocalTarget(order({ mode: 'touch' }), null), null);
});

test('condIndicatorLineId matches the ids indicatorLineChoices hands out', () => {
  const settings = [
    { type: 'EMA', period: 20, color: '#111111' },
    { type: 'BOLL', period: 20, deviation: 2, color: '#222222' },
  ];
  const choices = indicatorLineChoices(settings);
  assert.ok(choices.length >= 4);
  for (const choice of choices) assert.equal(condIndicatorLineId(choice.indicator), choice.id);
});
