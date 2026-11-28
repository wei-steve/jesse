import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { INDICATORS, validateIndicator } from '../jesse/static/review/settings.mjs?v=20261128c';
import { formatOiValue, oiChangeSince } from '../jesse/static/review/market-oi.mjs?v=20261128c';

const read = name => readFileSync(new URL(`../jesse/static/review/${name}`, import.meta.url), 'utf8');

test('INDICATORS has two external open-interest types that validate with their default colours', () => {
  for (const [type, label, color] of [['OI_BINANCE', 'Binance 持仓量', '#f0b90b'], ['OI_OKX', 'OKX 持仓量', '#5b8def']]) {
    assert.equal(INDICATORS[type].external, true);
    assert.equal(INDICATORS[type].label, label);
    assert.equal(INDICATORS[type].pane, 'extra');
    assert.deepEqual(validateIndicator({ type }), { type, color });
    assert.equal(validateIndicator({ type, color: '#112233' }).color, '#112233');
  }
  assert.throws(() => validateIndicator({ type: 'OI_OKX', color: 'red' }));
});

test('review page and finder skip external types and never calculate them', () => {
  for (const name of ['app.mjs', 'finder.mjs']) assert.match(read(name), /INDICATORS\[config\.type\]\.external\) continue/, name);
  assert.match(read('controls.mjs'), /!INDICATORS\[type\]\.external/);
});

test('market page draws OI on price scales of its own and runs one live feed per venue', () => {
  const source = read('market.mjs');
  assert.match(source, /priceScaleId: `oi-\$\{entry\.venue\}`/);
  assert.match(source, /scaleMargins/);
  assert.ok(source.includes('startBinanceOiPoll(') && source.includes('openOkxOiStream('));
  assert.match(source, /INDICATORS\[type\]\.external\)/); // the editor lists the OI types
  assert.match(source, /relayPublic\(url\)/); // OKX history goes through the relay only
  assert.ok(!/calculateIndicator\([^)]*OI_/.test(source));
});

test('legend helpers', () => {
  assert.equal(formatOiValue(98770.4), '98,770');
  assert.equal(formatOiValue(12.345), '12.35');
  assert.equal(formatOiValue(NaN), '');
  const samples = [{ time: 0, value: 100 }, { time: 300, value: 101 }, { time: 3600, value: 110 }];
  assert.equal(oiChangeSince(samples, 3900, 101, 5), 0); // sample at 300 is the newest at or before 3900-3600
  assert.ok(Math.abs(oiChangeSince(samples, 7200, 121, 60) - 10) < 1e-9); // 3600 -> 121 vs 110
  assert.equal(oiChangeSince(samples, 8000, 121, 5), null); // newest earlier sample is too old for a 5 minute period
  assert.equal(oiChangeSince([], 100, 1, 5), null);
});
