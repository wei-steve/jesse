import test from 'node:test';
import assert from 'node:assert/strict';
import { klinesUrl, endTimeBefore, parseKlines, mergeCandles, parseMiniTicker,
  miniTickerStreamUrl, restoreWatchlist, addToWatchlist, removeFromWatchlist, moveWatchItem, restoreTimeframes,
  orderTimeframes, shiftLogical, spotKlinesUrl, klinesUrlFor, okxCandlesUrl, tickersUrlFor, watchItem, watchKey,
  withDefaultYields, restoreSelection, defaultSymbolFor, restoreAsideCollapsed, restoreAsideTab, restoreListMarket, parseOkxCandles,
  aggregateAnswer, closedCorrection, tickerRows, proxyTickerRows, orderProducts, filterProducts, pageSizeOf, sameWatchItem, OKX_LIMIT,
  OKX_HISTORY_LIMIT, cnbcChartUrl, cnbcQuoteUrl, MARKET_TIMEFRAMES, minutesOf, synthesizeBeijingDailyFrom8h,
  PRODUCT_PAGE, DEFAULT_WATCHLIST, DEFAULT_TIMEFRAMES, KLINE_LIMIT, MAX_BARS, MAX_WATCHLIST, MARKET_KEYS,
  THEME_MODES, DEFAULT_THEME, restoreTheme, resolveTheme, nextTheme,
  BREAKOUT_DAYS, breakoutStatus, isBreakoutWatched } from
  '../jesse/static/review/market-data.mjs';
import { DEFAULT_YIELD_SYMBOLS, normalizeSymbol } from '../jesse/static/review/market-sources.mjs';
import { chartHeightOf, CHART_HEIGHTS, DEFAULT_CHART_HEIGHT, CHART_HEIGHT_KEY } from '../jesse/static/review/finder-data.mjs';

// --- Symbol normalization -----------------------------------------------------------------------------------------

test('a symbol typed any sensible way becomes the exchange pair', () => {
  for (const typed of ['btc', 'BTC', 'BTCUSDT', 'btcusdt', 'BTC-USDT', 'btc/usdt', ' btc_usdt ', 'Btc-Usdt']) {
    assert.equal(normalizeSymbol(typed), 'BTCUSDT', typed);
  }
  // A base alone gets the quote currency; digits are part of real base names.
  assert.equal(normalizeSymbol('1000pepe'), '1000PEPEUSDT');
  assert.equal(normalizeSymbol('ETH-USDT'), 'ETHUSDT');
});

test('what cannot be a USDT perpetual gives an empty symbol', () => {
  for (const typed of ['', '   ', null, undefined, 'usdt', '-', '///', 'a']) {
    assert.equal(normalizeSymbol(typed), '', String(typed));
  }
});

// --- Request URLs -------------------------------------------------------------------------------------------------

test('the klines URL carries the pair, the Binance interval and the page size', () => {
  assert.equal(klinesUrl('BTCUSDT', '15m'),
    'https://fapi.binance.com/fapi/v1/klines?symbol=BTCUSDT&interval=15m&limit=1000');
  assert.equal(klinesUrl('btc', '1h', { limit: 500 }),
    'https://fapi.binance.com/fapi/v1/klines?symbol=BTCUSDT&interval=1h&limit=500');
  // Binance writes the daily interval in lower case; the finder / review label is 1D.
  assert.equal(klinesUrl('BTC-USDT', '1D'), 'https://fapi.binance.com/fapi/v1/klines?symbol=BTCUSDT&interval=1d&limit=1000');
  assert.equal(KLINE_LIMIT, 1000);
});

test('the spot market asks the spot host, and the proxied sources have no exchange URL at all', () => {
  assert.equal(spotKlinesUrl('BTCUSDT', '15m'),
    'https://api.binance.com/api/v3/klines?symbol=BTCUSDT&interval=15m&limit=1000');
  assert.equal(klinesUrlFor('binance', 'spot', 'eth-usdt', '1h', { limit: 500 }),
    'https://api.binance.com/api/v3/klines?symbol=ETHUSDT&interval=1h&limit=500');
  assert.equal(klinesUrlFor('binance', 'swap', 'BTCUSDT', '4h'), klinesUrl('BTCUSDT', '4h'));
  // The rest of a page request is the same on both markets, `endTime` included.
  assert.ok(klinesUrlFor('binance', 'spot', 'BTCUSDT', '1h', { endTime: 1763199959999 }).endsWith('&endTime=1763199959999'));
  // The yields are read from CNBC now, Deepcoin from Jesse; OKX is its own envelope (below).
  assert.equal(klinesUrlFor('us-yields', null, 'US10Y', '1h'), null);
  assert.equal(klinesUrlFor('deepcoin', 'swap', 'BTC-USDT-SWAP', '1h'), null);
});

test('the OKX candles URL uses the venue bar spelling and pages history by `after`', () => {
  assert.equal(okxCandlesUrl('BTC-USDT-SWAP', '15m'),
    'https://www.okx.com/api/v5/market/candles?instId=BTC-USDT-SWAP&bar=15m&limit=300');
  // 1h -> 1H and 1D -> 1D (UTC+8 midnight / 16:00 UTC).
  assert.equal(okxCandlesUrl('BTC-USDT', '1h'),
    'https://www.okx.com/api/v5/market/candles?instId=BTC-USDT&bar=1H&limit=300');
  assert.equal(okxCandlesUrl('BTC-USDT', '1D'),
    'https://www.okx.com/api/v5/market/candles?instId=BTC-USDT&bar=1D&limit=300');
  // An older page comes from history-candles, which is capped at 100 rows and takes the open time in milliseconds.
  assert.equal(okxCandlesUrl('BTC-USDT-SWAP', '15m', { limit: 300, before: 1763199960 }),
    'https://www.okx.com/api/v5/market/history-candles?instId=BTC-USDT-SWAP&bar=15m&limit=100&after=1763199960000');
  assert.equal(OKX_LIMIT, 300);
  assert.equal(OKX_HISTORY_LIMIT, 100);
  assert.equal(pageSizeOf('binance'), 1000);
  assert.equal(pageSizeOf('okx'), 300);
});

test('the product list asks each venue for the tickers of the market on screen', () => {
  assert.equal(tickersUrlFor('binance', 'swap'), 'https://fapi.binance.com/fapi/v1/ticker/24hr');
  assert.equal(tickersUrlFor('binance', 'spot'), 'https://api.binance.com/api/v3/ticker/24hr');
  assert.equal(tickersUrlFor('okx', 'swap'), 'https://www.okx.com/api/v5/market/tickers?instType=SWAP');
  assert.equal(tickersUrlFor('okx', 'spot'), 'https://www.okx.com/api/v5/market/tickers?instType=SPOT');
  // Deepcoin goes through Jesse's proxy (and the yields have no product list of their own).
  assert.equal(tickersUrlFor('deepcoin', 'swap'), null);
  assert.equal(tickersUrlFor('us-yields', null), null);
});

test('the treasury yields ask CNBC for its chart ranges and all their quotes at once', () => {
  // The chart endpoint takes the range in the path and CNBC's own symbol (`US2Y`, not US02Y).
  assert.equal(cnbcChartUrl('US2Y', '1D'), 'https://ts-api.cnbc.com/harmony/app/charts/1D.json?symbol=US2Y');
  assert.equal(cnbcChartUrl('US3M', '6M'), 'https://ts-api.cnbc.com/harmony/app/charts/6M.json?symbol=US3M');
  assert.ok(cnbcChartUrl('US10Y', '5D').endsWith('/5D.json?symbol=US10Y'));
  // One quote request for the whole list: the codes are joined with `|` (percent-encoded).
  const quoteUrl = cnbcQuoteUrl(['US2Y', 'US10Y', 'US20Y']);
  assert.ok(quoteUrl.startsWith('https://quote.cnbc.com/quote-html-webservice/restQuote/symbolType/symbol?symbols=US2Y%7CUS10Y%7CUS20Y&'));
  for (const part of ['requestMethod=itv', 'noform=1', 'partnerId=2', 'fund=1', 'exthrs=1', 'output=json']) {
    assert.ok(quoteUrl.includes(part), part);
  }
  // Nothing to quote asks for nothing.
  assert.equal(cnbcQuoteUrl([]), null);
  assert.equal(cnbcQuoteUrl(['', null]), null);
  assert.equal(cnbcQuoteUrl(null), null);
});

test('the page before the oldest bar ends one millisecond before it', () => {
  const earliest = 1763199960; // 2026-11-15 08:26:00 UTC
  assert.equal(endTimeBefore(earliest), 1763199959999);
  // The REST filter is inclusive: asking for exactly that open time would return the bar we already have again.
  assert.ok(klinesUrl('BTCUSDT', '4h', { endTime: endTimeBefore(earliest) }).endsWith('&endTime=1763199959999'));
  assert.ok(!klinesUrl('BTCUSDT', '4h').includes('endTime'));
});

// --- REST rows -> candles -----------------------------------------------------------------------------------------

// Binance's row: open time (ms), OHLCV as strings, close time (ms), then fields this page ignores.
const row = (openTime, [o, h, l, c], v = '12.5', closeTime = openTime + 899999) =>
  [openTime, String(o), String(h), String(l), String(c), String(v), closeTime, '0', 40, '0', '0', '0'];
const NOW = 1763201000000; // 2026-11-15 08:43:20 UTC

test('a REST row becomes a candle in UTC seconds', () => {
  const rows = [row(1763199900000, [64000.1, 64020, 63999.9, 64010.5])];
  const { closed, forming } = parseKlines(rows, NOW);
  assert.deepEqual(closed, [{ time: 1763199900, open: 64000.1, high: 64020, low: 63999.9, close: 64010.5, volume: 12.5 }]);
  assert.equal(forming, null);
});

test('the bar the exchange is still building is split off, not counted as closed', () => {
  const rows = [row(1763199900000, [64000.1, 64020, 63999.9, 64010.5]),
    row(1763200800000, [64010.5, 64030, 64005, 64022], '3.25', 1763201699999)];
  const { closed, forming } = parseKlines(rows, NOW);
  assert.equal(closed.length, 1);
  assert.equal(closed[0].time, 1763199900);
  assert.deepEqual(forming, { time: 1763200800, open: 64010.5, high: 64030, low: 64005, close: 64022, volume: 3.25 });
  // Once its close time has passed, the same row is closed data.
  assert.equal(parseKlines(rows, 1763201700000).forming, null);
  assert.equal(parseKlines(rows, 1763201700000).closed.length, 2);
});

test('rows that are not a sane bar are dropped instead of drawn', () => {
  const rows = [row(1763189100000, [64000.1, 64020, 63999.9, 64010.5]),
    null, [], [1, 2, 3],
    [1763188200000, 'x', '1', '1', '1', '1', 1763189099999],
    row(1763190000000, [64010, 64000, 64020, 64005]), // high below the open
    row(1763190900000, [64010, 64020, 64005, 64015], '-2')];
  const { closed } = parseKlines(rows, NOW);
  assert.deepEqual(closed.map(candle => candle.time), [1763189100, 1763190900]);
  assert.equal(closed[1].volume, 0, 'a negative volume is written as 0, not as a made-up number');
  assert.deepEqual(parseKlines(null, NOW), { closed: [], forming: null });
});

// OKX's row: [ts, o, h, l, c, vol, volCcy, volCcyQuote, confirm].
const okxRow = (openTime, [o, h, l, c], confirm = '1', v = '10') =>
  [String(openTime), String(o), String(h), String(l), String(c), v, '1', '1', confirm];

test('OKX\'s newest-first answer is reversed and its unconfirmed bar is the forming one', () => {
  // 15m bars: 06:00 (confirmed) and 06:15 (still forming).
  const closedRow = okxRow(1763195400000, [64000, 64020, 63990, 64010]);
  const formingRow = okxRow(1763196300000, [64010, 64030, 64005, 64022], '0', '3.5');
  const answer = { code: '0', data: [formingRow, closedRow] };
  const { closed, forming } = parseOkxCandles(answer);
  assert.deepEqual(closed, [{ time: 1763195400, open: 64000, high: 64020, low: 63990, close: 64010, volume: 10 }]);
  assert.deepEqual(forming, { time: 1763196300, open: 64010, high: 64030, low: 64005, close: 64022, volume: 3.5 });
  // The same rows once the newest one is confirmed: both are closed data, nothing is forming.
  const done = parseOkxCandles({ code: '0', data: [okxRow(1763196300000, [64010, 64030, 64005, 64022]),
    closedRow] });
  assert.deepEqual(done.closed.map(candle => candle.time), [1763195400, 1763196300]);
  assert.equal(done.forming, null);
});

test('an OKX error answer or a broken row draws nothing', () => {
  assert.deepEqual(parseOkxCandles({ code: '51000', msg: 'Parameter bar error', data: [] }), { closed: [], forming: null });
  for (const broken of [null, {}, { data: null }, { code: '0', data: [{}] }, { code: '0', data: [['x']] },
    { code: '0', data: [okxRow(0, [1, 1, 1, 1])] }, { code: '0', data: [okxRow(1763195400000, [10, 1, 1, 1])] }]) {
    assert.deepEqual(parseOkxCandles(broken), { closed: [], forming: null }, JSON.stringify(broken));
  }
});

test('a bucketed Deepcoin 3m panel keeps the half-built bucket as the forming bar', () => {
  // 1m bars 06:00 … 06:04, plus the 1m bar the venue is still building at 06:05: the 06:03 bucket (three minutes) is
  // the forming 3m bar and everything before it is closed.
  const bars = [0, 60, 120, 180, 240].map(offset => ({ time: 1763195400 + offset, open: 64000 + offset, high: 64010 + offset,
    low: 63990 + offset, close: 64005 + offset, volume: 1 }));
  const forming = { time: 1763195400 + 300, open: 64300, high: 64310, low: 64290, close: 64305, volume: 1 };
  const answer = aggregateAnswer(bars, forming, 3);
  assert.deepEqual(answer.closed.map(bar => bar.time), [1763195400]);
  // The forming bucket holds its two closed 1m bars and the bar still being built: open of the first, close of the
  // last, the extremes of all three.
  assert.deepEqual(answer.forming, { time: 1763195580, open: 64180, high: 64310, low: 64170, close: 64305, volume: 3 });
  // Without a forming bar nothing is half-built: the last full bucket is closed data.
  const plain = aggregateAnswer(bars, null, 3);
  assert.deepEqual(plain.closed.map(bar => bar.time), [1763195400, 1763195580]);
  assert.equal(plain.forming, null);
  // minutes = 1 is a pass-through (the venue had the bar already).
  assert.deepEqual(aggregateAnswer(bars, forming, 1), { closed: bars, forming });
});

// --- Merging pages ------------------------------------------------------------------------------------------------

const candle = (time, close) => ({ time, open: close, high: close, low: close, close, volume: 1 });

test('history pages and the newest bars merge into one sorted, duplicate-free series', () => {
  const older = [candle(300, 3), candle(100, 1), candle(200, 2)];
  const newer = [candle(200, 22), candle(400, 4), candle(400, 44)];
  assert.deepEqual(mergeCandles(older, newer).map(c => [c.time, c.close]),
    [[100, 1], [200, 22], [300, 3], [400, 44]]);
  // The same bar from both pages keeps the later (fresher) copy.
  assert.deepEqual(mergeCandles(newer, older).find(c => c.time === 200), candle(200, 2));
  assert.deepEqual(mergeCandles(), []);
});

// --- Product list -------------------------------------------------------------------------------------------------

const BINANCE_TICKERS = [
  { symbol: 'BTCUSDT', lastPrice: '64100.0', openPrice: '63000.0', quoteVolume: '9000' },
  { symbol: 'ETHUSDT', lastPrice: '2000', openPrice: '2500', quoteVolume: '90000' },
  { symbol: 'BTCUSDC', lastPrice: '64100', openPrice: '63000', quoteVolume: '999999' },
  { symbol: 'ETHBTC', lastPrice: '0.03', openPrice: '0.04', quoteVolume: '500000' },
  { symbol: 'SOLUSDT', lastPrice: '0', openPrice: '1', quoteVolume: '1' },
  null,
];

test('Binance\'s ticker array becomes the product list: USDT only, biggest turnover first', () => {
  const rows = tickerRows('binance', 'swap', BINANCE_TICKERS);
  assert.deepEqual(rows.map(row => row.symbol), ['ETHUSDT', 'BTCUSDT']);
  assert.equal(rows[1].last, 64100);
  assert.ok(Math.abs(rows[1].change - (64100 - 63000) / 63000) < 1e-9);
  assert.equal(rows[1].quoteVolume, 9000);
  // Anything not an array (an error object, null) is an empty list.
  for (const broken of [null, {}, 'x']) assert.deepEqual(tickerRows('binance', 'swap', broken), []);
});

test('OKX / Deepcoin tickers are filtered by market and carry volCcy24h as the turnover', () => {
  const payload = { code: '0', data: [
    { instId: 'BTC-USDT-SWAP', last: '64100', open24h: '63000', volCcy24h: '500' },
    { instId: 'ETH-USDT-SWAP', last: '2000', open24h: '2500', volCcy24h: '900' },
    { instId: 'BTC-USDT', last: '64100', open24h: '63000', volCcy24h: '100000' },
    { instId: 'BTC-USD-SWAP', last: '64100', open24h: '63000', volCcy24h: '1' },
    { instId: 'BTC-USDC-SWAP', last: '64100', open24h: '63000', volCcy24h: '2' },
    { instId: 'ETH-USDT-SWAP', last: '0', open24h: '1', volCcy24h: '3' },
  ] };
  const swap = tickerRows('okx', 'swap', payload);
  assert.deepEqual(swap.map(row => row.symbol), ['ETH-USDT-SWAP', 'BTC-USDT-SWAP']);
  assert.ok(Math.abs(swap[0].change + 0.2) < 1e-9, '2000 from an open of 2500 is -20%');
  const spot = tickerRows('deepcoin', 'spot', payload);
  assert.deepEqual(spot.map(row => row.symbol), ['BTC-USDT']);
  // Deepcoin's answer goes through Jesse, which already sends the row shape the list draws.
  assert.deepEqual(proxyTickerRows({ tickers: [
    { symbol: 'BTC-USDT-SWAP', last: 64100, open24h: 63000, quoteVolume24h: 500 },
    { symbol: 'ETH-USDT-SWAP', last: 2000, open24h: 2500, quoteVolume24h: 900 },
  ] }).map(row => row.symbol), ['ETH-USDT-SWAP', 'BTC-USDT-SWAP']);
  assert.deepEqual(proxyTickerRows(null), []);
});

test('the list is ordered by turnover and searched over the whole list', () => {
  const rows = orderProducts([
    { symbol: 'AAAUSDT', quoteVolume: 10 }, { symbol: 'BTCUSDT', quoteVolume: 30 }, { symbol: 'ETHUSDT', quoteVolume: 30 }]);
  assert.deepEqual(rows.map(row => row.symbol), ['BTCUSDT', 'ETHUSDT', 'AAAUSDT']);
  const list = [{ symbol: 'SOLUSDT' }, { symbol: 'SOL-USDT-SWAP' }, { symbol: 'BTCUSDT' }, { symbol: 'SOLA-USDT' }];
  // `sol` finds the rows whose name contains it, whatever the spelling; a dash / space is not significant.
  assert.deepEqual(filterProducts(list, 'sol').map(row => row.symbol), ['SOLUSDT', 'SOL-USDT-SWAP', 'SOLA-USDT']);
  assert.deepEqual(filterProducts(list, 'sol-usdt').map(row => row.symbol), ['SOLUSDT', 'SOL-USDT-SWAP']);
  assert.deepEqual(filterProducts(list, 'bTc').map(row => row.symbol), ['BTCUSDT']);
  assert.equal(filterProducts(list, '  ').length, list.length, 'an empty query keeps the whole list');
  assert.deepEqual(filterProducts(null, 'sol'), []);
  assert.equal(PRODUCT_PAGE, 200);
});

// --- Watchlist quotes ---------------------------------------------------------------------------------------------

test('a miniTicker message gives the last price and the 24-hour change', () => {
  const message = { stream: 'btcusdt@miniTicker',
    data: { e: '24hrMiniTicker', s: 'BTCUSDT', c: '64100.0', o: '63000.0', h: '64300', l: '62900', v: '1234' } };
  const quote = parseMiniTicker(message);
  assert.deepEqual(quote, { symbol: 'BTCUSDT', price: 64100, change: (64100 - 63000) / 63000 });
  assert.ok(quote.change > 0);
  // A fall is a negative change; the plain (unwrapped) event works the same way.
  assert.deepEqual(parseMiniTicker({ e: '24hrMiniTicker', s: 'ETHUSDT', c: '2000', o: '2500' }),
    { symbol: 'ETHUSDT', price: 2000, change: -0.2 });
  // No open price means no change, never a divide by zero.
  assert.equal(parseMiniTicker({ s: 'SOLUSDT', c: '150', o: '0' }).change, null);
  for (const bad of [null, {}, { s: 'BTCUSDT', c: '0' }, { s: 'BTCUSDT', c: 'abc', o: '1' }, { c: '10', o: '9' }]) {
    assert.equal(parseMiniTicker(bad), null);
  }
});

test('one combined stream for the whole watchlist', () => {
  assert.equal(miniTickerStreamUrl(['BTCUSDT', 'ethusdt', 'BTC-USDT']),
    'wss://fstream.binance.com/market/stream?streams=btcusdt@miniTicker/ethusdt@miniTicker');
  assert.equal(miniTickerStreamUrl([]), null);
  assert.equal(miniTickerStreamUrl(['---']), null);
});

// --- Saved choices ------------------------------------------------------------------------------------------------

test('a watchlist row keeps its source and market, and the old shapes migrate', () => {
  assert.deepEqual(watchItem({ source: 'binance', market: 'spot', symbol: 'btc' }),
    { source: 'binance', market: 'spot', symbol: 'BTCUSDT' });
  assert.deepEqual(watchItem({ source: 'okx', market: 'swap', symbol: 'btc-usdt' }),
    { source: 'okx', market: 'swap', symbol: 'BTC-USDT-SWAP' });
  assert.deepEqual(watchItem({ source: 'deepcoin', market: 'spot', symbol: 'BTC-USDT-SWAP' }),
    { source: 'deepcoin', market: 'spot', symbol: 'BTC-USDT' });
  assert.deepEqual(watchItem({ source: 'us-yields', symbol: 'us10y' }),
    { source: 'us-yields', market: null, symbol: 'US10Y' });
  // Pre-T-54 rows named the venue; a row without a market takes the source's first.
  assert.deepEqual(watchItem({ source: 'binance-perp', symbol: 'ETHUSDT' }),
    { source: 'binance', market: 'swap', symbol: 'ETHUSDT' });
  assert.deepEqual(watchItem({ source: 'binance-spot', symbol: 'ETHUSDT' }),
    { source: 'binance', market: 'spot', symbol: 'ETHUSDT' });
  assert.deepEqual(watchItem({ source: 'okx', symbol: 'BTC-USDT-SWAP' }),
    { source: 'okx', market: 'swap', symbol: 'BTC-USDT-SWAP' });
  // A bare string is the pre-T-53 format: one source, Binance perpetual.
  assert.deepEqual(watchItem('btc'), { source: 'binance', market: 'swap', symbol: 'BTCUSDT' });
  for (const broken of [null, 42, {}, { source: 'nonsense', symbol: 'BTCUSDT' }, { source: 'okx', symbol: '---' },
    { source: 'us-yields', symbol: 'US07Y' }]) {
    assert.equal(watchItem(broken), null, JSON.stringify(broken));
  }
  assert.equal(sameWatchItem(watchItem({ source: 'binance-spot', symbol: 'btc' }),
    { source: 'binance', market: 'spot', symbol: 'BTCUSDT' }), true);
});

test('the watchlist survives a reload, and a broken value falls back to the default list', () => {
  // Strings are the pre-T-53 format (one source existed then): they migrate to Binance perpetual futures.
  assert.deepEqual(restoreWatchlist(JSON.stringify(['btc', 'ETH-USDT'])),
    [{ source: 'binance', market: 'swap', symbol: 'BTCUSDT' }, { source: 'binance', market: 'swap', symbol: 'ETHUSDT' }]);
  for (const broken of [null, undefined, '', 'not json', '{}', '[]', '["", null]']) {
    assert.deepEqual(restoreWatchlist(broken), DEFAULT_WATCHLIST, String(broken));
  }
  assert.deepEqual(DEFAULT_WATCHLIST.slice(0, 3), [{ source: 'binance', market: 'swap', symbol: 'BTCUSDT' },
    { source: 'binance', market: 'swap', symbol: 'ETHUSDT' }, { source: 'binance', market: 'swap', symbol: 'SOLUSDT' }]);
  // Duplicates and junk collapse, and the list stays bounded. The same pair on another market / venue is another row.
  assert.deepEqual(restoreWatchlist(JSON.stringify(['BTCUSDT', 'BTCUSDT', 'x!', 'SOLUSDT'])),
    [{ source: 'binance', market: 'swap', symbol: 'BTCUSDT' }, { source: 'binance', market: 'swap', symbol: 'SOLUSDT' }]);
  assert.deepEqual(restoreWatchlist(JSON.stringify([
    { source: 'binance-perp', symbol: 'btc' }, { source: 'binance-spot', symbol: 'BTCUSDT' },
    { source: 'okx', market: 'swap', symbol: 'BTC-USDT-SWAP' }, { source: 'us-yields', symbol: 'us10y' },
    { source: 'nonsense', symbol: 'BTCUSDT' }, { source: 'us-yields', symbol: 'US07Y' }, null, 42])),
  [{ source: 'binance', market: 'swap', symbol: 'BTCUSDT' }, { source: 'binance', market: 'spot', symbol: 'BTCUSDT' },
    { source: 'okx', market: 'swap', symbol: 'BTC-USDT-SWAP' }, { source: 'us-yields', market: null, symbol: 'US10Y' }]);
  const many = Array.from({ length: MAX_WATCHLIST + 5 }, (_, i) => `C${String(i).padStart(2, '0')}`);
  assert.equal(restoreWatchlist(JSON.stringify(many)).length, MAX_WATCHLIST);
});

test('adding and removing rows keeps the list clean and each row keeps its source and market', () => {
  const list = [{ source: 'binance', market: 'swap', symbol: 'BTCUSDT' }];
  assert.deepEqual(addToWatchlist(list, 'eth-usdt'),
    [{ source: 'binance', market: 'swap', symbol: 'BTCUSDT' }, { source: 'binance', market: 'swap', symbol: 'ETHUSDT' }]);
  assert.deepEqual(addToWatchlist(list, 'BTCUSDT'), list, 'no duplicates');
  assert.deepEqual(addToWatchlist(list, '???'), list, 'nothing to add');
  // The same pair on spot is another row, and clicking it must not touch the perpetual one. This is also what the
  // product list's ☆ does: one click adds that row, the next removes exactly it.
  assert.deepEqual(addToWatchlist(list, { source: 'binance', market: 'spot', symbol: 'btc' }),
    [...list, { source: 'binance', market: 'spot', symbol: 'BTCUSDT' }]);
  const both = [{ source: 'binance', market: 'swap', symbol: 'BTCUSDT' },
    { source: 'binance', market: 'spot', symbol: 'BTCUSDT' }];
  assert.deepEqual(removeFromWatchlist(both, { source: 'binance', market: 'spot', symbol: 'BTCUSDT' }),
    [{ source: 'binance', market: 'swap', symbol: 'BTCUSDT' }]);
  assert.deepEqual(removeFromWatchlist([{ source: 'binance', market: 'swap', symbol: 'BTCUSDT' }], 'ETHUSDT'),
    [{ source: 'binance', market: 'swap', symbol: 'BTCUSDT' }]);
  assert.deepEqual(addToWatchlist([], 'sol'), [{ source: 'binance', market: 'swap', symbol: 'SOLUSDT' }]);
  // An OKX row is added with the instId of the market it came from, a yield row with its code.
  assert.deepEqual(addToWatchlist([], { source: 'okx', market: 'spot', symbol: 'sol' }),
    [{ source: 'okx', market: 'spot', symbol: 'SOL-USDT' }]);
  assert.deepEqual(addToWatchlist([], { source: 'us-yields', symbol: '10y' }),
    [{ source: 'us-yields', market: null, symbol: 'US10Y' }]);
});

test('the four default yields are seeded once and never resurrected', () => {
  const list = withDefaultYields(DEFAULT_WATCHLIST);
  assert.deepEqual(list.slice(-4), DEFAULT_YIELD_SYMBOLS.map(symbol => ({ source: 'us-yields', market: null, symbol })));
  assert.equal(list.length, DEFAULT_WATCHLIST.length + 4);
  // Already there: the list is unchanged (so the page can call this on every load without duplicating rows).
  assert.deepEqual(withDefaultYields(list), list);
  // Deleted by the owner: only the flag keeps them deleted, the list itself stays as it is.
  assert.deepEqual(withDefaultYields(removeFromWatchlist(list, { source: 'us-yields', symbol: 'US10Y' }))
    .filter(item => item.symbol === 'US10Y'), [{ source: 'us-yields', market: null, symbol: 'US10Y' }]);
});

test('the last chart restores as source + market + symbol, and the older shapes still open', () => {
  assert.deepEqual(restoreSelection(JSON.stringify({ source: 'okx', market: 'spot', symbol: 'ETH-USDT' })),
    { source: 'okx', market: 'spot', symbol: 'ETH-USDT' });
  assert.deepEqual(restoreSelection(JSON.stringify({ source: 'us-yields', symbol: 'US10Y' })),
    { source: 'us-yields', market: null, symbol: 'US10Y' });
  // The pre-T-53 value was the plain pair string, the pre-T-54 one named the venue.
  assert.deepEqual(restoreSelection('BTCUSDT'), { source: 'binance', market: 'swap', symbol: 'BTCUSDT' });
  assert.deepEqual(restoreSelection(JSON.stringify({ source: 'binance-spot', symbol: 'ETHUSDT' })),
    { source: 'binance', market: 'spot', symbol: 'ETHUSDT' });
  assert.deepEqual(restoreSelection(JSON.stringify('eth-usdt')), { source: 'binance', market: 'swap', symbol: 'ETHUSDT' });
  for (const broken of [null, '', '-', '{}', JSON.stringify({ source: 'nope', symbol: 'BTCUSDT' })]) {
    assert.deepEqual(restoreSelection(broken), { source: 'binance', market: 'swap', symbol: 'BTCUSDT' }, String(broken));
  }
  assert.equal(defaultSymbolFor('okx', 'swap'), 'BTC-USDT-SWAP');
  assert.equal(defaultSymbolFor('okx', 'spot'), 'BTC-USDT');
  assert.equal(defaultSymbolFor('us-yields'), 'US10Y');
  assert.equal(defaultSymbolFor('binance-spot', 'spot'), 'BTCUSDT');
});

test('the left column remembers which tab was open, whether it is collapsed, and the product list its market', () => {
  assert.equal(MARKET_KEYS.aside, 'jesse.market.asidetab.v1');
  assert.equal(MARKET_KEYS.asideCollapsed, 'jesse.market.asideCollapsed.v1');
  assert.equal(restoreAsideTab('products'), 'products');
  for (const broken of [null, '', 'watch', 'nonsense']) assert.equal(restoreAsideTab(broken), 'watch', String(broken));
  assert.equal(restoreAsideCollapsed('1'), true);
  assert.equal(restoreAsideCollapsed(' 1 '), true);
  for (const open of ['0', null, undefined, '', 'nonsense']) {
    assert.equal(restoreAsideCollapsed(open), false, String(open));
  }
  assert.equal(restoreListMarket('spot'), 'spot');
  assert.equal(restoreListMarket('swap'), 'swap');
  for (const broken of [null, '', 'nonsense']) assert.equal(restoreListMarket(broken), null, String(broken));
});

test('a quote stream is asked of the venue the row belongs to', () => {
  assert.equal(miniTickerStreamUrl(['BTCUSDT'], 'Binance Spot'),
    'wss://stream.binance.com:9443/stream?streams=btcusdt@miniTicker');
  assert.equal(miniTickerStreamUrl(['BTCUSDT'], 'Binance Perpetual Futures'),
    'wss://fstream.binance.com/market/stream?streams=btcusdt@miniTicker');
  assert.equal(miniTickerStreamUrl(['BTCUSDT'], 'Bybit'), null);
});

test('the checked timeframes survive a reload, in ascending order', () => {
  assert.deepEqual(MARKET_TIMEFRAMES.slice(-3), ['1D', '1W', '1M']);
  assert.equal(minutesOf('1W'), 10080);
  assert.equal(minutesOf('1M'), 0);
  assert.deepEqual(restoreTimeframes(JSON.stringify(['15m', '4h', '1D'])), ['15m', '4h', '1D']);
  assert.deepEqual(restoreTimeframes(JSON.stringify(['1M', '15m', '1W', '1D'])), ['15m', '1D', '1W', '1M']);
  assert.deepEqual(restoreTimeframes(JSON.stringify(['1h', 'nonsense', '1h', '5m'])), ['5m', '1h']);
  for (const broken of [null, '', 'oops', '{}', '[]', '["45m","3h"]']) {
    assert.deepEqual(restoreTimeframes(broken), DEFAULT_TIMEFRAMES, String(broken));
  }
  assert.deepEqual(DEFAULT_TIMEFRAMES, ['4h', '1h', '15m', '5m']);
  assert.deepEqual(orderTimeframes(['1M', '1D', '1m', '1W', '1h']), ['1m', '1h', '1D', '1W', '1M']);
});

test('a chart window moves right by the bars that were prepended', () => {
  assert.deepEqual(shiftLogical({ from: 50, to: 230 }, 1000), { from: 1050, to: 1230 });
  assert.deepEqual(shiftLogical({ from: 10, to: 20 }, 0), { from: 10, to: 20 });
  assert.equal(shiftLogical(null, 1000), null);
});

test('the chart height is shared with the finder and only offered values count', () => {
  assert.equal(CHART_HEIGHT_KEY, 'jesse.finder.chartHeight.v2');
  assert.deepEqual(CHART_HEIGHTS[0], [0, '适应屏幕']);
  assert.equal(chartHeightOf('360'), 360);
  assert.equal(chartHeightOf(0), 0);
  for (const raw of [null, undefined, '', 'abc', '999']) assert.equal(chartHeightOf(raw), DEFAULT_CHART_HEIGHT);
});

test('the market page keeps at most 5000 bars per timeframe', () => {
  assert.equal(MAX_BARS, 5000);
  assert.ok(KLINE_LIMIT < MAX_BARS);
});

test('moveWatchItem reorders the watchlist and ignores bad indexes', () => {
  const list = ['a', 'b', 'c', 'd'];
  assert.deepEqual(moveWatchItem(list, 0, 2), ['b', 'c', 'a', 'd']);
  assert.deepEqual(moveWatchItem(list, 3, 0), ['d', 'a', 'b', 'c']);
  assert.deepEqual(moveWatchItem(list, 1, 9), ['a', 'c', 'd', 'b'], 'past the end lands last');
  assert.deepEqual(moveWatchItem(list, 5, 0), list);
  assert.deepEqual(list, ['a', 'b', 'c', 'd'], 'the input is not changed');
});

test('Binance spot 1D requests include timeZone=8 under utc8 and omit it under utc; futures uses 8h vs 1d', () => {
  assert.equal(spotKlinesUrl('BTCUSDT', '1D'),
    'https://api.binance.com/api/v3/klines?symbol=BTCUSDT&interval=1d&limit=1000&timeZone=8');
  assert.equal(klinesUrlFor('binance', 'spot', 'BTCUSDT', '1D'),
    'https://api.binance.com/api/v3/klines?symbol=BTCUSDT&interval=1d&limit=1000&timeZone=8');
  assert.equal(klinesUrlFor('binance', 'swap', 'BTCUSDT', '1D'),
    'https://fapi.binance.com/fapi/v1/klines?symbol=BTCUSDT&interval=8h&limit=1000');

  assert.equal(klinesUrlFor('binance', 'spot', 'BTCUSDT', '1D', { dayBoundary: 'utc' }),
    'https://api.binance.com/api/v3/klines?symbol=BTCUSDT&interval=1d&limit=1000');
  assert.equal(klinesUrlFor('binance', 'swap', 'BTCUSDT', '1D', { dayBoundary: 'utc' }),
    'https://fapi.binance.com/fapi/v1/klines?symbol=BTCUSDT&interval=1d&limit=1000');
  assert.equal(okxCandlesUrl('BTC-USDT', '1D', { dayBoundary: 'utc' }),
    'https://www.okx.com/api/v5/market/candles?instId=BTC-USDT&bar=1Dutc&limit=300');
});

test('synthesizeBeijingDailyFrom8h aggregates 8h bars into UTC+8 daily bars', () => {
  const h8 = 8 * 3600;
  const d1 = 1794844800; // 2026-11-16 16:00 UTC (Beijing day 1 start)
  const d2 = d1 + 86400; // 2026-11-17 16:00 UTC (Beijing day 2 start)
  const d3 = d2 + 86400;

  // Complete day (3 closed 8h bars: 16:00, 00:00, 08:00)
  const barsD1 = [
    { time: d1, open: 100, high: 110, low: 95, close: 105, volume: 10 },
    { time: d1 + h8, open: 105, high: 120, low: 100, close: 115, volume: 20 },
    { time: d1 + 2 * h8, open: 115, high: 118, low: 90, close: 112, volume: 30 },
  ];
  const res1 = synthesizeBeijingDailyFrom8h(barsD1, null);
  assert.deepEqual(res1.closed, [{ time: d1, open: 100, high: 120, low: 90, close: 112, volume: 60 }]);
  assert.equal(res1.forming, null);

  // Older incomplete day (missing 1 bar) is omitted from closed; latest incomplete day is forming
  const barsGap = [
    { time: d1, open: 100, high: 110, low: 95, close: 105, volume: 10 },
    { time: d1 + h8, open: 105, high: 120, low: 100, close: 115, volume: 20 },
    // d1 + 2*h8 missing!
    { time: d2, open: 200, high: 210, low: 190, close: 205, volume: 5 },
    { time: d2 + h8, open: 205, high: 215, low: 200, close: 210, volume: 7 },
  ];
  const resGap = synthesizeBeijingDailyFrom8h(barsGap, null);
  assert.deepEqual(resGap.closed, []);
  assert.deepEqual(resGap.forming, { time: d2, open: 200, high: 215, low: 190, close: 210, volume: 12 });

  // Live forming: closed 8h bars of day + forming 8h bar
  const forming8h = { time: d2 + 2 * h8, open: 210, high: 225, low: 208, close: 220, volume: 9 };
  const resLive = synthesizeBeijingDailyFrom8h([...barsD1, { time: d2, open: 200, high: 210, low: 190, close: 205, volume: 5 },
    { time: d2 + h8, open: 205, high: 215, low: 200, close: 210, volume: 7 }], forming8h);
  assert.equal(resLive.closed.length, 1);
  assert.equal(resLive.closed[0].time, d1);
  assert.deepEqual(resLive.forming, { time: d2, open: 200, high: 225, low: 190, close: 220, volume: 21 });

  // Cross-pagination: merging page2 (older) + page1 (newer) completes a split day
  const page1 = [barsD1[2], { time: d2, open: 200, high: 210, low: 190, close: 205, volume: 5 }];
  const page2 = [barsD1[0], barsD1[1]];
  const merged = mergeCandles(page2, page1);
  const resPaged = synthesizeBeijingDailyFrom8h(merged, null);
  assert.equal(resPaged.closed.length, 1);
  assert.equal(resPaged.closed[0].time, d1);
  assert.equal(resPaged.forming.time, d2);
});

// --- Theme preference (T-71) --------------------------------------------------------------------------------------

test('restoreTheme accepts light/dark/system and falls back to light on invalid input', () => {
  assert.equal(MARKET_KEYS.theme, 'jesse.market.theme.v1');
  assert.equal(DEFAULT_THEME, 'light');
  assert.deepEqual(THEME_MODES, ['light', 'dark', 'system']);
  assert.equal(restoreTheme('light'), 'light');
  assert.equal(restoreTheme('dark'), 'dark');
  assert.equal(restoreTheme('system'), 'system');
  assert.equal(restoreTheme(' DARK '), 'dark');
  for (const bad of [null, undefined, '', 'auto', 'midnight', 123, {}, []]) {
    assert.equal(restoreTheme(bad), 'light');
  }
});

test('resolveTheme maps system to dark/light according to OS preference and falls back on bad mode', () => {
  assert.equal(resolveTheme('light', true), 'light');
  assert.equal(resolveTheme('dark', false), 'dark');
  assert.equal(resolveTheme('system', false), 'light');
  assert.equal(resolveTheme('system', true), 'dark');
  assert.equal(resolveTheme('garbage', true), 'light');
});

test('nextTheme cycles light -> dark -> system -> light', () => {
  assert.equal(nextTheme('light'), 'dark');
  assert.equal(nextTheme('dark'), 'system');
  assert.equal(nextTheme('system'), 'light');
  assert.equal(nextTheme('invalid'), 'dark');
});

// --- Cross-market breakout badge (T-67) ---------------------------------------------------------------------------

function makeDailyBars(count, base = 100) {
  const start = 1700000000;
  return Array.from({ length: count }, (_, index) => ({
    time: start + index * 86400,
    high: base + 5 + (index % 3),
    low: base - 5 - (index % 2),
    close: base + (index % 2),
  }));
}

test('BREAKOUT_DAYS is 60 and isBreakoutWatched matches QQQUSDT perpetual and all US yields', () => {
  assert.equal(BREAKOUT_DAYS, 60);
  assert.equal(isBreakoutWatched({ source: 'binance', market: 'swap', symbol: 'QQQUSDT' }), true);
  assert.equal(isBreakoutWatched({ source: 'us-yields', market: null, symbol: 'US10Y' }), true);
  assert.equal(isBreakoutWatched({ source: 'us-yields', market: null, symbol: 'US02Y' }), true);
  assert.equal(isBreakoutWatched({ source: 'binance', market: 'swap', symbol: 'BTCUSDT' }), false);
  assert.equal(isBreakoutWatched({ source: 'binance', market: 'spot', symbol: 'QQQUSDT' }), false);
  assert.equal(isBreakoutWatched({ source: 'okx', market: 'swap', symbol: 'QQQ-USDT-SWAP' }), false);
  assert.equal(isBreakoutWatched(null), false);
});

test('breakoutStatus detects new high, new low, in-range, and exact boundary equality', () => {
  const bars = makeDailyBars(65, 100);
  // Window is the 60 closed bars before the trailing unclosed bar: indices 4..63.
  bars[10].high = 120;
  bars[25].low = 80;
  assert.deepEqual(breakoutStatus(bars, 120.01), { state: 'high', level: 120, since: bars[10].time });
  assert.deepEqual(breakoutStatus(bars, 79.99), { state: 'low', level: 80, since: bars[25].time });
  assert.deepEqual(breakoutStatus(bars, 105), { state: 'none' });
  // Exact equality with high/low does not count as a breakout.
  assert.deepEqual(breakoutStatus(bars, 120), { state: 'none' });
  assert.deepEqual(breakoutStatus(bars, 80), { state: 'none' });
  assert.deepEqual(breakoutStatus(bars, NaN), { state: 'none' });
});

test('breakoutStatus excludes the trailing unclosed bar and respects the 60-bar window', () => {
  const bars = makeDailyBars(70, 100);
  // Older bar outside the 60-day window (index 0) had an extreme high, which should be ignored.
  bars[0].high = 999;
  // Last bar (index 69) is today's forming/unclosed bar and must be excluded.
  bars[69].high = 500;
  bars[69].low = 10;
  bars[20].high = 115;
  assert.deepEqual(breakoutStatus(bars, 116), { state: 'high', level: 115, since: bars[20].time });
});

test('breakoutStatus handles insufficient history (<20 vs 20..59 closed bars) and close-only yield bars', () => {
  // 20 bars total -> 19 closed after dropping the trailing unclosed bar -> none.
  assert.deepEqual(breakoutStatus(makeDailyBars(20, 100), 200), { state: 'none' });
  // 21 bars total -> 20 closed -> evaluates on those 20 bars.
  const partial = makeDailyBars(21, 100).map(({ time, close }) => ({ time, close }));
  partial[5].close = 4.512;
  assert.deepEqual(breakoutStatus(partial, 4.6, 60), { state: 'none' });
  const yieldBars = Array.from({ length: 25 }, (_, i) => ({ time: 1700000000 + i * 86400, close: 4.0 + i * 0.01 }));
  yieldBars[10].close = 4.512;
  assert.deepEqual(breakoutStatus(yieldBars, 4.52), { state: 'high', level: 4.512, since: yieldBars[10].time });
});

test('a bucket that has not finished yet is the forming bar, never a closed one', () => {
  // Deepcoin still lists 10:00 as its newest 1m bar a moment past 10:00 (the next bar takes up to ~2 s to appear), so
  // its proxy reports no forming bar. The 3m bucket of 10:00 holds one minute then: it must stay forming, or the page
  // appends a half-built bar as closed and can never replace it (diagnosis B1, 2026-11-23).
  const T0 = Date.UTC(2026, 10, 23, 10, 0) / 1000;
  const one = (k, o, h, l, c) => ({ time: T0 + k * 60, open: o, high: h, low: l, close: c, volume: 1 });
  const ones = [one(-5, 100, 101, 99, 100), one(-4, 100, 102, 99, 101), one(-3, 101, 103, 100, 102),
    one(-2, 102, 104, 101, 103), one(-1, 103, 105, 102, 104), one(0, 104, 104.5, 103.5, 104.2)];
  // 09:54 holds only its last minute (the page cut the bucket): it is dropped instead of shown with a wrong open.
  const answer = aggregateAnswer(ones, null, 3, T0 + 1);
  assert.deepEqual(answer.closed.map(bar => bar.time), [T0 - 180]);
  assert.deepEqual(answer.forming, { time: T0, open: 104, high: 104.5, low: 103.5, close: 104.2, volume: 1 });
  // A bucket is closed once it is full AND its window has passed.
  const full = [...ones, one(1, 104.2, 108, 104, 107), one(2, 107, 107.5, 95, 96)];
  const building = aggregateAnswer(full, null, 3, T0 + 120);
  assert.deepEqual(building.closed.map(bar => bar.time), [T0 - 180]);
  assert.deepEqual(building.forming, { time: T0, open: 104, high: 108, low: 95, close: 96, volume: 3 });
  const closed = aggregateAnswer(full, null, 3, T0 + 180);
  assert.deepEqual(closed.closed.map(bar => bar.time), [T0 - 180, T0]);
  assert.equal(closed.forming, null);
  // The forming bar the venue does send stays forming, whatever the clock says.
  const venue = aggregateAnswer(full, one(3, 96, 97, 95, 96.5), 3, T0 + 190);
  assert.deepEqual(venue.closed.map(bar => bar.time), [T0 - 180, T0]);
  assert.equal(venue.forming.time, T0 + 180);
  // A page that starts on a bucket boundary keeps its oldest bucket.
  const aligned = aggregateAnswer([one(-6, 99, 101, 98, 100), ...ones], null, 3, T0 + 1);
  assert.deepEqual(aligned.closed.map(bar => bar.time), [T0 - 360, T0 - 180]);
});

test('a closed bar the venue corrected replaces the panel copy instead of being ignored', () => {
  // Deepcoin keeps changing the last seconds of a bar for a few seconds after it closed (measured: 22:36 went from
  // 61166 to 61179.6 4.7 s after the next bar appeared). The poll used to append a closed bar once and never look at
  // it again, so the page kept the early close/high/low (diagnosis B2, 2026-11-23).
  const before = candle(600, 61166);
  assert.equal(closedCorrection(null, before), 'append');
  assert.equal(closedCorrection(undefined, before), 'append');
  assert.equal(closedCorrection(candle(540, 60000), before), 'append');
  assert.equal(closedCorrection(before, { ...before, close: 61179.6 }), 'replace');
  assert.equal(closedCorrection(before, { ...before, high: 61179.6 }), 'replace');
  assert.equal(closedCorrection(before, { ...before, low: 61000 }), 'replace');
  assert.equal(closedCorrection(before, { ...before, open: 61100 }), 'replace');
  assert.equal(closedCorrection(before, { ...before, volume: 9 }), 'replace');
  // Already in step, older than the panel, or no bar at all: nothing to do.
  assert.equal(closedCorrection(before, { ...before }), null);
  assert.equal(closedCorrection(before, candle(540, 60000)), null);
  assert.equal(closedCorrection(before, null), null);
  assert.equal(closedCorrection(before, { ...before, time: NaN }), null);
});
