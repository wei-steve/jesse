// 币安传统金融合约的中文名备注 (T-tradfi-cn-names): the table covers every TradFi base asset of `/fapi/v1/exchangeInfo`,
// the lookup stays empty for other venues and for ordinary crypto pairs, the search box finds a contract by its Chinese
// name, and market.mjs / review.css actually wire the two into the list and the watchlist.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { TRADFI_CN_NAMES, tradfiCnName } from '../jesse/static/review/tradfi-names.mjs';
import { filterProducts } from '../jesse/static/review/market-data.mjs';

const dir = new URL('../jesse/static/review/', import.meta.url);
const read = name => readFileSync(new URL(name, dir), 'utf8');

// Every `baseAsset` whose `underlyingSubType` contains TradFi on 2026-11-26, plus PREDICT (a pre-IPO listing the table
// keeps even though the venue dropped it). A new listing has to be added here and named in the table.
const TRADFI_BASES = `AAOI AAPL ABBV ACN ADBE AGPU AKAM ALAB AMAT AMC AMD AMDL AMGN AMZN ANET ANT ANTHROPIC APLD APP ARM
ARTY ASML ASTS AVGO AXTI BABA BAC BBX BE BITO BMNR BNC BOT BRKB BSP BWET BX BYD BZ CAT CBRS CCJ CEG CIEN CL COHR COIN
COPPER COST CRCL CRDO CRM CRML CRWD CRWV CSCO CSOPSAMSUNG2L CSOPSKHYNIX2L CVNA CXMT CYPH DDOG DELL DIS DJT DKNG DRAM
EBAY EIDO EQT ETN EWJ EWT EWY EWZ EWZS FLEX FLNC FRHC FWDI GDX GEV GIGADEV GLW GME GOOGL GPRO GS GTLB HANMI HD HIMS
HK0625 HK0700 HK0992 HK1810 HK1888 HOOD HPE HUT HYUNDAI IBIT IBKR IBM IGV INTC INTW IONQ IREN IWM JNJ JPM KLAC KO
KODEX200 KORU KSTR KUAISHOU LGELECTRONICS LITE LLY LRCX LYTE MARA MCD MDB MDT MEITUAN MELI META MINIMAX MOONSHOT MP
MRK MRNA MRVL MSFT MSTR MSTU MU MUU MVLL NATGAS NAVER NBIS NET NFLX NIO NKE NOK NOW NU NVDA NVDL NVO OKLO ONDS OPENAI
ORCL OURA OXY PANW PATH PAYP PDD PENG PFE PLTR POPMART PREDICT PYPL QCOM QNTX QQQ RAM RDDT RDW RIVN RKLB RUM SAMSUNG
SAMSUNGEM SECZ SHAZ SHOP SKDD SKHY SKHYNIX SKUU SMCI SMH SMR SNDK SNOW SNPS SNXX SOFI SONY SOXL SOXS SOXX SPCX SPY
SQQQ STM STRC STXX TBT TEAM TEM TENCENT TER TMF TQQQ TSLA TSLL TSM TTWO TWST TXN TZA UBER UNH UNITREE URNM USAR
USDBRL USDEX UVXY V VKTX VRT VST WDC WEN WMT XAG XAU XBI XIAOMI XLE XOM XPD XPT ZCSH ZHIPU ZHONGJI ZM ZS`.split(/\s+/);

// --- The table ----------------------------------------------------------------------------------------------------

test('the table names the commodities, the pre-IPO listings and the Hang Seng / KOSPI names', () => {
  assert.equal(TRADFI_CN_NAMES.XAU, '现货黄金');
  assert.equal(TRADFI_CN_NAMES.XAG, '现货白银');
  assert.equal(TRADFI_CN_NAMES.COPPER, '铜');
  assert.equal(TRADFI_CN_NAMES.CL, 'WTI原油');
  assert.equal(TRADFI_CN_NAMES.BZ, '布伦特原油');
  assert.equal(TRADFI_CN_NAMES.NATGAS, '天然气');
  assert.equal(TRADFI_CN_NAMES.USDBRL, '美元/巴西雷亚尔');
  assert.equal(TRADFI_CN_NAMES.CXMT, '长鑫存储');
  assert.equal(TRADFI_CN_NAMES.UNITREE, '宇树科技');
  assert.equal(TRADFI_CN_NAMES.OPENAI, 'OpenAI');
  assert.equal(TRADFI_CN_NAMES.MOONSHOT, '月之暗面(Kimi)');
  assert.equal(TRADFI_CN_NAMES.HK0700, '腾讯控股');
  assert.equal(TRADFI_CN_NAMES.TENCENT, '腾讯控股');
  assert.equal(TRADFI_CN_NAMES.POPMART, '泡泡玛特');
  assert.equal(TRADFI_CN_NAMES.SKHYNIX, 'SK海力士');
  assert.equal(TRADFI_CN_NAMES.SAMSUNG, '三星电子');
  assert.equal(TRADFI_CN_NAMES.KODEX200, '韩国200 ETF');
  assert.equal(TRADFI_CN_NAMES.BYD, '比亚迪');
});

test('the table names the US stocks and ETFs the owner asked for', () => {
  const wanted = {
    NVDA: '英伟达', MU: '美光科技', ANT: 'Anthropic', AMD: '超威半导体', AAPL: '苹果', SPCX: 'SpaceX',
    AMZN: '亚马逊', TSLA: '特斯拉', MSFT: '微软', GOOGL: '谷歌', META: 'Meta(脸书)', AVGO: '博通',
    TSM: '台积电', INTC: '英特尔', QCOM: '高通', ARM: 'Arm芯片', ASML: '阿斯麦', SMCI: '超微电脑',
    PLTR: 'Palantir', COIN: 'Coinbase', MSTR: '微策略', QQQ: '纳指100 ETF', SPY: '标普500 ETF',
    SOXL: '3倍做多半导体', NVDL: '2倍做多英伟达', TQQQ: '3倍做多纳指', SQQQ: '3倍做空纳指',
    BABA: '阿里巴巴', PDD: '拼多多', NIO: '蔚来', SONY: '索尼', JPM: '摩根大通', GS: '高盛',
    XOM: '埃克森美孚', LLY: '礼来制药', UNH: '联合健康', RKLB: '火箭实验室',
  };
  for (const [base, name] of Object.entries(wanted)) {
    assert.equal(TRADFI_CN_NAMES[base], name, base);
  }
});

test('every TradFi base asset of the venue has a name, and no name is blank', () => {
  assert.ok(TRADFI_BASES.length >= 240, 'the venue lists a large TradFi family');
  for (const base of TRADFI_BASES) {
    assert.ok(base in TRADFI_CN_NAMES, `${base} has a Chinese name`);
    assert.ok(String(TRADFI_CN_NAMES[base]).trim().length > 0, `${base} is not blank`);
    assert.ok(TRADFI_CN_NAMES[base].length <= 16, `${base} stays short enough for one line`);
  }
  // Only the companies whose own name is the ticker (IBM) repeat it; every other listing carries a real word.
  const sameAsCode = Object.entries(TRADFI_CN_NAMES).filter(([base, name]) => name === base).map(([base]) => base);
  assert.deepEqual(sameAsCode, ['IBM']);
});

// --- The lookup ---------------------------------------------------------------------------------------------------

test('a Binance TradFi contract maps to its name, with or without the USDT suffix', () => {
  for (const [symbol, name] of [['NVDAUSDT', '英伟达'], ['MUUSDT', '美光科技'], ['ANTUSDT', 'Anthropic'],
    ['SPCXUSDT', 'SpaceX'], ['QQQUSDT', '纳指100 ETF'], ['CLUSDT', 'WTI原油'], ['XAUUSDT', '现货黄金'],
    ['TSLAUSDT', '特斯拉'], ['AAPLUSDT', '苹果'], ['MSFTUSDT', '微软'], ['nvdaUSDT', '英伟达'], ['NVDA', '英伟达']]) {
    assert.equal(tradfiCnName('binance', symbol), name, symbol);
  }
});

test('another venue or an ordinary crypto pair gets no label at all', () => {
  for (const source of ['deepcoin', 'okx', '', null, undefined, 'us-yields']) {
    assert.equal(tradfiCnName(source, 'NVDAUSDT'), '', String(source));
  }
  for (const symbol of ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'PEPEUSDT', '', null, undefined]) {
    assert.equal(tradfiCnName('binance', symbol), '', String(symbol));
  }
});

// --- The search box ------------------------------------------------------------------------------------------------

const rows = [{ symbol: 'NVDAUSDT' }, { symbol: 'BTCUSDT' }, { symbol: 'CLUSDT' }, { symbol: 'QQQUSDT' }];
const byName = query => filterProducts(rows, query, row => tradfiCnName('binance', row.symbol)).map(row => row.symbol);

test('typing a Chinese name finds the Binance contract', () => {
  assert.deepEqual(byName('英伟达'), ['NVDAUSDT']);
  assert.deepEqual(byName('原油'), ['CLUSDT']);
  assert.deepEqual(byName('纳指'), ['QQQUSDT']);
  assert.deepEqual(byName('伟达'), ['NVDAUSDT']);
});

test('the code still works, the result ignores case, and other venues stay unlabelled', () => {
  assert.deepEqual(byName('nvda'), ['NVDAUSDT']);
  assert.deepEqual(byName('NVDA'), ['NVDAUSDT']);
  // Without the lookup (OKX / Deepcoin) a Chinese query finds nothing, which is the point: they have no names.
  assert.deepEqual(filterProducts(rows, '英伟达').map(row => row.symbol), []);
  assert.deepEqual(byName('btc'), ['BTCUSDT'], 'an ordinary pair is still found by its code');
  assert.equal(byName('').length, rows.length, 'an empty query keeps the whole list');
  assert.deepEqual(filterProducts(null, '英伟达', () => '英伟达'), []);
});

test('row.name and row.base are searched too, whatever their case', () => {
  const named = [{ symbol: 'AAAUSDT', base: 'AAA', name: 'Apple Inc' }, { symbol: 'BBBUSDT', base: 'BBB' }];
  assert.deepEqual(filterProducts(named, 'apple').map(row => row.symbol), ['AAAUSDT']);
  assert.deepEqual(filterProducts(named, 'bbb').map(row => row.symbol), ['BBBUSDT']);
});

// --- What the page draws -------------------------------------------------------------------------------------------

test('market.mjs imports the table and labels the products and the watchlist', () => {
  const js = read('market.mjs');
  assert.match(js, /import \{ tradfiCnName \} from '\.\/tradfi-names\.mjs\?v=20261129d'/);
  // The product row: small grey name next to the code, the same text in the tooltip.
  const row = /function productRow\(row\) \{([\s\S]*?)\n\}/.exec(js)?.[1] ?? '';
  assert.ok(row.includes('const cn = tradfiCnName(browseSource, row.symbol);'), 'the row asks the table');
  assert.ok(row.includes("cnTag.className = 'watch-cn'"));
  assert.ok(row.includes('button.title = `${row.symbol}｜${cn}`'));
  // The watchlist row: one truncated line in the sub line, a hidden span when the venue has no name.
  const watch = /function paintWatchlist\(\) \{([\s\S]*?)\n\}/.exec(js)?.[1] ?? '';
  assert.ok(watch.includes('const cnName = tradfiCnName(item.source, item.symbol);'));
  assert.ok(watch.includes("cn.className = 'watch-cn'"));
  assert.ok(watch.includes('cn.hidden = !cnName'));
  assert.ok(watch.includes('sub.append(badge, cn, tag)'));
  assert.ok(watch.includes('button.title = `${item.symbol}｜${cnName}（${itemTag(item)}）`'));
  // The search box: the name reaches filterProducts, and Binance contracts say so in the placeholder.
  const paint = /function paintProducts\(\) \{([\s\S]*?)\n\}/.exec(js)?.[1] ?? '';
  assert.ok(paint.includes('row => tradfiCnName(browseSource, row.symbol)'));
  assert.ok(paint.includes("'搜索代码或名称，如 nvda / 英伟达'"));
});

test('review.css keeps the name on one grey line and hides it in the collapsed strip', () => {
  const css = read('review.css');
  const flat = css.replace(/\s+/g, ' ');
  // The base rule sits on its own line; a product row adds a capped variant of it.
  const cn = /^\.watch-cn\{([^}]*)\}/m.exec(css)?.[1] ?? '';
  for (const rule of ['font-size:10px', 'color:var(--text-meta)', 'white-space:nowrap', 'overflow:hidden',
    'text-overflow:ellipsis', 'min-width:0']) {
    assert.ok(cn.includes(rule), rule);
  }
  assert.match(flat, /\.market\.aside-collapsed \.watch-cn\{display:none\}/);
});
