import test from 'node:test';
import assert from 'node:assert/strict';
import { barRemaining, calendarRemaining, formatCountdown, CountdownPrimitive } from '../jesse/static/review/bar-countdown.mjs';

test('barRemaining computes UTC-aligned remaining seconds in 1..period', () => {
  assert.equal(barRemaining(1, 120), 60);
  assert.equal(barRemaining(1, 125), 55);
  assert.equal(barRemaining(1, 125.9), 55);
  assert.equal(barRemaining(15, 900 * 3 + 1), 899);

  // 4h (240m = 14400s) and 1D (1440m = 86400s) UTC boundaries
  assert.equal(barRemaining(240, 14400 * 10), 14400);
  assert.equal(barRemaining(240, 14400 * 10 + 3600), 10800);
  assert.equal(barRemaining(1440, 86400 * 5), 86400);
  assert.equal(barRemaining(1440, 86400 * 5 + 86399), 1);
  assert.equal(barRemaining(1, 0), 60);

  // 1D with UTC+8 offset (28800s -> closes at 16:00:00 UTC)
  const utc1600 = 1794844800; // 2026-11-16 16:00:00 UTC
  assert.equal(barRemaining(1440, utc1600 - 1, 28800), 1);     // 15:59:59 UTC -> 1s left
  assert.equal(barRemaining(1440, utc1600, 28800), 86400);     // 16:00:00 UTC -> 86400s left
});

test('barRemaining returns null for non-positive or non-finite inputs', () => {
  for (const bad of [0, -1, NaN, Infinity, -Infinity, null, undefined, '15']) {
    assert.equal(barRemaining(bad, 120), null);
  }
  for (const badNow of [-1, NaN, Infinity, -Infinity, null, undefined, '120']) {
    assert.equal(barRemaining(1, badNow), null);
  }
});

test('formatCountdown formats mm:ss under an hour, hh:mm:ss from an hour up, and empty for invalid', () => {
  assert.equal(formatCountdown(0), '00:00');
  assert.equal(formatCountdown(65), '01:05');
  assert.equal(formatCountdown(3599), '59:59');
  assert.equal(formatCountdown(3600), '01:00:00');
  assert.equal(formatCountdown(86399), '23:59:59');
  assert.equal(formatCountdown(86400), '24:00:00');
  assert.equal(formatCountdown(86401), '1d 00:00:01');
  assert.equal(formatCountdown(7 * 86400), '7d 00:00:00');

  for (const bad of [-1, NaN, Infinity, -Infinity, null, undefined, '65']) {
    assert.equal(formatCountdown(bad), '');
  }
});

test('CountdownPrimitive renders axis view below live price, preserves array identity, and handles detach/errors', () => {
  let nowSec = 125;
  let updates = 0;
  const primitive = new CountdownPrimitive({
    intervalMinutes: 1,
    color: '#f19aa4',
    now: () => nowSec,
  });

  // Before attach: not visible, paneViews empty
  assert.deepEqual(primitive.paneViews(), []);
  assert.equal(primitive.priceAxisViews()[0].visible(), false);

  const series = {
    priceToCoordinate: price => (price === 63765.9 ? 100 : null),
  };
  primitive.attached({ chart: {}, series, requestUpdate: () => { updates += 1; } });

  // Still hidden until price is set
  assert.equal(primitive.priceAxisViews()[0].visible(), false);

  primitive.setPrice(63765.9);
  assert.equal(updates, 1);

  const views1 = primitive.priceAxisViews();
  const views2 = primitive.priceAxisViews();
  assert.strictEqual(views1, views2);
  assert.equal(views1.length, 1);

  const view = views1[0];
  assert.equal(view.visible(), true);
  assert.equal(view.coordinate(), 118);
  assert.equal(view.text(), '00:55');
  assert.equal(view.textColor(), '#ffffff');
  assert.equal(view.backColor(), '#f19aa4');

  nowSec = 179;
  primitive.tick();
  assert.equal(updates, 2);
  assert.equal(view.text(), '00:01');

  // setPrice(null) hides the label and requests update
  primitive.setPrice(null);
  assert.equal(updates, 3);
  assert.equal(view.visible(), false);

  // priceToCoordinate throwing (e.g. removed chart) hides the label without throwing
  const throwingSeries = {
    priceToCoordinate: () => { throw new Error('chart disposed'); },
  };
  primitive.attached({ chart: {}, series: throwingSeries, requestUpdate: () => { updates += 1; } });
  primitive.setPrice(63765.9);
  assert.equal(view.visible(), false);
  assert.equal(view.coordinate(), null);

  // detached clears state and stops requesting updates
  primitive.detached();
  const beforeDetachCalls = updates;
  primitive.tick();
  primitive.setPrice(63765.9);
  assert.equal(updates, beforeDetachCalls);
  assert.equal(view.visible(), false);
});

test('calendarRemaining computes 1W and 1M remaining seconds in Beijing and UTC modes', () => {
  // 2026-11-16 is Monday; Beijing Monday 00:00 = 2026-11-15 16:00:00 UTC
  const monBeijing = Date.UTC(2026, 10, 15, 16, 0, 0) / 1000;
  assert.equal(calendarRemaining('1W', monBeijing - 1, 28800), 1);
  assert.equal(calendarRemaining('1W', monBeijing, 28800), 7 * 86400);
  const monUtc = Date.UTC(2026, 10, 16, 0, 0, 0) / 1000;
  assert.equal(calendarRemaining('1W', monUtc - 1, 0), 1);
  assert.equal(calendarRemaining('1W', monUtc, 0), 7 * 86400);

  // 1M: 28-day Feb 2026, 29-day leap Feb 2024, cross-year Dec 2025 -> Jan 2026
  const feb2026Beijing = Date.UTC(2026, 0, 31, 16, 0, 0) / 1000;
  assert.equal(calendarRemaining('1M', feb2026Beijing, 28800), 28 * 86400);
  assert.equal(calendarRemaining('1M', feb2026Beijing - 1, 28800), 1);
  const feb2024Utc = Date.UTC(2024, 1, 1, 0, 0, 0) / 1000;
  assert.equal(calendarRemaining('1M', feb2024Utc, 0), 29 * 86400);
  const dec2025Utc = Date.UTC(2025, 11, 31, 23, 59, 50) / 1000;
  assert.equal(calendarRemaining('1M', dec2025Utc, 0), 10);

  // CountdownPrimitive renders 1W and 1M with Xd HH:MM:SS
  const weekly = new CountdownPrimitive({ intervalMinutes: 10080, timeframe: '1W', offsetSeconds: 28800, now: () => monBeijing });
  weekly.attached({ chart: {}, series: { priceToCoordinate: () => 50 }, requestUpdate: () => {} });
  weekly.setPrice(100);
  assert.equal(weekly.priceAxisViews()[0].text(), '7d 00:00:00');
});
