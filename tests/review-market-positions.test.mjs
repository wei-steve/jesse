import test from 'node:test';
import assert from 'node:assert/strict';

import {
  calcPositionPnl,
  formatQty,
  formatSignedPct,
  formatSignedUsdt,
  missingQuoteInstIds,
  positionBase,
  positionWatchKey,
  resolvePositionPrice,
  summarizePositions,
} from '../jesse/static/review/market-positions.mjs';

test('calcPositionPnl computes long and short PnL and direction-adjusted pct', () => {
  const longPos = { inst_id: 'BTC-USDT-SWAP', side: 'long', qty: 0.02, avg_px: 90000, mark_px: 90500 };
  const longRes = calcPositionPnl(longPos, 91800);
  assert.equal(longRes.price, 91800);
  assert.ok(Math.abs(longRes.pnl - 36) < 1e-9);
  assert.ok(Math.abs(longRes.pct - 2) < 1e-9);

  const shortPos = { inst_id: 'ETH-USDT-SWAP', side: 'short', qty: 1.5, avg_px: 3000, mark_px: 3050 };
  const shortWin = calcPositionPnl(shortPos, 2940);
  assert.equal(shortWin.price, 2940);
  assert.ok(Math.abs(shortWin.pnl - 90) < 1e-9);
  assert.ok(Math.abs(shortWin.pct - 2) < 1e-9);

  const shortLose = calcPositionPnl(shortPos, 3150);
  assert.ok(Math.abs(shortLose.pnl - (-225)) < 1e-9);
  assert.ok(Math.abs(shortLose.pct - (-5)) < 1e-9);
});

test('calcPositionPnl falls back to mark_px and handles missing price/qty/avg_px', () => {
  const pos = { inst_id: 'BTC-USDT-SWAP', side: 'long', qty: 0.01, avg_px: 80000, mark_px: 80800 };
  const fromMark = calcPositionPnl(pos, null);
  assert.equal(fromMark.price, 80800);
  assert.ok(Math.abs(fromMark.pnl - 8) < 1e-9);
  assert.ok(Math.abs(fromMark.pct - 1) < 1e-9);

  const noPrice = calcPositionPnl({ inst_id: 'BTC-USDT-SWAP', side: 'long', qty: 0.01, avg_px: 80000, mark_px: null }, undefined);
  assert.deepEqual(noPrice, { price: null, pnl: null, pct: null });

  const noQty = calcPositionPnl({ inst_id: 'BTC-USDT-SWAP', side: 'long', qty: null, avg_px: 80000, mark_px: 80800 }, 81000);
  assert.deepEqual(noQty, { price: 81000, pnl: null, pct: null });
});

test('resolvePositionPrice prefers livePrice > quotes > tickers > mark_px', () => {
  const pos = { inst_id: 'BTC-USDT-SWAP', mark_px: 90000 };
  const quotes = new Map([[positionWatchKey('BTC-USDT-SWAP'), { price: 90100 }]]);
  const tickers = new Map([['BTC-USDT-SWAP', 90200]]);

  assert.equal(resolvePositionPrice(pos, { quotes, tickers, livePrice: 90300, liveInstId: 'BTC-USDT-SWAP' }), 90300);
  assert.equal(resolvePositionPrice(pos, { quotes, tickers, livePrice: 90300, liveInstId: 'ETH-USDT-SWAP' }), 90100);
  assert.equal(resolvePositionPrice(pos, { quotes: new Map(), tickers }), 90200);
  assert.equal(resolvePositionPrice(pos, { quotes: new Map(), tickers: new Map() }), 90000);
  assert.equal(resolvePositionPrice({ inst_id: 'BTC-USDT-SWAP', mark_px: null }, {}), null);
});

test('summarizePositions sums total PnL across priced rows and handles empty/missing', () => {
  const positions = [
    { inst_id: 'BTC-USDT-SWAP', side: 'long', qty: 0.01, avg_px: 90000, mark_px: 91000 }, // +10
    { inst_id: 'ETH-USDT-SWAP', side: 'short', qty: 1, avg_px: 3000, mark_px: 3050 },    // -50
    { inst_id: 'SOL-USDT-SWAP', side: 'long', qty: 2, avg_px: 200, mark_px: null },       // unpriced
  ];
  const quotes = new Map([[positionWatchKey('BTC-USDT-SWAP'), { price: 92000 }]]); // +20 for BTC
  const summary = summarizePositions(positions, { quotes });
  assert.equal(summary.pricedCount, 2);
  assert.ok(Math.abs(summary.total - (-30)) < 1e-9);
  assert.equal(summary.rows[2].pnl, null);

  assert.deepEqual(summarizePositions([], {}), { rows: [], total: 0, pricedCount: 0 });
  const allMissing = summarizePositions([{ inst_id: 'SOL-USDT-SWAP', side: 'long', qty: 1, avg_px: 200 }], {});
  assert.equal(allMissing.total, null);
  assert.equal(allMissing.pricedCount, 0);
});

test('formatting and missingQuoteInstIds helpers', () => {
  assert.equal(positionBase('BTC-USDT-SWAP'), 'BTC');
  assert.equal(positionBase('ETHUSDT'), 'ETH');
  assert.equal(formatSignedUsdt(12.345), '+12.35');
  assert.equal(formatSignedUsdt(-0.001), '0.00');
  assert.equal(formatSignedUsdt(-5.2), '-5.20');
  assert.equal(formatSignedUsdt(null), '—');
  assert.equal(formatSignedPct(1.234), '+1.23%');
  assert.equal(formatSignedPct(-2.5), '-2.50%');
  assert.equal(formatSignedPct(undefined), '—');
  assert.equal(formatQty(0.015), '0.015');
  assert.equal(formatQty(null), '—');

  const quotes = new Map([[positionWatchKey('BTC-USDT-SWAP'), { price: 91000 }]]);
  assert.deepEqual(
    missingQuoteInstIds([{ inst_id: 'BTC-USDT-SWAP' }, { inst_id: 'ETH-USDT-SWAP' }], quotes),
    ['ETH-USDT-SWAP'],
  );
});
