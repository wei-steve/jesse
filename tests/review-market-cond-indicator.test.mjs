// Indicator-line conditional orders (C9): the pure helpers of market-cond.mjs. The server owns every rule; these tests pin
// the request the page builds (it must match cond_model.py's shapes and tail_bars) and the Chinese texts it shows.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  buildCondCreateBody, buildIndicatorCondition, COND_INDICATOR_NOTE, condEventNotice, condIndicatorOffsetText,
  condIndicatorTimeframes, condOrderView, condPreviewText, condIndicatorPreviewText, condRuntimeText, defaultIndicatorTimeframe,
  describeCondOrder, indicatorLineChoices, indicatorSourceCheck, parseIndicatorOffset, roundCondPrices, sortCondOrders,
  validateCondForm,
} from '../jesse/static/review/market-cond.mjs?v=20261121w';
import { validateIndicator } from '../jesse/static/review/settings.mjs?v=20261121w';

const group = (mode = 'EMA') => validateIndicator({ type: 'MAGROUP', mode });
const indForm = (over = {}) => {
  const choices = indicatorLineChoices([group(), { type: 'BOLL', period: 20, deviation: 2 }]);
  return { kind: 'indicator', direction: 'up', choices, line: 'MAGROUP:EMA:20', timeframe: '15m', offsetMode: 'above', offsetUnit: 'pct',
    offsetValue: '0.2', action: 'long', qtyMode: 'fixed', qty: '0.05', hours: 24, note: '', ...over };
};

test('indicatorLineChoices lists every enabled MA line, SMA, EMA and the three BOLL bands with the page window', () => {
  const choices = indicatorLineChoices([group('EMA'), { type: 'SMA', period: 60 }, { type: 'EMA', period: 200 }, { type: 'BOLL', period: 20, deviation: 2.5 },
    { type: 'RSI', period: 14 }, { type: 'MACD' }, { nonsense: true }]);
  assert.deepEqual(choices.map(item => item.id), ['MAGROUP:EMA:5', 'MAGROUP:EMA:7', 'MAGROUP:EMA:10', 'MAGROUP:EMA:20', 'MAGROUP:EMA:30',
    'SMA:60', 'EMA:200', 'BOLL:20:2.5:upper', 'BOLL:20:2.5:mid', 'BOLL:20:2.5:lower']);
  const ma20 = choices.find(item => item.id === 'MAGROUP:EMA:20');
  assert.deepEqual(ma20.indicator, { type: 'MAGROUP', mode: 'EMA', periods: [5, 7, 10, 20, 30], line_period: 20 });
  assert.equal(ma20.tailBars, 30 * 3 + 50); // the slowest enabled period of the whole group
  assert.equal(choices.find(item => item.id === 'SMA:60').tailBars, 230);
  assert.equal(choices.find(item => item.id === 'EMA:200').tailBars, 650);
  assert.deepEqual(choices.find(item => item.id === 'BOLL:20:2.5:lower').indicator, { type: 'BOLL', period: 20, deviation: 2.5, band: 'lower' });
  assert.match(ma20.label, /EMA20/);
  assert.match(choices.find(item => item.id === 'BOLL:20:2.5:upper').label, /上轨/);
  assert.deepEqual(indicatorLineChoices(null), []);
});

test('indicatorLineChoices skips duplicates and marks a period the backend cannot rebuild', () => {
  const choices = indicatorLineChoices([{ type: 'SMA', period: 20 }, { type: 'SMA', period: 20 }, { type: 'EMA', period: 1500 }]);
  assert.equal(choices.length, 2);
  assert.equal(choices[0].disabled, '');
  assert.match(choices[1].disabled, /1000/);
});

test('timeframes are limited to 1m..1D and default to the selected chart', () => {
  assert.deepEqual(condIndicatorTimeframes(['1m', '15m', '1D', '1W', '1M']), ['1m', '15m', '1D']);
  assert.equal(defaultIndicatorTimeframe('1h', ['15m', '1h']), '1h');
  assert.equal(defaultIndicatorTimeframe('1W', ['15m', '1W']), '15m');
  assert.equal(defaultIndicatorTimeframe(undefined, []), '15m');
});

test('only the Deepcoin BTC perpetual chart can be followed', () => {
  assert.equal(indicatorSourceCheck({ source: 'deepcoin', market: 'swap', symbol: 'BTC-USDT-SWAP' }).ok, true);
  for (const other of [{ source: 'binance', market: 'perp', symbol: 'BTCUSDT' }, { source: 'deepcoin', market: 'spot', symbol: 'BTC-USDT' },
    { source: 'deepcoin', market: 'swap', symbol: 'ETH-USDT-SWAP' }]) {
    const check = indicatorSourceCheck(other);
    assert.equal(check.ok, false);
    assert.match(check.message, /Deepcoin/);
  }
});

test('parseIndicatorOffset: touch is zero, above/below need a positive value in range', () => {
  assert.equal(parseIndicatorOffset('touch', 'pct', ''), '0');
  assert.equal(parseIndicatorOffset('above', 'pct', '0.2'), '0.2');
  assert.equal(parseIndicatorOffset('below', 'abs', '50.25'), '50.25');
  assert.equal(parseIndicatorOffset('above', 'pct', '50'), '50');
  for (const [unit, bad] of [['pct', '0'], ['pct', '50.1'], ['pct', '0.0001'], ['pct', '-1'], ['abs', '1.234'], ['abs', ''], ['abs', 'x']]) {
    assert.equal(parseIndicatorOffset('above', unit, bad), null, `${unit} ${bad}`);
  }
});

test('validateCondForm checks the indicator fields instead of the price', () => {
  assert.equal(validateCondForm(indForm()).valid, true);
  assert.equal(validateCondForm(indForm({ price: '' })).valid, true, 'the price box is ignored in indicator mode');
  assert.ok(validateCondForm(indForm({ line: '' })).errors.line);
  assert.ok(validateCondForm(indForm({ timeframe: '1W' })).errors.timeframe);
  assert.ok(validateCondForm(indForm({ offsetMode: 'above', offsetValue: '0' })).errors.offset);
  assert.ok(validateCondForm(indForm({ offsetMode: 'x' })).errors.offset);
  assert.ok(validateCondForm(indForm({ direction: null })).errors.direction);
  assert.equal(validateCondForm(indForm({ offsetMode: 'touch', offsetValue: '' })).valid, true);
  const tooLong = { ...indForm(), choices: indicatorLineChoices([{ type: 'EMA', period: 1500 }]), line: 'EMA:1500' };
  assert.match(validateCondForm(tooLong).errors.line, /1000/);
});

test('buildCondCreateBody sends an indicator condition with the page window and stays a rehearsal', () => {
  const body = buildCondCreateBody(indForm(), { clientId: 'c1' });
  assert.equal(body.dry_run, true);
  assert.deepEqual(body.condition, {
    kind: 'indicator', direction: 'up', source: 'deepcoin', market: 'swap', symbol: 'BTC-USDT-SWAP', timeframe: '15m',
    indicator: { type: 'MAGROUP', mode: 'EMA', periods: [5, 7, 10, 20, 30], line_period: 20 }, tail_bars: 140,
    offset: { mode: 'above', unit: 'pct', value: '0.2' },
  });
  assert.equal(body.action.type, 'open');
});

test('indicator conditions: touch sends 0, 1D carries the day boundary, BOLL carries the band', () => {
  const touch = buildIndicatorCondition(indForm({ offsetMode: 'touch', offsetValue: 'ignored', line: 'BOLL:20:2:lower', timeframe: '1D', dayBoundary: 'utc' }));
  assert.deepEqual(touch.offset, { mode: 'touch', unit: 'pct', value: '0' });
  assert.equal(touch.day_boundary, 'utc');
  assert.deepEqual(touch.indicator, { type: 'BOLL', period: 20, deviation: 2, band: 'lower' });
  assert.equal(touch.tail_bars, 20 * 3 + 50);
  assert.equal(buildIndicatorCondition(indForm({ timeframe: '1D' })).day_boundary, 'utc8');
  assert.equal('day_boundary' in buildIndicatorCondition(indForm()), false);
});

test('texts: offset, preview, runtime, paused reason', () => {
  assert.equal(condIndicatorOffsetText({ mode: 'touch' }), '触碰');
  assert.equal(condIndicatorOffsetText({ mode: 'above', unit: 'pct', value: '0.2' }), '上浮 0.2%');
  assert.equal(condIndicatorOffsetText({ mode: 'below', unit: 'abs', value: '50' }), '下浮 50');
  const res = { ok: true, price: 93500.123, line_value: 93400.5, target: 93587.4, distance: 87.277, distance_pct: 0.0933, bars_used: 140, crossed: false, line: 'MAGROUP:EMA:20' };
  assert.equal(condPreviewText(res), '线值 93400.50 · 触发价 93587.40 · 现价 93500.12 · 距离 87.28（0.09%） · 用了 140 根 K 线');
  assert.match(condIndicatorPreviewText({ ...res, crossed: true }), /已越过.*拒绝/);
  assert.equal(condPreviewText({ ok: false, reason: 'candles_loading', message: 'K 线还在加载' }), 'K 线还在加载');
  const order = { status: 'active', condition: { kind: 'indicator', direction: 'up', label: 'EMA20 · 15m', offset: { mode: 'above', unit: 'pct', value: '0.2' } },
    runtime: { paused: null, line_value: 93400.5, target: 93587.4, price: 93500 } };
  assert.equal(condRuntimeText(order), '线值 93400.50 · 触发价 93587.40 · 现价 93500.00');
  const paused = { ...order, runtime: { paused: { reason: 'candles_stale', message: 'K 线数据过旧', since_ms: 1 }, line_value: null } };
  assert.equal(condRuntimeText(paused), '暂停判断：K 线数据过旧');
  assert.equal(condRuntimeText({}), '');
  assert.match(describeCondOrder({ ...order, action: { type: 'close_all' } }), /EMA20 · 15m 上浮 0.2% 上穿 → 全部平仓/);
});

test('list rows: an indicator order shows its runtime, distance from the engine target, and sorts by that target', () => {
  const make = (id, target) => ({ id, status: 'active', condition: { kind: 'indicator', direction: 'up' }, runtime: { paused: null, target, price: 100, line_value: target } });
  const view = condOrderView(make('a', 101), { price: 95 });
  assert.equal(view.runtime, '线值 101.00 · 触发价 101.00 · 现价 100.00');
  assert.equal(view.distance, '距现价 +1.0（1.00%）');
  assert.equal(view.paused, false);
  assert.equal(condOrderView({ ...make('b', 101), runtime: { paused: { message: 'x' } } }).paused, true);
  assert.deepEqual(sortCondOrders([make('far', 150), make('near', 101)], 100).map(order => order.id), ['near', 'far']);
});

test('gap_too_far text shows rounded prices', () => {
  assert.equal(roundCondPrices('开仓偏离过大：触发价 93500.123456，实际价 93610.987654，偏离 0.118%（上限 0.1%），放弃开仓'),
    '开仓偏离过大：触发价 93500.1，实际价 93611.0，偏离 0.118%（上限 0.1%），放弃开仓');
  const notice = condEventNotice({ status: 'failed', text: '开仓偏离过大：触发价 93500.123456，实际价 93610.987654' });
  assert.match(notice.text, /触发价 93500\.1，实际价 93611\.0/);
  assert.equal(condOrderView({ status: 'failed', status_detail: '实际价 1.2345' }).detail, '实际价 1.2');
});

// The chart must line up with the backend's rule: the line (and so the target) is the value of the last **closed** bar.
// market.mjs owns the charts and cannot be imported here (it touches the DOM on load), so the wiring is read from source.
const marketSource = readFileSync(new URL('../jesse/static/review/market.mjs', import.meta.url), 'utf8');
const marketFunction = name => new RegExp(`function ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n\\}`).exec(marketSource)?.[0] ?? '';

test('lastClosedLineValue reads the newest closed bar and falls back to latest', () => {
  const helper = marketFunction('lastClosedLineValue');
  assert.match(helper, /panel\?\.forming && bars\.at\(-1\)\?\.time === panel\.forming\.time \? bars\.at\(-2\)/, 'skip the forming bar');
  assert.match(helper, /line\?\.values\?\.get\(bar\.time\)/, 'read that bar\'s line value');
  assert.match(helper, /line\?\.latest/, 'fall back to the newest value the line has');
});

test('the trigger line and the drag preview both use the last closed bar', () => {
  for (const name of ['condFollowLineValue', 'findCondLineTarget']) {
    assert.match(marketFunction(name), /lastClosedLineValue\(panel, group\.lines\[at\]\)/, name);
  }
});

test('the copy says the line follows the last closed bar and stays fixed until the close', () => {
  assert.match(COND_INDICATOR_NOTE, /上一根已收盘 K 线的指标值为基准/);
  assert.match(COND_INDICATOR_NOTE, /本根未收盘 K 线内触发价固定不动，收线后自动更新/);
  const html = readFileSync(new URL('../jesse/static/review/market.html', import.meta.url), 'utf8');
  assert.match(html, /以上一根已收盘 K 线的指标值为基准，本根未收盘 K 线内触发价固定不动，收线后自动更新/);
  assert.doesNotMatch(html, /线跟着 K 线实时移动/);
});
