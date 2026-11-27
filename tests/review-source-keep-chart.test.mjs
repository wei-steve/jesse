import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const dir = new URL('../jesse/static/review/', import.meta.url);
const read = name => readFileSync(new URL(name, dir), 'utf8');
const js = read('market.mjs');

const body = (name, pattern = `function ${name}\\(`) =>
  new RegExp(`${pattern}[^]*?\\) \\{([\\s\\S]*?)\\n\\}`).exec(js)?.[1] ?? '';

// --- The two sources -----------------------------------------------------------------------------------------------

test('the page keeps the browsing source apart from the chart source', () => {
  // A chart source of its own (restored from storage) plus the topbar's / product list's source.
  assert.match(js, /^let source = restoreSource\(/m);
  assert.match(js, /^let browseSource = source;$/m);
  // The browsing market falls back to the chart's own market only while both agree with it.
  assert.match(js, /^const browseMarket = \(\) => \(browseSource === source \? market : normalizeMarket\(browseSource, listMarket\)\);$/m);
});

test('switchSource browses another venue without opening anything', () => {
  const switchSource = body('switchSource');
  assert.ok(switchSource, 'switchSource is a plain function');
  // No chart move: no openSelection, no symbol derived from the watchlist.
  assert.ok(!switchSource.includes('openSelection'), 'switching the dropdown never moves the chart');
  assert.ok(!switchSource.includes('defaultSymbolFor'), 'no instrument is picked for the new venue');
  assert.ok(!switchSource.includes('listMarket = normalizeMarket(source'), 'the list follows browseSource');
  assert.ok(switchSource.indexOf('if (!MARKET_SOURCES.some(entry => entry.id === next) || next === browseSource)') >= 0,
    'a known source, and a no-op when it is already the browsing one');
  const order = ['browseSource = next;', 'listMarket = normalizeMarket(browseSource, listMarket);', 'productRows = [];',
    "productError = '';", 'productShown = PRODUCT_PAGE;', "productCategory = 'all';", "productSubcategory = 'all';",
    'paintSource();', 'paintAside();', 'syncTickerPolling();',
    "if (asideTab === 'products') loadProducts();"];
  let at = switchSource.indexOf('browseSource = next;') - 1;
  assert.ok(at >= 0, 'the browse source is the first thing it sets');
  for (const step of order) {
    const index = switchSource.indexOf(step, at + 1);
    assert.ok(index > at, `${step} comes after the previous step`);
    at = index;
  }
  // The chart itself, its candles and its streams are not touched.
  for (const untouched of ['source = next', 'market = ', 'symbol = ', 'render(', 'syncStreams(', 'syncPolling(',
    'fillRows', 'loadFills(', 'loadNotes(']) {
    assert.ok(!switchSource.includes(untouched), `switchSource leaves ${untouched.trim()} alone`);
  }
});

test('openSelection realigns the topbar with the instrument it opened', () => {
  const open = body('openSelection', 'async function openSelection\\(');
  assert.ok(open, 'openSelection is still there');
  // Both paths (a new instrument and the same one) move the browsing source to the chart's.
  assert.equal((open.match(/browseSource = nextSource;/g) ?? []).length, 1, 'one shared assignment');
  const sync = open.indexOf('browseSource = nextSource;');
  const same = open.indexOf('if (same) { paintSource(); paintAside(); await render(); return true; }');
  assert.ok(sync > 0 && same > sync, 'browseSource syncs before both branches return');
  // The chart's own state still moves there.
  assert.ok(open.includes('source = nextSource; market = wantedMarket; symbol = next;'));
});

// --- The topbar controls --------------------------------------------------------------------------------------------

test('the dropdown and the symbol box show the browsing source', () => {
  const paint = body('paintSource');
  assert.ok(paint.includes('select.value = browseSource;'));
  assert.ok(paint.includes('paintSymbolBox();'));
  assert.ok(!paint.includes('select.value = source;'));
  const box = body('paintSymbolBox');
  assert.ok(box.includes('const yields = browseSource === YIELD_SOURCE;'));
  assert.ok(box.includes('const onChart = browseSource === source;'));
  // Browsing another venue: the box starts empty so the owner types that venue's own instrument.
  assert.ok(box.includes("input.value = onChart ? symbol : '';"));
  assert.ok(box.includes("input.placeholder = browseSource === BINANCE_SOURCE ? 'btc / BTCUSDT / BTC-USDT' : 'btc / BTC-USDT / BTC-USDT-SWAP';"));
  assert.ok(box.includes('select.value = onChart ? (normalizeYieldSymbol(symbol) || DEFAULT_YIELD_SYMBOL) : DEFAULT_YIELD_SYMBOL;'));
  assert.ok(box.includes('select.onchange = () => openSelection(browseSource, null, select.value);'));
});

test('查看 and 加入自选 act on the browsing source', () => {
  assert.ok(js.includes("openSelection(browseSource, browseMarket(), browseSource === YIELD_SOURCE ? $('m-yield').value : $('m-symbol').value)"));
  const add = /\$\('m-add'\)\.onclick = \(\) => \{([\s\S]*?)\n  \};/.exec(js)?.[1] ?? '';
  assert.ok(add.includes('const nextSource = browseSource, nextMarket = browseMarket();'), 'the button reads browseMarket()');
  assert.ok(add.includes("const input = nextSource === YIELD_SOURCE ? $('m-yield').value : $('m-symbol').value;"));
  assert.ok(add.includes('if (isYieldSource(nextSource) && !normalizeYieldSymbol(input))'));
  assert.ok(add.includes('if (!isYieldSource(nextSource) && !symbolOf(nextSource, nextMarket, input))'));
  assert.ok(add.includes('addWatch(nextSource, nextMarket, input);'), 'the typed instrument is what gets added');
  // addWatch builds the row from those arguments instead of the chart's instrument.
  const addWatch = body('addWatch');
  assert.ok(addWatch.includes('const wanted = normalizeMarket(nextSource, nextMarket);'));
  assert.ok(addWatch.includes('const name = symbolOf(nextSource, wanted, input);'));
  assert.ok(addWatch.includes('watchItem({ source: nextSource, market: wanted, symbol: name })'));
  assert.ok(!addWatch.includes('watchItem({ source, market, symbol })'), 'no longer the chart instrument');
});

// --- The right column -----------------------------------------------------------------------------------------------

test('the product list reads browseSource, never the chart source', () => {
  // The tab label is the browsing venue's.
  assert.ok(body('paintAside').includes('button.textContent = sourceLabel(browseSource);'));
  assert.ok(body('productList').includes('if (browseSource === YIELD_SOURCE) {'));
  const paint = body('paintProducts');
  assert.ok(paint.includes('const markets = marketsOf(browseSource);'), 'the 合约 / 现货 sub-tabs follow the browse source');
  assert.ok(paint.includes('isYieldSource(browseSource) ?'));
  assert.ok(paint.includes("const categoriesOn = browseSource === BINANCE_SOURCE && listMarket === 'swap';"));
  const row = body('productRow');
  assert.ok(row.includes('watchItem({ source: browseSource, market: isYieldSource(browseSource) ? null : listMarket, symbol: row.symbol })'));
  assert.ok(row.includes('instrumentName(browseSource, row.symbol)'));
  assert.ok(row.includes('openSelection(browseSource, isYieldSource(browseSource) ? null : listMarket, row.symbol)'));
  const request = /const productRequest = \(\) => \(\{([\s\S]*?)\}\);/.exec(js)?.[1] ?? '';
  assert.ok(request.includes('source: browseSource,'));
  assert.ok(request.includes('market: isYieldSource(browseSource) ? null : listMarket,'));
  assert.ok(request.includes('key: `${browseSource}|${isYieldSource(browseSource) ? \'\' : listMarket}`'));
  assert.ok(body('ensureBinanceCategories').includes("if (browseSource !== BINANCE_SOURCE || listMarket !== 'swap') return;"));
  // The load itself reads the request, so it never disagrees with the list on screen.
  assert.ok(body('loadProducts').includes('const request = productRequest();'));
});

test('the product list polling follows the browsing source', () => {
  // Only a venue with a ticker list (Binance / OKX / Deepcoin) polls every 10 s: the CNBC lists are read by the 15 s
  // quote poll instead.
  assert.ok(body('syncTickerPolling').includes("(asideTab === 'products' && browseSource !== YIELD_SOURCE && hasMarkets(browseSource))"));
  assert.ok(body('pollTickers').includes("if (asideTab === 'products' && browseSource !== YIELD_SOURCE && hasMarkets(browseSource)) await loadProducts();"));
  const deepcoin = body('refreshDeepcoinQuotes', 'async function refreshDeepcoinQuotes\\(');
  assert.ok(deepcoin.includes("if (asideTab === 'products' && browseSource === DEEPCOIN_SOURCE && listMarket) markets.add(listMarket);"));
  assert.ok(deepcoin.includes('if (venueMarket === listMarket && browseSource === DEEPCOIN_SOURCE && asideTab === \'products\') {'));
  assert.ok(deepcoin.includes('productVenue = `${browseSource}|${listMarket}`;'));
});

// --- What stays on the chart's own source ---------------------------------------------------------------------------

test('the chart, the fills, the notes and the conditional orders stay on their own source', () => {
  // A switch of the dropdown must not repaint or reload any of these: only sourceLabel / the chart's state do.
  assert.ok(js.includes('const noteId = () => noteIdentity(source, market, symbol);'));
  assert.ok(js.includes('const fillsCharts = () => !isCnbcSource(source);'));
  assert.ok(js.includes('const body = fillsRequest(source, market, symbol, begin, null, have);'));
  assert.ok(js.includes('const support = indicatorSourceCheck({ source, market, symbol });'));
  assert.ok(js.includes('const snapshot = snapshotOf(candles, time, panel.interval, isYieldSource(source) || panel.tf === \'1M\');'));
  assert.ok(js.includes('write(MARKET_KEYS.symbol, JSON.stringify({ source, market, symbol }));'));
  // The watchlist row highlight is the chart's instrument, not the one being browsed.
  assert.ok(/row\.setAttribute\('aria-pressed', String\(item\.source === source && item\.symbol === symbol/.test(js));
  assert.ok(js.includes('const pageCaption = () => `${symbol} · ${sourceLabel(source)}'));
});
