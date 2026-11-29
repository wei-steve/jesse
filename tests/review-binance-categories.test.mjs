import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { BINANCE_EXCHANGE_INFO_URL, BINANCE_PRODUCT_GROUPS, BINANCE_PRODUCT_SUBS, parseBinanceCategories,
  matchesBinanceCategory, filterProductsByCategory } from '../jesse/static/review/market-data.mjs';

const dir = new URL('../jesse/static/review/', import.meta.url);
const read = name => readFileSync(new URL(name, dir), 'utf8');

// One exchangeInfo answer in the shape `/fapi/v1/exchangeInfo` really sends (`symbols[]` with `underlyingType` and
// `underlyingSubType`), plus the junk entries the parser has to skip.
const payload = {
  symbols: [
    { symbol: 'BTCUSDT', underlyingType: 'COIN', underlyingSubType: ['Crypto', 'Layer-1'] },
    { symbol: 'ETHUSDT', underlyingType: 'COIN', underlyingSubType: ['Crypto', 'Layer-1'] },
    { symbol: 'PEPEUSDT', underlyingType: 'COIN', underlyingSubType: ['Crypto', 'Meme'] },
    { symbol: 'AAVEUSDT', underlyingType: 'COIN', underlyingSubType: ['Crypto', 'DeFi'] },
    { symbol: 'ARBUSDT', underlyingType: 'COIN', underlyingSubType: ['Crypto', 'Layer-2'] },
    { symbol: 'ONDOUSDT', underlyingType: 'COIN', underlyingSubType: ['Crypto', 'RWA'] },
    { symbol: 'FETUSDT', underlyingType: 'COIN', underlyingSubType: ['Crypto', 'AI'] },
    { symbol: 'biousdt', underlyingType: 'COIN', underlyingSubType: ['Alpha'] },
    { symbol: 'DEXEUSDT', underlyingType: 'INDEX', underlyingSubType: [] },
    { symbol: 'NVDAUSDT', underlyingType: 'EQUITY', underlyingSubType: ['TradFi', 'AI'] },
    { symbol: 'QQQUSDT', underlyingType: 'EQUITY', underlyingSubType: ['TradFi'] },
    { symbol: 'TENCENTUSDT', underlyingType: 'HK_EQUITY', underlyingSubType: ['TradFi'] },
    { symbol: 'SAMSUNGUSDT', underlyingType: 'KR_EQUITY', underlyingSubType: ['TradFi'] },
    { symbol: 'METAUSDT', underlyingType: 'PREMARKET', underlyingSubType: ['TradFi', 'Pre-IPO'] },
    { symbol: 'XAUUSDT', underlyingType: 'COMMODITY', underlyingSubType: ['TradFi'] },
    { symbol: 'EURUSDT', underlyingType: 'FX', underlyingSubType: [] },
    { underlyingType: 'COIN', underlyingSubType: ['Crypto'] }, // no symbol
    { symbol: '   ' }, // blank symbol
    { symbol: 'NOLABELUSDT' }, // neither label
    null,
  ],
};
const categories = parseBinanceCategories(payload);
const metaOf = symbol => categories.get(symbol);
const rows = [...categories.keys()].map(symbol => ({ symbol, last: 1, change: 0, quoteVolume: 0 }));
const symbolsOf = list => list.map(row => row.symbol);

// --- The labels of the venue --------------------------------------------------------------------------------------

test('the category request is the public exchangeInfo of Binance futures', () => {
  assert.equal(BINANCE_EXCHANGE_INFO_URL, 'https://fapi.binance.com/fapi/v1/exchangeInfo');
});

test('「全部」 comes first, followed by the families the venue labels', () => {
  assert.deepEqual(BINANCE_PRODUCT_GROUPS.map(entry => entry.id), ['all', 'crypto', 'tradfi', 'commodity', 'alpha']);
  assert.deepEqual(BINANCE_PRODUCT_GROUPS.map(entry => entry.label), ['全部', '加密货币', '传统金融', '大宗商品', 'Alpha']);
});

test('the sub-filters of each family are the fast picks of the Binance app', () => {
  assert.deepEqual(BINANCE_PRODUCT_SUBS.tradfi.map(entry => entry.id), ['all', 'us', 'hk', 'kr', 'pre']);
  assert.deepEqual(BINANCE_PRODUCT_SUBS.tradfi.map(entry => entry.label), ['全部', '美股·ETF', '港股', '韩股', '盘前']);
  assert.deepEqual(BINANCE_PRODUCT_SUBS.crypto.map(entry => entry.id),
    ['all', 'AI', 'Meme', 'DeFi', 'Layer-1', 'Layer-2', 'RWA']);
  // Only the two families with a fast filter have a sub row.
  assert.deepEqual(Object.keys(BINANCE_PRODUCT_SUBS).sort(), ['crypto', 'tradfi']);
});

test('parseBinanceCategories keeps the type and the sub-types of every valid symbol', () => {
  assert.ok(categories instanceof Map);
  assert.deepEqual(metaOf('BTCUSDT'), { type: 'COIN', subs: ['Crypto', 'Layer-1'] });
  assert.deepEqual(metaOf('NVDAUSDT'), { type: 'EQUITY', subs: ['TradFi', 'AI'] });
  // The venue answers lower case for some listings; the list's rows are upper case.
  assert.deepEqual(metaOf('BIOUSDT'), { type: 'COIN', subs: ['Alpha'] });
  assert.equal(metaOf('NOLABELUSDT'), undefined);
  assert.equal(metaOf(''), undefined);
  assert.equal(categories.size, 16);
});

test('a broken answer becomes an empty map instead of throwing', () => {
  for (const junk of [null, undefined, {}, { symbols: 'nope' }, { symbols: [] }]) {
    assert.equal(parseBinanceCategories(junk).size, 0);
  }
});

// --- One product against one picked category -----------------------------------------------------------------------

test('「全部」 keeps every product, with or without labels', () => {
  for (const meta of [metaOf('BTCUSDT'), metaOf('NVDAUSDT'), null, undefined]) {
    assert.equal(matchesBinanceCategory(meta, 'all'), true);
  }
  assert.equal(matchesBinanceCategory(null, 'all', 'AI'), true);
});

test('a product whose labels have not landed only shows under 「全部」', () => {
  for (const group of ['crypto', 'tradfi', 'commodity', 'alpha']) {
    assert.equal(matchesBinanceCategory(null, group), false, group);
    assert.equal(matchesBinanceCategory(undefined, group, 'all'), false, group);
  }
});

test('加密货币 is COIN / INDEX or a Crypto sub-type', () => {
  assert.equal(matchesBinanceCategory(metaOf('BTCUSDT'), 'crypto'), true);
  assert.equal(matchesBinanceCategory(metaOf('DEXEUSDT'), 'crypto'), true, 'an INDEX is a crypto product');
  assert.equal(matchesBinanceCategory(metaOf('NVDAUSDT'), 'crypto'), false);
  assert.equal(matchesBinanceCategory(metaOf('XAUUSDT'), 'crypto'), false);
  // The crypto sub-filters are the venue's own sub-types.
  assert.deepEqual(symbolsOf(rows.filter(row => matchesBinanceCategory(metaOf(row.symbol), 'crypto', 'AI'))),
    ['FETUSDT'], 'a TraFi product labelled AI is not a crypto AI product');
  assert.deepEqual(symbolsOf(rows.filter(row => matchesBinanceCategory(metaOf(row.symbol), 'crypto', 'Meme'))), ['PEPEUSDT']);
  assert.deepEqual(symbolsOf(rows.filter(row => matchesBinanceCategory(metaOf(row.symbol), 'crypto', 'DeFi'))), ['AAVEUSDT']);
  assert.deepEqual(symbolsOf(rows.filter(row => matchesBinanceCategory(metaOf(row.symbol), 'crypto', 'Layer-1'))),
    ['BTCUSDT', 'ETHUSDT']);
  assert.deepEqual(symbolsOf(rows.filter(row => matchesBinanceCategory(metaOf(row.symbol), 'crypto', 'Layer-2'))), ['ARBUSDT']);
  assert.deepEqual(symbolsOf(rows.filter(row => matchesBinanceCategory(metaOf(row.symbol), 'crypto', 'RWA'))), ['ONDOUSDT']);
});

test('传统金融 is a TradFi sub-type, a stock / pre-market / FX type or a Pre-IPO listing', () => {
  const tradfi = symbolsOf(rows.filter(row => matchesBinanceCategory(metaOf(row.symbol), 'tradfi')));
  assert.deepEqual(tradfi, ['NVDAUSDT', 'QQQUSDT', 'TENCENTUSDT', 'SAMSUNGUSDT', 'METAUSDT', 'XAUUSDT', 'EURUSDT']);
  // The four fast filters of that family.
  assert.deepEqual(symbolsOf(rows.filter(row => matchesBinanceCategory(metaOf(row.symbol), 'tradfi', 'us'))),
    ['NVDAUSDT', 'QQQUSDT']);
  assert.deepEqual(symbolsOf(rows.filter(row => matchesBinanceCategory(metaOf(row.symbol), 'tradfi', 'hk'))), ['TENCENTUSDT']);
  assert.deepEqual(symbolsOf(rows.filter(row => matchesBinanceCategory(metaOf(row.symbol), 'tradfi', 'kr'))), ['SAMSUNGUSDT']);
  assert.deepEqual(symbolsOf(rows.filter(row => matchesBinanceCategory(metaOf(row.symbol), 'tradfi', 'pre'))), ['METAUSDT']);
  // A crypto product never leaks into the family, and an unknown sub id matches nothing.
  assert.equal(matchesBinanceCategory(metaOf('BTCUSDT'), 'tradfi'), false);
  assert.equal(matchesBinanceCategory(metaOf('NVDAUSDT'), 'tradfi', 'nope'), false);
});

test('大宗商品 and Alpha are their own families', () => {
  assert.deepEqual(symbolsOf(rows.filter(row => matchesBinanceCategory(metaOf(row.symbol), 'commodity'))), ['XAUUSDT']);
  assert.equal(matchesBinanceCategory(metaOf('NVDAUSDT'), 'commodity'), false);
  assert.deepEqual(symbolsOf(rows.filter(row => matchesBinanceCategory(metaOf(row.symbol), 'alpha'))), ['BIOUSDT']);
  assert.equal(matchesBinanceCategory(metaOf('BTCUSDT'), 'alpha'), false);
});

test('an unknown family matches nothing', () => {
  assert.equal(matchesBinanceCategory(metaOf('BTCUSDT'), 'nope'), false);
  assert.equal(matchesBinanceCategory(metaOf('BTCUSDT'), ''), false);
});

// --- The list the page draws ---------------------------------------------------------------------------------------

test('filterProductsByCategory keeps the list as it is for 「全部」 and before the labels land', () => {
  const list = [{ symbol: 'BTCUSDT' }, { symbol: 'NVDAUSDT' }];
  assert.deepEqual(filterProductsByCategory(list, categories, 'all'), list);
  assert.deepEqual(filterProductsByCategory(list, categories, 'all', 'AI'), list);
  // A failed / still-loading exchangeInfo leaves `binanceCategories` null: the products stay, never empty.
  for (const missing of [null, undefined, new Map()]) {
    assert.deepEqual(filterProductsByCategory(list, missing, 'crypto'), list);
    assert.deepEqual(filterProductsByCategory(list, missing, 'tradfi', 'us'), list);
  }
});

test('filterProductsByCategory narrows the list by family and sub-filter, in list order', () => {
  assert.deepEqual(symbolsOf(filterProductsByCategory(rows, categories, 'crypto')),
    ['BTCUSDT', 'ETHUSDT', 'PEPEUSDT', 'AAVEUSDT', 'ARBUSDT', 'ONDOUSDT', 'FETUSDT', 'BIOUSDT', 'DEXEUSDT']);
  assert.deepEqual(symbolsOf(filterProductsByCategory(rows, categories, 'crypto', 'Meme')), ['PEPEUSDT']);
  assert.deepEqual(symbolsOf(filterProductsByCategory(rows, categories, 'tradfi', 'us')), ['NVDAUSDT', 'QQQUSDT']);
  assert.deepEqual(symbolsOf(filterProductsByCategory(rows, categories, 'commodity')), ['XAUUSDT']);
  // A symbol the labels do not mention (or an unknown row) is dropped by the narrower categories.
  const mixed = [{ symbol: 'BTCUSDT' }, { symbol: 'UNKNOWNUSDT' }, { symbol: null }, {}];
  assert.deepEqual(symbolsOf(filterProductsByCategory(mixed, categories, 'crypto')), ['BTCUSDT']);
  assert.deepEqual(filterProductsByCategory(null, categories, 'crypto'), []);
});

// --- Wiring of the page --------------------------------------------------------------------------------------------

test('market.html puts the two category rows between the market tabs and the search box', () => {
  const html = read('market.html');
  const markets = html.indexOf('id="product-markets"');
  const groups = html.indexOf('id="product-categories"');
  const subs = html.indexOf('id="product-subcategories"');
  const search = html.indexOf('id="product-search"');
  assert.ok(markets > 0 && groups > markets && subs > groups && search > subs,
    'order: #product-markets -> #product-categories -> #product-subcategories -> #product-search');
  assert.ok(html.indexOf('id="products"') < markets, 'both rows live inside #products');
  const groupTag = /<div id="product-categories"[^>]*>/.exec(html)?.[0] ?? '';
  assert.match(groupTag, /class="product-categories"/);
  assert.match(groupTag, /role="tablist"/);
  assert.match(groupTag, /aria-label="产品分类"/);
  assert.match(groupTag, /hidden/);
  const subTag = /<div id="product-subcategories"[^>]*>/.exec(html)?.[0] ?? '';
  assert.match(subTag, /class="product-subcategories"/);
  assert.match(subTag, /role="tablist"/);
  assert.match(subTag, /aria-label="子分类"/);
  assert.match(subTag, /hidden/);
});

test('review.css draws the compact pills and hides the two rows when they are off', () => {
  const flat = read('review.css').replace(/\s+/g, ' ');
  assert.match(flat, /\.product-categories,\.product-subcategories\{display:flex;flex-wrap:wrap;gap:4px\}/);
  assert.match(flat, /\.product-categories\[hidden\],\.product-subcategories\[hidden\]\{display:none\}/);
  const pill = /\.product-cat\{([^}]*)\}/.exec(flat)?.[1] ?? '';
  for (const rule of ['border:1px solid var(--border-control)', 'background:var(--bg-card)', 'color:var(--text-muted)',
    'padding:2px 7px', 'font-size:11px', 'line-height:1.4', 'border-radius:999px', 'white-space:nowrap']) {
    assert.ok(pill.includes(rule), rule);
  }
  const pressed = /\.product-cat\[aria-pressed=true\]\{([^}]*)\}/.exec(flat)?.[1] ?? '';
  for (const rule of ['background:var(--bg-hover)', 'border-color:var(--accent)', 'color:var(--accent)', 'font-weight:600']) {
    assert.ok(pressed.includes(rule), rule);
  }
  assert.match(flat, /\.product-subcategories \.product-cat\{font-size:10px;padding:1px 6px\}/);
});

test('market.mjs reads the labels once and filters the Binance contract list by them', () => {
  const js = read('market.mjs');
  // The pure helpers come from the tested module instead of being re-implemented in the page.
  assert.match(js, /from '\.\/market-data\.mjs\?v=20261128f'/);
  for (const name of ['BINANCE_EXCHANGE_INFO_URL', 'BINANCE_PRODUCT_GROUPS', 'BINANCE_PRODUCT_SUBS',
    'parseBinanceCategories', 'filterProductsByCategory']) {
    assert.ok(js.includes(name), `${name} is imported`);
  }
  // Session state: one cached map, one in-flight flag, one pick per level.
  assert.match(js, /let binanceCategories = null, binanceCategoriesLoading = false;/);
  assert.match(js, /let productCategory = 'all', productSubcategory = 'all';/);
  // The request is public and read once; a failure leaves the map null so the list stays on 「全部」.
  assert.match(js, /async function ensureBinanceCategories\(\) \{[\s\S]*?if \(browseSource !== BINANCE_SOURCE \|\| listMarket !== 'swap'\) return;[\s\S]*?if \(binanceCategories \|\| binanceCategoriesLoading\) return;/);
  const ensure = /async function ensureBinanceCategories\(\) \{([\s\S]*?)\n\}/.exec(js)?.[1] ?? '';
  assert.ok(ensure.includes('fetchPublic(BINANCE_EXCHANGE_INFO_URL)'), 'the request goes through fetchPublic');
  assert.ok(ensure.includes('binanceCategories = parseBinanceCategories(await response.json())'));
  assert.ok(ensure.includes('paintProducts()'), 'the list repaints once the labels land');
  // The filter chain: categories first, then the search box; the count is the filtered length.
  const paint = /function paintProducts\(\) \{([\s\S]*?)\n\}/.exec(js)?.[1] ?? '';
  assert.ok(paint.includes("const categoriesOn = browseSource === BINANCE_SOURCE && listMarket === 'swap';"));
  assert.ok(paint.includes('paintProductCategories(categoriesOn)'));
  assert.ok(paint.includes("filterProducts(filterProductsByCategory(productList(), binanceCategories, productCategory, productSubcategory), productQuery,"));
  assert.ok(paint.includes('row => tradfiCnName(browseSource, row.symbol))'));
  assert.ok(paint.includes('${rows.length.toLocaleString()} 个 USDT 产品'));
  assert.ok(!paint.includes('filterProducts(productList(), productQuery).length'), 'the count follows the filters');
  // Both rows are painted from the pure constants, and each pick restarts the page.
  const pills = /function paintProductCategories\(shown\) \{([\s\S]*?)\n\}/.exec(js)?.[1] ?? '';
  assert.ok(pills.includes('groups.hidden = !shown'));
  assert.ok(pills.includes('BINANCE_PRODUCT_GROUPS.map'));
  assert.ok(pills.includes('BINANCE_PRODUCT_SUBS[productCategory]'));
  assert.ok(pills.includes('(binanceCategories?.size ?? 0) > 0'), 'the sub row waits for the labels');
  assert.ok(pills.includes('ensureBinanceCategories()'));
  assert.equal((pills.match(/productShown = PRODUCT_PAGE;/g) ?? []).length, 2, 'both picks restart the list');
  assert.match(js, /button\.className = 'product-cat'/);
});
