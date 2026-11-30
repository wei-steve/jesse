import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { formatPrice, pricePrecisionOf } from '../jesse/static/review/market-data.mjs';

const bar = (open, high = open, low = open, close = open) => ({ open, high, low, close });
const js = readFileSync(new URL('../jesse/static/review/market.mjs', import.meta.url), 'utf8');

test('decimals come from the candles: small coins keep all of theirs', () => {
  assert.equal(pricePrecisionOf([bar(0.0141, 0.01425, 0.01398, 0.01417)]), 5); // WLFIUSDT, used to show 0.01
  assert.equal(pricePrecisionOf([bar(0.00000123, 0.00000125, 0.0000012, 0.00000124)]), 8);
  assert.equal(pricePrecisionOf([bar(1.0523, 1.06, 1.05, 1.0551)]), 4);
});

test('BTC-sized prices and empty data stay at two decimals', () => {
  assert.equal(pricePrecisionOf([bar(60046.4, 60100, 60000, 60046.4)]), 2);
  assert.equal(pricePrecisionOf([bar(21000.123456)]), 2);
  assert.equal(pricePrecisionOf([]), 2);
  assert.equal(pricePrecisionOf(null), 2);
});

test('float dust from aggregated bars does not add decimals', () => {
  assert.equal(pricePrecisionOf([bar(0.014170000000000002)]), 5);
});

test('formatPrice: a chart prints its own decimals, lists decide by size', () => {
  assert.equal(formatPrice(0.0141, 5), '0.01410');
  assert.equal(formatPrice(60046.4, 2), '60,046.40');
  assert.equal(formatPrice(60046.4), '60,046.40');
  assert.equal(formatPrice(0.01417), '0.01417');
  assert.equal(formatPrice(0.00000123), '0.00000123');
  assert.equal(formatPrice(1.0523), '1.0523');
  assert.equal(formatPrice(71.37), '71.37');
  assert.equal(formatPrice(NaN), '—');
});

test('the page applies the decimals to the candles and the indicator lines', () => {
  assert.match(js, /syncPricePrecision\(panel\); \/\/ before drawOverlay/);
  assert.match(js, /panel\.series\.setData\(panel\.candles\);\s*syncPricePrecision\(panel\);\s*drawOverlay\(panel\);/);
  assert.match(js, /priceFormat: priceFormatOf\(panel\.precision \?\? 2\)/);
});
