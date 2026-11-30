import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { INDICATORS, validateIndicator } from '../jesse/static/review/settings.mjs?v=20261129c';
import { formatOiValue, formatOiCompact, oiChangeSince } from '../jesse/static/review/market-oi.mjs?v=20261129c';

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

test('market page draws each OI indicator in a sub-chart of its own and runs one live feed per venue', () => {
  const source = read('market.mjs');
  assert.match(source, /function createOiPane[\s\S]*?createChart\(el,/); // an independent small chart per indicator
  assert.ok(!source.includes('priceScaleId: `oi-')); // nothing OI-related lives in the candle chart any more
  assert.ok(!source.includes('OI_BAND') && !source.includes('setBottomReserve'));
  assert.match(source, /setVisibleLogicalRange\(visible\)/); // the panes follow the candle chart's range
  assert.match(source, /priceFormatter: formatOiCompact/);
  assert.match(source, /paddingBottom/);
  assert.match(source, /syncCrosshair\(panel, event\.time, null\)/); // the pointer on a pane drives the other charts
  assert.match(source, /function loadOiHistory\(/); // not async: see the freeze fixed in 00f089e2
  assert.ok(!/async function loadOiHistory/.test(source));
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

test('compact axis format', () => {
  assert.equal(formatOiCompact(98770.4), '98.77K');
  assert.equal(formatOiCompact(1234567), '1.23M');
  assert.equal(formatOiCompact(2.1e9), '2.10B');
  assert.equal(formatOiCompact(12.345), '12.35');
  assert.equal(formatOiCompact(NaN), '');
});

test('crosshair stays calm around the OI panes: one driver at a time, horizontal line only under the pointer', () => {
  const source = read('market.mjs');
  // The candle chart under a hovered pane must not drive the other charts as well.
  assert.match(source, /panel\.chart\.subscribeCrosshairMove\(event => \{[\s\S]{0,400}?if \(oiPaneHovered\(panel\)\) return;/);
  // A pane starts without a horizontal line and shows it only while hovered; the candle charts drop theirs meanwhile.
  assert.match(source, /setHorzLine\(chart, false\);[^\n]*\n\s*const series = chart\.addLineSeries/);
  assert.match(source, /addEventListener\('pointerenter', \(\) => \{\s*item\.hot = true;\s*setHorzLine\(chart, true\);\s*setCandleHorzLines\(false\);/);
  assert.match(source, /addEventListener\('pointerleave', \(\) => \{\s*item\.hot = false;\s*setHorzLine\(chart, false\);\s*setCandleHorzLines\(true\);/);
  assert.match(source, /if \(item\.hot\) setCandleHorzLines\(true\);/); // removed under the pointer
  // 按 C on a pane must not read a price off the pointer height below the candles.
  assert.match(source, /if \(oiPaneHovered\(pointerPanel\)\) return null;/);
});
