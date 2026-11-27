import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { MARKET_SOURCES, US_EQUITY_SOURCE, US_EQUITY_INSTRUMENTS, DEFAULT_US_EQUITY_SYMBOL, YIELD_SOURCE,
  BINANCE_SOURCE, OKX_SOURCE, DEEPCOIN_SOURCE, MARKET_IDS, cnbcSymbolOf, cnbcToUsEquitySymbol, defaultSymbolOf,
  exchangeOf, hasMarkets, instrumentName, isCnbcSource, isUsEquitySource, isYieldSource, marketLabel, marketsOf,
  migrateSource, normalizeMarket, normalizeUsEquitySymbol, normalizeYieldSymbol, parseCnbcEquityQuotes, parseCnbcQuote,
  restoreSource, sourceLabel, symbolOf, usEquityCnName } from '../jesse/static/review/market-sources.mjs';
import { defaultSymbolFor, watchItem, watchKey } from '../jesse/static/review/market-data.mjs';

// 美股 / 指数 (T-cnbc-us-equities): the same CORS-open CNBC endpoints the treasury yields already use, read by the
// browser, with a price and a percent change instead of a yield and its basis points.

// --- The source ---------------------------------------------------------------------------------------------------

test('美股 / 指数 is a source of its own, with no sub-market and QQQ as its default', () => {
  const entry = MARKET_SOURCES.find(source => source.id === 'us-equities');
  assert.ok(entry, 'us-equities is in the dropdown');
  assert.equal(US_EQUITY_SOURCE, 'us-equities');
  assert.equal(entry.label, '美股 / 指数');
  assert.equal(sourceLabel(US_EQUITY_SOURCE), '美股 / 指数');
  // No 合约 / 现货 sub-tab: CNBC quotes symbols, not markets.
  assert.deepEqual(entry.markets, []);
  assert.deepEqual(marketsOf(US_EQUITY_SOURCE), []);
  assert.equal(hasMarkets(US_EQUITY_SOURCE), false);
  assert.equal(normalizeMarket(US_EQUITY_SOURCE, 'swap'), null);
  assert.equal(normalizeMarket(US_EQUITY_SOURCE, null), null);
  // Nothing pushes a US price: no Binance-style stream venue.
  assert.equal(exchangeOf(US_EQUITY_SOURCE, null), '');
  assert.equal(DEFAULT_US_EQUITY_SYMBOL, 'QQQ');
  assert.equal(defaultSymbolOf(US_EQUITY_SOURCE), 'QQQ');
  assert.equal(defaultSymbolOf(US_EQUITY_SOURCE, null), 'QQQ');
  // The yields keep their own place and their own default.
  assert.equal(MARKET_SOURCES.at(-2).id, YIELD_SOURCE);
  assert.equal(defaultSymbolOf(YIELD_SOURCE, null), 'US10Y');
});

test('the two CNBC sources are told apart from the exchanges', () => {
  assert.equal(isUsEquitySource(US_EQUITY_SOURCE), true);
  for (const other of [YIELD_SOURCE, BINANCE_SOURCE, OKX_SOURCE, DEEPCOIN_SOURCE, '', null, undefined]) {
    assert.equal(isUsEquitySource(other), false, String(other));
  }
  assert.equal(isCnbcSource(US_EQUITY_SOURCE), true);
  assert.equal(isCnbcSource(YIELD_SOURCE), true);
  for (const other of [BINANCE_SOURCE, OKX_SOURCE, DEEPCOIN_SOURCE, '', null, undefined]) {
    assert.equal(isCnbcSource(other), false, String(other));
  }
  // The old predicates still answer exactly what they did: the yields did not become an equity source.
  assert.equal(isYieldSource(YIELD_SOURCE), true);
  assert.equal(isYieldSource(US_EQUITY_SOURCE), false);
  assert.deepEqual(MARKET_IDS, ['swap', 'spot']);
  assert.equal(marketLabel('swap'), '合约');
});

test('a saved us-equities source restores as itself, without a market', () => {
  assert.deepEqual(migrateSource('us-equities'), { source: US_EQUITY_SOURCE, market: null });
  assert.deepEqual(migrateSource('"us-equities"'), { source: US_EQUITY_SOURCE, market: null });
  assert.equal(restoreSource('us-equities'), US_EQUITY_SOURCE);
  // An id nothing names still falls back to the default source.
  assert.equal(restoreSource('bybit'), 'binance');
});

// --- The built-in list ---------------------------------------------------------------------------------------------

test('the built-in list carries the CNBC spelling and a Chinese name of every row', () => {
  assert.equal(US_EQUITY_INSTRUMENTS[0].symbol, 'QQQ');
  assert.deepEqual(US_EQUITY_INSTRUMENTS.map(entry => entry.symbol),
    ['QQQ', 'NQ', 'NDX', 'IXIC', 'SPY', 'ES', 'NVDA', 'TSLA', 'AAPL', 'MSFT', 'AMZN', 'META', 'GOOGL', 'MU', 'AMD']);
  assert.deepEqual(US_EQUITY_INSTRUMENTS.map(entry => entry.cnbc),
    ['QQQ', '@ND.1', '.NDX', '.IXIC', 'SPY', '@SP.1', 'NVDA', 'TSLA', 'AAPL', 'MSFT', 'AMZN', 'META', 'GOOGL', 'MU', 'AMD']);
  for (const entry of US_EQUITY_INSTRUMENTS) {
    assert.ok(entry.name && entry.cn, `${entry.symbol} has a name and a Chinese name`);
  }
  // QQQ is the one the owner asked for: the whole 04:00-20:00 ET session, pre- and post-market included.
  assert.match(US_EQUITY_INSTRUMENTS[0].cn, /盘前/);
  assert.match(US_EQUITY_INSTRUMENTS[0].cn, /盘后/);
  assert.equal(usEquityCnName('qqq'), '纳指100 ETF · 盘前/盘后');
  assert.equal(usEquityCnName('@nd.1'), '纳斯达克100期货 · 23h');
  assert.equal(usEquityCnName('NDX'), '纳斯达克100指数');
  assert.equal(usEquityCnName('IXIC'), '纳斯达克综合指数');
  // A ticker the list does not carry has no note instead of an invented one.
  for (const unknown of ['COIN', '', null, undefined, 'BTC/USDT']) assert.equal(usEquityCnName(unknown), '', String(unknown));
});

// --- Symbols -------------------------------------------------------------------------------------------------------

test('a typed US code lands on the page\'s own code', () => {
  for (const typed of ['QQQ', 'qqq', ' qqq ', 'Qqq']) assert.equal(normalizeUsEquitySymbol(typed), 'QQQ', typed);
  // The built-in aliases, CNBC spelling included: `.NDX` and `@nd.1` are what the owner copies off a quote page.
  assert.equal(normalizeUsEquitySymbol('NQ'), 'NQ');
  assert.equal(normalizeUsEquitySymbol('@ND.1'), 'NQ');
  assert.equal(normalizeUsEquitySymbol('@nd.1'), 'NQ');
  assert.equal(normalizeUsEquitySymbol('.NDX'), 'NDX');
  assert.equal(normalizeUsEquitySymbol('.IXIC'), 'IXIC');
  assert.equal(normalizeUsEquitySymbol('ES'), 'ES');
  assert.equal(normalizeUsEquitySymbol('@SP.1'), 'ES');
  assert.equal(normalizeUsEquitySymbol('nvda'), 'NVDA');
  // Any other ticker CNBC spells the same way still opens (the list cannot hold every US symbol).
  assert.equal(normalizeUsEquitySymbol('COIN'), 'COIN');
  assert.equal(normalizeUsEquitySymbol('BRK.B'), 'BRK.B');
  // A pair, an empty box, and text that cannot be a ticker are not US codes (`-` and `.` are: `BRK.B`, `BTC-USD` is
  // just a code CNBC would answer nothing for).
  for (const broken of ['', '   ', null, undefined, 'BTC/USDT', 'ABCDEFGHIJKLMNOPQRSTU', 'NV DA!']) {
    assert.equal(normalizeUsEquitySymbol(broken), '', String(broken));
  }
  // The yields' normalizer did not change.
  assert.equal(normalizeYieldSymbol('10y'), 'US10Y');
  assert.equal(normalizeYieldSymbol('QQQ'), '');
});

test('symbolOf / instrumentName / cnbcSymbolOf answer in the US shapes', () => {
  assert.equal(symbolOf(US_EQUITY_SOURCE, null, 'qqq'), 'QQQ');
  assert.equal(symbolOf(US_EQUITY_SOURCE, null, '@nd.1'), 'NQ');
  assert.equal(symbolOf(US_EQUITY_SOURCE, null, 'btc'), 'BTC');
  assert.equal(symbolOf(US_EQUITY_SOURCE, null, 'BTC/USDT'), '');
  // The name a row shows is the code itself (QQQ), not a pair base.
  assert.equal(instrumentName(US_EQUITY_SOURCE, 'QQQ'), 'QQQ');
  assert.equal(instrumentName(US_EQUITY_SOURCE, 'NQ'), 'NQ');
  // CNBC's own spelling, per source: 美股 / 指数 maps the four codes that differ, everything else stands as typed.
  assert.equal(cnbcSymbolOf('QQQ', US_EQUITY_SOURCE), 'QQQ');
  assert.equal(cnbcSymbolOf('qqq', US_EQUITY_SOURCE), 'QQQ');
  assert.equal(cnbcSymbolOf('NQ', US_EQUITY_SOURCE), '@ND.1');
  assert.equal(cnbcSymbolOf('NDX', US_EQUITY_SOURCE), '.NDX');
  assert.equal(cnbcSymbolOf('IXIC', US_EQUITY_SOURCE), '.IXIC');
  assert.equal(cnbcSymbolOf('ES', US_EQUITY_SOURCE), '@SP.1');
  assert.equal(cnbcSymbolOf('NVDA', US_EQUITY_SOURCE), 'NVDA');
  assert.equal(cnbcSymbolOf('COIN', US_EQUITY_SOURCE), 'COIN');
  assert.equal(cnbcSymbolOf('', US_EQUITY_SOURCE), '');
  assert.equal(cnbcSymbolOf('BTC/USDT', US_EQUITY_SOURCE), '');
  // The default argument is still the yields' table, so every pre-existing call keeps its meaning.
  assert.equal(cnbcSymbolOf('US02Y'), 'US2Y');
  assert.equal(cnbcSymbolOf('10y'), 'US10Y');
  assert.equal(cnbcSymbolOf('QQQ'), '');
  assert.equal(cnbcSymbolOf('US02Y', YIELD_SOURCE), 'US2Y');
  // ... and back: a quote row's code is the page's own again.
  assert.equal(cnbcToUsEquitySymbol('@ND.1'), 'NQ');
  assert.equal(cnbcToUsEquitySymbol('.NDX'), 'NDX');
  assert.equal(cnbcToUsEquitySymbol('.IXIC'), 'IXIC');
  assert.equal(cnbcToUsEquitySymbol('@SP.1'), 'ES');
  assert.equal(cnbcToUsEquitySymbol('qqq'), 'QQQ');
  assert.equal(cnbcToUsEquitySymbol('nvda'), 'NVDA');
  for (const broken of ['', '   ', null, undefined, 'BTC/USDT']) assert.equal(cnbcToUsEquitySymbol(broken), '', String(broken));
});

test('a US row round-trips through the watchlist helpers', () => {
  assert.deepEqual(watchItem({ source: 'us-equities', symbol: 'qqq' }), { source: US_EQUITY_SOURCE, market: null, symbol: 'QQQ' });
  assert.deepEqual(watchItem({ source: 'us-equities', market: 'swap', symbol: '@nd.1' }),
    { source: US_EQUITY_SOURCE, market: null, symbol: 'NQ' });
  assert.equal(watchItem({ source: 'us-equities', symbol: 'BTC/USDT' }), null);
  assert.equal(watchKey({ source: US_EQUITY_SOURCE, market: null, symbol: 'QQQ' }), 'us-equities||QQQ');
  assert.equal(defaultSymbolFor(US_EQUITY_SOURCE), 'QQQ');
  // The yields' row is untouched by the new source.
  assert.equal(defaultSymbolFor(YIELD_SOURCE), 'US10Y');
});

// --- CNBC's quote answer -------------------------------------------------------------------------------------------

// CNBC's quote row as measured 2026-11-25 (`symbols=QQQ|@ND.1`): every number a string, thousands commas included,
// and `ExtendedMktQuote` holding the pre- / post-market print of a stock or an ETF.
const cnbcQuote = (symbol, last, changePct, extended = null) => ({ symbol, last, change_pct: changePct,
  ...(extended ? { ExtendedMktQuote: extended } : {}) });

test('a US quote becomes a price and a percent change', () => {
  assert.deepEqual(parseCnbcEquityQuotes({ FormattedQuoteResult: { FormattedQuote: [
    cnbcQuote('QQQ', '633.93', '-0.65%'),
    cnbcQuote('SPY', '680.10', '+0.31%'),
  ] } }), [
    { symbol: 'QQQ', price: 633.93, change: -0.0065, changePct: -0.65, extType: '' },
    { symbol: 'SPY', price: 680.1, change: 0.0031, changePct: 0.31, extType: '' },
  ]);
  // The comma of a thousands-separated index / future is text, not a decimal point.
  assert.deepEqual(parseCnbcEquityQuotes({ FormattedQuoteResult: { FormattedQuote: [
    cnbcQuote('@ND.1', '26,636.75', '+2.06%'),
  ] } }), [{ symbol: 'NQ', price: 26636.75, change: 0.0206, changePct: 2.06, extType: '' }]);
  // One symbol comes back as a single object, not an array.
  assert.deepEqual(parseCnbcEquityQuotes({ FormattedQuoteResult: { FormattedQuote: cnbcQuote('NVDA', '182.55', '-1.20%') } }),
    [{ symbol: 'NVDA', price: 182.55, change: -0.012, changePct: -1.2, extType: '' }]);
  for (const broken of [null, {}, { FormattedQuoteResult: null }, { FormattedQuoteResult: { FormattedQuote: [] } },
    { status: 'ERROR' }]) {
    assert.deepEqual(parseCnbcEquityQuotes(broken), [], JSON.stringify(broken));
  }
});

test('the extended-hours print is the price while CNBC has one', () => {
  // 2026-11-25 after the close: QQQ's regular last is 633.93, the 盘后 print is 636.61 (+0.42%).
  assert.deepEqual(parseCnbcEquityQuotes({ FormattedQuoteResult: { FormattedQuote: [
    cnbcQuote('QQQ', '633.93', '-0.65%', { type: 'POST_MKT', last: '636.61', change_pct: '+0.42%', changetype: 'UP' }),
    cnbcQuote('TSLA', '420.10', '+1.10%', { type: 'PRE_MKT', last: '425.30', change_pct: '+1.24%' }),
  ] } }), [
    { symbol: 'QQQ', price: 636.61, change: 0.0042, changePct: 0.42, extType: 'POST_MKT' },
    { symbol: 'TSLA', price: 425.3, change: 0.0124, changePct: 1.24, extType: 'PRE_MKT' },
  ]);
  // An empty extended quote is no extended quote: the regular last and its change stay.
  assert.deepEqual(parseCnbcEquityQuotes({ FormattedQuoteResult: { FormattedQuote: [
    cnbcQuote('AAPL', '275.10', '-0.10%', { type: '', last: '', change_pct: '' }),
  ] } }), [{ symbol: 'AAPL', price: 275.1, change: -0.001, changePct: -0.1, extType: '' }]);
  // A quote with no usable last at all is dropped instead of drawn as 0.
  for (const broken of [cnbcQuote('MU', '--', '+0.10%'), cnbcQuote('MU', '', ''), cnbcQuote('MU', '0', '+0.10%')]) {
    assert.deepEqual(parseCnbcEquityQuotes({ FormattedQuoteResult: { FormattedQuote: [broken] } }), [], JSON.stringify(broken));
  }
});

test('the yields\' parser still answers points, not percents', () => {
  // 100% unchanged (T-55): a yield is a percentage already, its change is in percentage points and never `%`-suffixed.
  assert.deepEqual(parseCnbcQuote({ FormattedQuoteResult: { FormattedQuote: [
    { symbol: 'US2Y', last: '4.848%', change: '-0.026' },
    { symbol: 'US10Y', last: '5.133%', change: '+0.012' },
  ] } }), [
    { symbol: 'US02Y', price: 4.848, change: -0.026 },
    { symbol: 'US10Y', price: 5.133, change: 0.012 },
  ]);
});

// --- The page's wiring (market.mjs) --------------------------------------------------------------------------------

const page = readFileSync(new URL('../jesse/static/review/market.mjs', import.meta.url), 'utf8');
const body = (name, pattern = `function ${name}\\(`) =>
  new RegExp(`${pattern}[^]*?\\) \\{([\\s\\S]*?)\\n\\}`).exec(page)?.[1] ?? '';

test('market.mjs imports the US source, its list and the CNBC predicate', () => {
  assert.match(page, /from '\.\/market-sources\.mjs\?v=20261126h'/);
  for (const name of ['US_EQUITY_SOURCE', 'US_EQUITY_INSTRUMENTS', 'isUsEquitySource', 'isCnbcSource',
    'parseCnbcEquityQuotes']) {
    assert.ok(page.includes(name), `${name} is imported`);
  }
  assert.ok(page.includes("from './market-sources.mjs?v=20261126h';"));
});

test('every CNBC path is keyed on isCnbcSource instead of the yields alone', () => {
  // The two sources share one chart range, one poll and one \"no websocket\" treatment; a chart range is never paged.
  assert.ok(page.includes('if (isCnbcSource(sourceId)) {'), 'fetchCandles takes both CNBC sources');
  assert.ok(page.includes('const what = isUsEquitySource(sourceId) ? \'美股\' : \'美债\';'),
    'the CNBC chart read names the source it could not read');
  assert.ok(page.includes('const code = cnbcSymbolOf(symbolName, sourceId);'));
  assert.ok(page.includes('request: isCnbcSource(source) ? yieldRequest(tf) : null'), 'the poll keeps the raw series');
  assert.ok(page.includes('noMore: isCnbcSource(source)'));
  assert.ok(page.includes('const fillsCharts = () => !isCnbcSource(source);'), 'no Deepcoin fills on a US chart');
  assert.ok(page.includes("if (isCnbcSource(source)) paintCnbcPrice(); else paintLivePrice();"));
  assert.ok(page.includes("isCnbcSource(nextSource) ? { range: YIELD_POLL_RANGE } : { limit: 5 }"), 'the probe reads one range');
  // The indicator lines must not break over a closed session / a weekend.
  assert.ok(page.includes("(isCnbcSource(source) || panel.tf === '1M' ? sessionIndicator : calculateIndicator)"));
  assert.ok(page.includes("(isCnbcSource(source) || panel.tf === '1M' ? sessionTail : formingTail)"));
  // Both CNBC sources are polled every 15 seconds, whatever the chart is showing.
  const poll = body('pollCnbc', 'async function pollCnbc\\(');
  assert.ok(poll.includes('pollCnbcPanels(version)'));
  assert.ok(poll.includes('refreshYieldQuotes()'));
  assert.ok(poll.includes('refreshUsEquityQuotes()'));
  assert.ok(body('syncPolling').includes('isCnbcSource(source)'));
  assert.ok(body('syncPolling').includes("asideTab === 'products' && isCnbcSource(browseSource)"));
});

test('a US price is formatted as a price with a percent change, a yield as points', () => {
  const last = body('paintLastPrice');
  // Both branches are still there and neither borrows the other's formatter.
  assert.ok(last.includes('fmtYield(price)'), 'a yield is still a yield');
  assert.ok(last.includes('signedPoints(quote.change)'), 'a yield\'s change is still in points');
  assert.ok(last.includes('if (isUsEquitySource(source)) {'));
  const equity = last.slice(last.indexOf('if (isUsEquitySource(source)) {'));
  assert.ok(equity.includes('fmtPrice(price)'));
  assert.ok(equity.includes('signedPercent(quote.change)'));
  assert.ok(!equity.slice(0, equity.indexOf('schedulePaintPositions')).includes('signedPoints'),
    'a US change is never written as points');
  assert.ok(equity.includes('extMarketLabel(quote?.extType)'), '盘前 / 盘后 comes from the extended quote');
  // The quote request of the US rows reads its own parser, never the yields'.
  const quotes = body('refreshUsEquityQuotes', 'async function refreshUsEquityQuotes\\(');
  assert.ok(quotes.includes('parseCnbcEquityQuotes(await response.json())'));
  assert.ok(quotes.includes('cnbcSymbolOf(code, US_EQUITY_SOURCE)'));
  assert.ok(!quotes.includes('parseCnbcQuote('), 'the two parsers are never mixed');
  const yields = body('refreshYieldQuotes', 'async function refreshYieldQuotes\\(');
  assert.ok(yields.includes('parseCnbcQuote(await response.json())'));
  assert.ok(yields.includes('cnbcSymbolOf(code, YIELD_SOURCE)'));
});

test('the topbar and the product list browse the US source like any other', () => {
  const box = body('paintSymbolBox');
  assert.ok(box.includes('if (isUsEquitySource(browseSource)) {'), 'a text box, not the six yield codes');
  assert.ok(box.includes("input.placeholder = '如 QQQ / NQ / NVDA / @ND.1';"));
  assert.ok(box.indexOf('if (isUsEquitySource(browseSource)) {') < box.indexOf('select.replaceChildren'),
    'the equity box returns before the yield select is built');
  const list = body('productList');
  assert.ok(list.includes('if (isUsEquitySource(browseSource)) {'));
  assert.ok(list.includes('US_EQUITY_INSTRUMENTS.map('));
  assert.ok(list.includes("watchKey({ source: US_EQUITY_SOURCE, market: null, symbol: code })"));
  // The search box finds a row by its code or its Chinese name; the 15 rows are read by the 15-second quote poll.
  const paint = body('paintProducts');
  assert.ok(paint.includes("isUsEquitySource(browseSource) ? '搜索代码或中文名，如 qqq / 纳指 / nvda'"));
  assert.ok(paint.includes('tradfiCnName(browseSource, row.symbol)'));
  const load = body('loadProducts', 'async function loadProducts\\(');
  assert.ok(load.includes('if (isCnbcSource(request.source)) {'));
  assert.ok(load.includes('refreshUsEquityQuotes()'));
  // One 查看 / ☆ acts on the browsing source's shape (a US code is normalized, not completed into a pair).
  assert.ok(page.includes("status(isUsEquitySource(nextSource)\n        ? '请输入美股代码，例如 QQQ、NQ、NVDA、@ND.1。'"));
});
