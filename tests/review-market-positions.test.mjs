import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  POSITIONS_POLL_MS,
  POSITIONS_STALE_MS,
  aggregatePositions,
  calcPositionPnl,
  createFillRefreshCoalescer,
  formatBeijingTime,
  formatPositionsUpdatedText,
  formatQty,
  formatSignedPct,
  formatSignedUsdt,
  formatSignedPrice,
  readPnlMode,
  isQuoteFresh,
  mergeDeepcoinSubscriptionSymbols,
  missingQuoteInstIds,
  positionBase,
  positionWatchKey,
  positionsNeedingTickerFallback,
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
  assert.deepEqual(noPrice, { price: null, pnl: null, pct: null, diff: null });

  const noQty = calcPositionPnl({ inst_id: 'BTC-USDT-SWAP', side: 'long', qty: null, avg_px: 80000, mark_px: 80800 }, 81000);
  assert.deepEqual(noQty, { price: 81000, pnl: null, pct: null, diff: null });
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

  assert.deepEqual(summarizePositions([], {}), { rows: [], total: 0, pricedCount: 0, avgDiff: null });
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
  assert.equal(POSITIONS_POLL_MS, 20000);
});

// Regression (T-positions-stale-ms): the stale threshold used to be a hardcoded 15 s from the 3 s polling era, so with
// the 20 s plain poll the buttons greyed out for ~5 s on every cycle. It must stay above two missed polls.
test('POSITIONS_STALE_MS allows at least two missed polls and is derived from POSITIONS_POLL_MS', () => {
  assert.equal(POSITIONS_STALE_MS, POSITIONS_POLL_MS * 2 + 5000);
  assert.ok(POSITIONS_STALE_MS >= POSITIONS_POLL_MS * 2, 'stale threshold must cover two missed polls');
});

test('market.mjs gates the traded-symbol position count on POSITIONS_STALE_MS, not a hardcoded 15 s', () => {
  const source = readFileSync(new URL('../jesse/static/review/market.mjs', import.meta.url), 'utf8');
  assert.match(source, /POSITIONS_STALE_MS/);
  assert.match(
    source,
    /from '\.\/market-positions\.mjs\?v=[^']*'/,
    'market.mjs must import from the versioned market-positions module',
  );
  const fn = /function sameSymbolPositionCount\(\) \{[\s\S]*?\n\}/.exec(source)?.[0] ?? '';
  assert.ok(fn, 'sameSymbolPositionCount must exist');
  assert.ok(fn.includes('POSITIONS_STALE_MS'), 'the freshness gate must use POSITIONS_STALE_MS');
  assert.ok(!fn.includes('15000'), 'no hardcoded 15 s threshold may survive in the freshness gate');
});

test('mergeDeepcoinSubscriptionSymbols merges watchlist and positions and tracks additions/removals', () => {
  const base = ['BTC-USDT-SWAP', 'SOL-USDT-SWAP'];
  const withPositions = mergeDeepcoinSubscriptionSymbols(base, [
    { inst_id: 'eth-usdt-swap' },
    { inst_id: 'BTC-USDT-SWAP' },
  ]);
  assert.deepEqual(withPositions, ['BTC-USDT-SWAP', 'ETH-USDT-SWAP', 'SOL-USDT-SWAP']);

  const afterClose = mergeDeepcoinSubscriptionSymbols(base, []);
  assert.deepEqual(afterClose, ['BTC-USDT-SWAP', 'SOL-USDT-SWAP']);
});

test('15s stale WS fallback and price priority when WS disconnects or stalls', () => {
  const now = 1_000_000;
  const freshQuote = { price: 90100, updatedAt: now - 5_000 };
  const staleQuote = { price: 90100, updatedAt: now - 16_000 };
  const quotes = new Map([
    [positionWatchKey('BTC-USDT-SWAP'), freshQuote],
    [positionWatchKey('ETH-USDT-SWAP'), staleQuote],
  ]);
  const positions = [
    { inst_id: 'BTC-USDT-SWAP', mark_px: 90000 },
    { inst_id: 'ETH-USDT-SWAP', mark_px: 3000 },
    { inst_id: 'SOL-USDT-SWAP', mark_px: 200 },
  ];

  assert.equal(isQuoteFresh(freshQuote, { wsConnected: true, now }), true);
  assert.equal(isQuoteFresh(staleQuote, { wsConnected: true, now }), false);
  assert.equal(isQuoteFresh(freshQuote, { wsConnected: false, now }), false);

  assert.deepEqual(
    positionsNeedingTickerFallback(positions, quotes, { wsConnected: true, now }),
    ['ETH-USDT-SWAP', 'SOL-USDT-SWAP'],
  );
  assert.deepEqual(
    positionsNeedingTickerFallback(positions, quotes, { wsConnected: false, now }),
    ['BTC-USDT-SWAP', 'ETH-USDT-SWAP', 'SOL-USDT-SWAP'],
  );

  const tickers = new Map([
    ['BTC-USDT-SWAP', 90200],
    ['ETH-USDT-SWAP', 3050],
  ]);
  // Connected + fresh WS beats REST ticker; stale WS (>15s) yields to REST ticker.
  assert.equal(resolvePositionPrice(positions[0], { quotes, tickers, wsConnected: true, now }), 90100);
  assert.equal(resolvePositionPrice(positions[1], { quotes, tickers, wsConnected: true, now }), 3050);
  // Disconnected WS yields to REST ticker even for BTC, and falls back to stale quote if REST has no entry.
  assert.equal(resolvePositionPrice(positions[0], { quotes, tickers, wsConnected: false, now }), 90200);
  assert.equal(resolvePositionPrice(positions[0], { quotes, tickers: new Map(), wsConnected: false, now }), 90100);
});

test('createFillRefreshCoalescer fires immediately then coalesces bursts within 500ms', () => {
  let calls = 0;
  let scheduled = [];
  let nextId = 1;
  const setTimer = (fn, ms) => {
    const id = nextId++;
    scheduled.push({ id, fn, ms, cleared: false });
    return id;
  };
  const clearTimer = id => {
    const item = scheduled.find(t => t.id === id);
    if (item) item.cleared = true;
  };

  const coalescer = createFillRefreshCoalescer(() => { calls += 1; }, { windowMs: 500, setTimer, clearTimer });
  coalescer.trigger();
  assert.equal(calls, 1);
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].ms, 500);

  // Three more fills inside the 500ms window should coalesce into one trailing call.
  coalescer.trigger();
  coalescer.trigger();
  coalescer.trigger();
  assert.equal(calls, 1);

  scheduled[0].fn();
  assert.equal(calls, 2);
  assert.equal(scheduled.length, 2);

  // No further triggers: second window expires quietly.
  scheduled[1].fn();
  assert.equal(calls, 2);

  // Cancel clears pending timer.
  coalescer.trigger();
  assert.equal(calls, 3);
  coalescer.cancel();
  assert.equal(scheduled[2].cleared, true);
});

test('formatBeijingTime and formatPositionsUpdatedText format UTC+8 HH:MM:SS and error state', () => {
  const utcMidnight = Date.UTC(2026, 10, 19, 0, 5, 9);
  assert.equal(formatBeijingTime(utcMidnight), '08:05:09');
  assert.equal(formatPositionsUpdatedText(utcMidnight, false), '更新于 08:05:09');
  assert.equal(formatPositionsUpdatedText(utcMidnight, true), '读取失败 · 沿用 08:05:09');
  assert.equal(formatPositionsUpdatedText(0, false), '');
  assert.equal(formatPositionsUpdatedText(0, true), '读取失败');
});

test('aggregatePositions sums coin quantity per coin and side, long first, ignoring unusable rows', () => {
  const rows = [
    { inst_id: 'BTC-USDT-SWAP', side: 'short', qty: 0.2 },
    { inst_id: 'BTC-USDT-SWAP', side: 'short', qty: 0.3 },
    { inst_id: 'ETH-USDT-SWAP', side: 'long', qty: 1.5 },
    { inst_id: 'BTC-USDT-SWAP', side: 'long', qty: 0.1 },
    { inst_id: 'BTC-USDT-SWAP', side: 'long', qty: 0.2 },
    { inst_id: 'BTC-USDT-SWAP', side: 'long', qty: null },
    { inst_id: 'SOL-USDT-SWAP', side: 'long', qty: 0 },
  ];
  assert.deepEqual(aggregatePositions(rows), [
    { base: 'BTC', side: 'long', qty: 0.3 },
    { base: 'BTC', side: 'short', qty: 0.5 },
    { base: 'ETH', side: 'long', qty: 1.5 },
  ]);
  assert.deepEqual(aggregatePositions([]), []);
  assert.deepEqual(aggregatePositions(undefined), []);
});

test('价差 mode: per-position price difference, direction-adjusted, and a quantity-weighted average for one coin', () => {
  // The owner's example: BTC at 60163, long bought at 60130 -> +33, whatever the size.
  const small = calcPositionPnl({ side: 'long', qty: 0.02, avg_px: 60130 }, 60163);
  const big = calcPositionPnl({ side: 'long', qty: 0.5, avg_px: 60130 }, 60163);
  assert.equal(small.diff, 33);
  assert.equal(big.diff, 33);
  assert.equal(calcPositionPnl({ side: 'short', qty: 0.1, avg_px: 60200 }, 60163).diff, 37);

  const quotes = new Map([[positionWatchKey('BTC-USDT-SWAP'), { price: 60163 }]]);
  const sameCoin = summarizePositions([
    { inst_id: 'BTC-USDT-SWAP', side: 'long', qty: 0.1, avg_px: 60130 },  // +33
    { inst_id: 'BTC-USDT-SWAP', side: 'long', qty: 0.3, avg_px: 60150 },  // +13
  ], { quotes });
  assert.ok(Math.abs(sameCoin.avgDiff - 18) < 1e-9); // (33*0.1 + 13*0.3) / 0.4
  // Different coins cannot be averaged.
  const mixed = summarizePositions([
    { inst_id: 'BTC-USDT-SWAP', side: 'long', qty: 0.1, avg_px: 60130 },
    { inst_id: 'ETH-USDT-SWAP', side: 'long', qty: 1, avg_px: 1600, mark_px: 1700 },
  ], { quotes });
  assert.equal(mixed.avgDiff, null);
});

test('formatSignedPrice and readPnlMode', () => {
  assert.equal(formatSignedPrice(33), '+33');
  assert.equal(formatSignedPrice(-0.5), '-0.5');
  assert.equal(formatSignedPrice(12.345), '+12.35');
  assert.equal(formatSignedPrice(0.001), '0');
  assert.equal(formatSignedPrice(null), '—');
  assert.equal(readPnlMode({ getItem: () => 'diff' }), 'diff');
  assert.equal(readPnlMode({ getItem: () => 'junk' }), 'usdt');
  assert.equal(readPnlMode({ getItem: () => { throw new Error('blocked'); } }), 'usdt');
  assert.equal(readPnlMode(null), 'usdt');
});
