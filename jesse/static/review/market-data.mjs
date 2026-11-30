// Pure helpers of the market page (market.mjs): the exchange request URLs of Binance / OKX / Deepcoin, REST rows ->
// candles, the product list (`tickers`) of each venue, the merge that keeps loaded history while refreshing, the
// `@miniTicker` quotes of the watchlist, and what localStorage holds.
// No DOM, no fetch, no websocket: tests/review-market-data.test.mjs runs every function in this file with node.
import { BINANCE_SOURCE, DEFAULT_MARKET, DEFAULT_SOURCE, DEFAULT_YIELD_SYMBOLS, OKX_SOURCE, YIELD_SOURCE, MARKETS,
  aggregateCandles, barOpen, candleRequest, defaultSymbolOf, migrateSource, normalizeMarket, normalizeSymbol,
  symbolOf } from './market-sources.mjs?v=20261129d';

// Binance USDTⓈ-M futures, public and CORS-open (`access-control-allow-origin: *`), so the browser talks to the
// exchange directly: any USDT perpetual can be watched, nothing has to be imported into Jesse's database and no
// Jesse endpoint is involved. Spot is the same API on the other host (api.binance.com, `v3` instead of `fapi/v1`).
const KLINE_API = 'https://fapi.binance.com/fapi/v1/klines';
const SPOT_KLINE_API = 'https://api.binance.com/api/v3/klines';
// OKX answers with CORS echoing the origin, so it is read directly too. `candles` serves the newest 1440 bars of a
// timeframe at most 300 at a time; anything older comes from `history-candles` (100 at a time).
const OKX_API = 'https://www.okx.com/api/v5/market';
export const OKX_LIMIT = 300;
export const OKX_HISTORY_LIMIT = 100;

// CNBC is CORS-open too (`access-control-allow-origin: *`), so the treasury yields are read straight from the browser
// (T-55): its chart endpoint serves `1D` (one-minute bars of the current session) through `6M` (daily, about three
// years) of the Tradeweb feed, and its quote endpoint takes every maturity of the list in one request.
const CNBC_CHART_API = 'https://ts-api.cnbc.com/harmony/app/charts';
const CNBC_QUOTE_API = 'https://quote.cnbc.com/quote-html-webservice/restQuote/symbolType/symbol';

/** The CNBC chart request of one range (`1D` / `5D` / `6M`) of one maturity, in CNBC's spelling (`US2Y`). */
export const cnbcChartUrl = (cnbcSymbol, range) => `${CNBC_CHART_API}/${encodeURIComponent(String(range ?? '1D'))}.json`
  + `?symbol=${encodeURIComponent(String(cnbcSymbol ?? ''))}`;

/** One CNBC quote request for every yield on screen (`['US2Y', 'US10Y']`), the codes joined with `|`. */
export const cnbcQuoteUrl = codes => {
  const list = (Array.isArray(codes) ? codes : []).map(code => String(code ?? '').trim()).filter(Boolean);
  if (!list.length) return null;
  return `${CNBC_QUOTE_API}?symbols=${encodeURIComponent(list.join('|'))}`
    + '&requestMethod=itv&noform=1&partnerId=2&fund=1&exthrs=1&output=json';
};

// Deepcoin does not send CORS headers: its candles and tickers go through Jesse (see market.mjs).
export const PROXY_CANDLES = '/review/market/candles';
export const PROXY_TICKERS = '/review/market/tickers';

// `@miniTicker` exists on both Binance markets, on different hosts: the rows of each source come from its own venue.
const QUOTE_STREAMS = {
  'Binance Perpetual Futures': 'wss://fstream.binance.com/market/stream?streams=',
  'Binance Spot': 'wss://stream.binance.com:9443/stream?streams=',
};
const DEFAULT_QUOTE_EXCHANGE = 'Binance Perpetual Futures';

// One REST page is the exchange's maximum for that venue ("limit"). 5000 bars per timeframe is the most this page
// keeps: earlier pages are only requested while a chart is under it, and a live catch-up keeps the newest bars.
export const KLINE_LIMIT = 1000;
export const BINANCE_FAPI_MAX_LIMIT = 1500;
export const MAX_BARS = 5000;
/** The page size one request may ask of `source` (`OKX_LIMIT` for OKX, 1000 elsewhere). */
export const pageSizeOf = source => (source === OKX_SOURCE ? OKX_LIMIT : KLINE_LIMIT);
/** Rows the product list draws at first; 「显示更多」 adds another page. */
export const PRODUCT_PAGE = 200;

export const MARKET_TIMEFRAMES = ['1m', '3m', '5m', '15m', '30m', '1h', '4h', '1D', '1W', '1M'];
export const DEFAULT_TIMEFRAMES = ['4h', '1h', '15m', '5m'];
// One entry per watchlist row, with the source and market it belongs to; the yields are seeded once by the page (the
// four the owner had on screen), after that the list is only what he saved.
export const DEFAULT_WATCHLIST = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'BNBUSDT', 'XRPUSDT', 'DOGEUSDT']
  .map(symbol => ({ source: DEFAULT_SOURCE, market: DEFAULT_MARKET, symbol }));
export const MAX_WATCHLIST = 20;
export const DEFAULT_SYMBOL = 'BTCUSDT';
// One key per saved choice; the market page has its own namespace so it never collides with the finder's form.
// `symbol` holds the whole selection (`{source, market, symbol}`), `source` the dropdown on its own, `yields` remembers
// that the four default yields were added once (so deleting them keeps them deleted), `aside` which of the two left
// column tabs was last open, `asideCollapsed` whether the watchlist sidebar is collapsed to the compact strip,
// `listMarket` the contract / spot sub-tab of the product list.
export const MARKET_KEYS = { symbol: 'jesse.market.symbol.v1', source: 'jesse.market.source.v1',
  watchlist: 'jesse.market.watchlist.v1', timeframes: 'jesse.market.timeframes.v1',
  yieldSeed: 'jesse.market.yields.v1', aside: 'jesse.market.asidetab.v1',
  asideCollapsed: 'jesse.market.asideCollapsed.v1', listMarket: 'jesse.market.listmarket.v1',
  theme: 'jesse.market.theme.v1' };

// Binance spells the daily interval in lower case; every other timeframe of this page is the same in both.
const INTERVALS = { '1D': '1d' };
const MINUTES = { m: 1, h: 60, D: 1440, W: 10080 };

export const minutesOf = timeframe => {
  const match = /^(\d+)(m|h|D|W)$/.exec(timeframe ?? '');
  return match ? Number(match[1]) * MINUTES[match[2]] : 0;
};

// --- Crosshair ----------------------------------------------------------------------------------------------------
// The charts of the page share one crosshair: the pointer on one of them puts every other one at the same moment. The
// library reports no `time` while the pointer is in the empty space right of the newest candle, so that moment is
// derived from the pointer's logical position — and a timeframe whose newest bar is earlier still keeps its vertical
// line on its own newest bar instead of the whole crosshair being cleared.

/**
 * The moment the empty space right of the newest bar of a chart stands for. `logical` is the pointer's logical
 * position (`timeScale().coordinateToLogical(x)`), `lastIndex` / `lastTime` the newest bar's index and open time, and
 * `stepSeconds` that chart's bar length: one slot right of the newest bar is one bar later, rounded to the nearest
 * slot. null when any of them is unknown, or when the pointer is not past the newest bar (then the library gives a
 * real time). The yields are never derived: their session bars have no fixed step apart (see whitespaceHoverTime).
 */
export function hoverTimeInWhitespace({ logical, lastIndex, lastTime, stepSeconds } = {}) {
  if (![logical, lastIndex, lastTime, stepSeconds].every(value => Number.isFinite(value))) return null;
  if (stepSeconds <= 0 || logical <= lastIndex) return null;
  return lastTime + Math.round(logical - lastIndex) * stepSeconds;
}

/**
 * The bar a linked chart shows for `time`: that bar itself when the chart draws it (closed or still forming), its own
 * newest bar when `time` is past it (the pointer is right of the newest candle of a slower timeframe), and null when
 * the chart has nothing at that moment (before its oldest bar, or no bars at all).
 */
export function linkedBarTime(panel, time) {
  if (!panel || !Number.isFinite(time)) return null;
  const closed = panel.closes instanceof Map
    ? panel.closes.has(time) : Boolean(panel.closes) && Object.hasOwn(panel.closes, time);
  if (closed || panel.forming?.time === time) return time;
  const newest = Math.max(panel.forming?.time ?? -Infinity, panel.candles?.at(-1)?.time ?? -Infinity);
  return Number.isFinite(newest) && time > newest ? newest : null;
}

/**
 * What the owner typed -> the exchange's symbol: `btc`, `btc-usdt`, ` BTCUSDT ` and `btc/usdt` all become
 * `BTCUSDT`. Anything that cannot be a USDT perpetual gives '' (the page shows a hint instead of requesting it).
 */

/**
 * The klines request of one timeframe. `endTime` (milliseconds) asks for the page ending at that bar, which is how
 * earlier history is pulled; without it the newest bars come back.
 */
export function klinesUrl(symbol, timeframe, { limit = KLINE_LIMIT, endTime = null } = {}) {
  return `${KLINE_API}?${klineParams(symbol, timeframe, limit, endTime)}`;
}

/** The same page on `api.binance.com` (spot). Spot 1D defaults to `timeZone=8` unless `dayBoundary === 'utc'`. */
export function spotKlinesUrl(symbol, timeframe, { limit = KLINE_LIMIT, endTime = null, timeZone = null, dayBoundary = 'utc8' } = {}) {
  const tz = timeZone !== null ? timeZone : (timeframe === '1D' && dayBoundary !== 'utc' ? '8' : null);
  return `${SPOT_KLINE_API}?${klineParams(symbol, timeframe, limit, endTime, tz)}`;
}

function klineParams(symbol, timeframe, limit, endTime, timeZone = null) {
  const params = new URLSearchParams({ symbol: normalizeSymbol(symbol),
    interval: INTERVALS[timeframe] ?? String(timeframe ?? ''), limit: String(limit) });
  if (Number.isFinite(endTime)) params.set('endTime', String(Math.trunc(endTime)));
  if (timeZone !== null && timeZone !== undefined && timeZone !== '') params.set('timeZone', String(timeZone));
  return params;
}

/**
 * The OKX candles request of one timeframe: the newest page from `candles`, an older one from `history-candles`
 * (`after` = strictly older than that bar, which is what `before` means here). The interval is the display spelling
 * (`1h` -> `1H`, `1D` -> `1D` for UTC+8 daily), see candleRequest in market-sources.mjs.
 */
export function okxCandlesUrl(instId, timeframe, { limit = OKX_LIMIT, before = null, dayBoundary = 'utc8' } = {}) {
  const interval = candleRequest(OKX_SOURCE, timeframe, dayBoundary).interval;
  const path = Number.isFinite(before) ? 'history-candles' : 'candles';
  const size = Number.isFinite(before) ? Math.min(limit, OKX_HISTORY_LIMIT) : Math.min(limit, OKX_LIMIT);
  const params = new URLSearchParams({ instId: String(instId ?? ''), bar: interval, limit: String(size) });
  if (Number.isFinite(before)) params.set('after', String(Math.round(before * 1000)));
  return `${OKX_API}/${path}?${params}`;
}

/** `endTime` of the page before the oldest loaded bar: the REST filter is inclusive, so one millisecond earlier. */
export const endTimeBefore = earliestSeconds => Math.round(earliestSeconds * 1000) - 1;

/**
 * The REST URL of one source's klines page, or null when that source has no exchange URL the browser could read:
 * Deepcoin goes through `POST /review/market/candles`, and the treasury yields come from CNBC (`cnbcChartUrl`).
 */
export function klinesUrlFor(source, market, symbol, timeframe, options = {}) {
  const boundary = options.dayBoundary ?? 'utc8';
  if (source === BINANCE_SOURCE) {
    if (market === 'spot') return spotKlinesUrl(symbol, timeframe, options);
    // Binance futures /fapi/v1/klines ignores timeZone, so UTC+8 1D is synthesized from 8h bars (00/08/16 UTC).
    return klinesUrl(symbol, timeframe === '1D' && boundary !== 'utc' ? '8h' : timeframe, options);
  }
  if (source === OKX_SOURCE) return okxCandlesUrl(symbol, timeframe, options);
  return null;
}

/** The product list request of one venue: Binance's whole 24h ticker array, OKX's per-market ticker array, or null.
 * The yields have no product list of their own: their six rows are quoted by `cnbcQuoteUrl`. */
export function tickersUrlFor(source, market) {
  if (source === BINANCE_SOURCE) {
    return market === 'spot' ? 'https://api.binance.com/api/v3/ticker/24hr' : 'https://fapi.binance.com/fapi/v1/ticker/24hr';
  }
  if (source === OKX_SOURCE) return `${OKX_API}/tickers?${new URLSearchParams({ instType: market === 'spot' ? 'SPOT' : 'SWAP' })}`;
  return null;
}

/**
 * One REST row (`[openTimeMs, "o", "h", "l", "c", "v", closeTimeMs, …]`) as the candle the chart draws, or null for
 * a row that is not a sane OHLC bar. The last row of a klines answer is the bar the exchange is still building (its
 * close time is in the future): it is split off as `forming`, which is display only and never counted as closed.
 */
function rowCandle(row) {
  if (!Array.isArray(row) || row.length < 7) return null;
  const time = Math.floor(Number(row[0]) / 1000);
  const [open, high, low, close] = row.slice(1, 5).map(Number);
  if (![time, open, high, low, close].every(Number.isFinite) || time <= 0) return null;
  if (open <= 0 || high < Math.max(open, close) || low > Math.min(open, close)) return null;
  const volume = Number(row[5]);
  return { time, open, high, low, close, volume: Number.isFinite(volume) && volume >= 0 ? volume : 0 };
}

export function parseKlines(rows, nowMs = Date.now()) {
  const closed = [];
  let forming = null;
  for (const row of Array.isArray(rows) ? rows : []) {
    const candle = rowCandle(row);
    if (!candle) continue;
    if (Number(Number(row[6])) > nowMs) forming = candle;
    else closed.push(candle);
  }
  return { closed: mergeCandles(closed), forming };
}

/**
 * OKX's candles answer (`{code:'0', data:[[ts,o,h,l,c,vol,volCcy,volCcyQuote,confirm], …]}`, newest first) as the
 * charts draw it: oldest first, and the newest row as `forming` while `confirm` is 0 (the bar OKX is still building).
 * Only the newest row can be unconfirmed, so a 0 further down the list is treated as a closed bar.
 */
export function parseOkxCandles(payload) {
  const rows = Array.isArray(payload?.data) ? payload.data : [];
  if (String(payload?.code ?? '0') !== '0') return { closed: [], forming: null };
  const candles = [];
  for (const row of rows) {
    const candle = rowCandle(row);
    if (!candle) continue;
    candles.push({ candle, unconfirmed: row[8] === '0' || row[8] === 0 });
  }
  // OKX sends newest first; mergeCandles sorts and de-duplicates, so the order of the answer does not matter.
  const newest = candles[0];
  const closed = candles.filter((entry, index) => !(index === 0 && newest?.unconfirmed));
  return { closed: mergeCandles(closed.map(entry => entry.candle)),
    forming: newest?.unconfirmed ? newest.candle : null };
}

/**
 * Candles by open time, oldest first, later lists winning on a shared time: an older history page plus the newest
 * bars a refresh returned in one array, without duplicates and without a second copy of a bar that closed meanwhile.
 */
export function mergeCandles(...lists) {
  const byTime = new Map();
  for (const list of lists) {
    for (const candle of Array.isArray(list) ? list : []) {
      if (Number.isFinite(candle?.time)) byTime.set(candle.time, candle);
    }
  }
  return [...byTime.values()].sort((a, b) => a.time - b.time);
}

/**
 * What the newest closed bar of a poll means for a panel that already shows candles: `'append'` for a newer bar,
 * `'replace'` when the venue rewrote the bar the panel already has (Deepcoin keeps correcting the last seconds of a
 * bar for a few seconds after it closed), `null` when the panel is already in step or the bar is older.
 * `last` is the panel's newest closed candle (undefined / null before the first one).
 */
export function closedCorrection(last, newest) {
  if (!Number.isFinite(newest?.time)) return null;
  if (!Number.isFinite(last?.time)) return 'append';
  if (newest.time > last.time) return 'append';
  if (newest.time < last.time) return null;
  const changed = field => Number.isFinite(last[field]) && Number.isFinite(newest[field]) && newest[field] !== last[field];
  return ['open', 'high', 'low', 'close', 'volume'].some(changed) ? 'replace' : null;
}

/**
 * The forming bar of a bucketed panel (Deepcoin's 3m, built from 1m bars): the 1m bars of the bucket the forming bar
 * belongs to, plus the forming bar itself. `closed` loses that half-built bucket — it is not a closed bar yet.
 *
 * A bucket is closed only when it is complete AND its window has passed (`nowSeconds`). Deepcoin hands back its newest
 * 1m bar as closed while the next one is not listed yet (its window passed, the next bar takes up to ~2 s to appear),
 * which used to make a bucket that held a single minute look finished: the page appended that half-built bar as closed
 * and could never correct it afterwards (2026-11-23). With no forming bar and time left in the newest bucket, that
 * bucket becomes the forming bar. The oldest bucket of a page is dropped when the page starts in the middle of it — its
 * open is not the bucket's open, and the next page cannot complete it either.
 */
export function aggregateAnswer(closed, forming, minutes, nowSeconds = Date.now() / 1000) {
  const list = Array.isArray(closed) ? closed : [];
  if (!Number.isInteger(minutes) || minutes <= 0) return { closed: list, forming };
  if (minutes === 1) return { closed: list, forming };
  const width = minutes * 60;
  const buckets = aggregateCandles([...list, ...(forming ? [forming] : [])], minutes);
  let formingStart = forming ? Math.floor(forming.time / width) * width : null;
  if (formingStart === null && buckets.length && buckets.at(-1).time + width > nowSeconds) {
    formingStart = buckets.at(-1).time;
  }
  const closedBuckets = buckets.filter(bucket => bucket.time !== formingStart);
  // Only the leading bucket can be cut by the page: the first 1m bar decides (the list is oldest first).
  const firstTime = list.reduce((oldest, candle) => (Number.isFinite(candle?.time) && candle.time < oldest ? candle.time : oldest), Infinity);
  if (closedBuckets.length && firstTime !== Infinity && firstTime > closedBuckets[0].time) closedBuckets.shift();
  return { closed: closedBuckets, forming:
    formingStart === null ? null : buckets.find(bucket => bucket.time === formingStart) ?? forming };
}

function aggregateDayBars(dayTime, bars) {
  let high = -Infinity, low = Infinity, volume = 0;
  for (const bar of bars) {
    if (bar.high > high) high = bar.high;
    if (bar.low < low) low = bar.low;
    if (Number.isFinite(bar.volume) && bar.volume >= 0) volume += bar.volume;
  }
  return { time: dayTime, open: bars[0].open, high, low, close: bars[bars.length - 1].close, volume };
}

/**
 * Synthesizes Beijing-day (UTC+8, opening at 16:00 UTC) 1D candles from 8h bars (00:00, 08:00, 16:00 UTC).
 * A Beijing day is closed only when all 3 of its 8h bars are closed; older incomplete days are omitted.
 * When `forming8h` is present, that day (its closed 8h bars + `forming8h`) becomes `forming`; otherwise an incomplete
 * latest day in `closed8h` (< 3 bars) is returned as `forming`.
 */
export function synthesizeBeijingDailyFrom8h(closed8h, forming8h = null) {
  const closedList = mergeCandles(Array.isArray(closed8h) ? closed8h : []);
  const byDay = new Map();
  for (const bar of closedList) {
    const day = barOpen(bar.time, 1440, BINANCE_SOURCE);
    let list = byDay.get(day);
    if (!list) { list = []; byDay.set(day, list); }
    list.push(bar);
  }
  const days = [...byDay.keys()].sort((a, b) => a - b);
  const formingDay = forming8h && Number.isFinite(forming8h.time)
    ? barOpen(forming8h.time, 1440, BINANCE_SOURCE) : null;
  const latestDay = days.length ? days[days.length - 1] : null;
  const closed = [];
  for (const day of days) {
    if (formingDay !== null && day === formingDay) continue;
    const bars = byDay.get(day);
    if (bars.length === 3) closed.push(aggregateDayBars(day, bars));
  }
  let forming = null;
  if (formingDay !== null) {
    const base = (byDay.get(formingDay) ?? []).filter(bar => bar.time < forming8h.time);
    forming = aggregateDayBars(formingDay, [...base, forming8h]);
  } else if (latestDay !== null) {
    const latestBars = byDay.get(latestDay);
    if (latestBars.length < 3) forming = aggregateDayBars(latestDay, latestBars);
  }
  return { closed, forming };
}
// --- Product list -------------------------------------------------------------------------------------------------
// The left column's second tab: every USDT product of a venue, biggest 24h turnover first.

const finite = value => {
  const number = Number(value);
  return Number.isFinite(number) ? number : NaN;
};

/** A ticker row as the list draws it; `change` is relative (0.012 = +1.2%), null without an open price. */
const tickerRow = (symbol, last, open, quoteVolume) => {
  if (!symbol || !Number.isFinite(last) || last <= 0) return null;
  return { symbol: String(symbol).toUpperCase(), last,
    change: Number.isFinite(open) && open > 0 ? (last - open) / open : null,
    quoteVolume: Number.isFinite(quoteVolume) ? quoteVolume : 0 };
};

/**
 * One venue's ticker answer as `[{symbol, last, change, quoteVolume}]`, USDT pairs only, biggest turnover first.
 * Binance answers the whole array (1.9 MB on spot) with `lastPrice` / `openPrice` / `quoteVolume`; OKX and Deepcoin
 * answer `{code:'0', data:[{instId, last, open24h, volCcy24h}]}` per market, and both list non-USDT pairs too.
 */
export function tickerRows(source, market, payload) {
  const rows = [];
  if (source === BINANCE_SOURCE) {
    for (const entry of Array.isArray(payload) ? payload : []) {
      const symbol = String(entry?.symbol ?? '').toUpperCase();
      if (!symbol.endsWith('USDT')) continue;
      const row = tickerRow(symbol, finite(entry?.lastPrice), finite(entry?.openPrice), finite(entry?.quoteVolume));
      if (row) rows.push(row);
    }
  } else {
    const swap = market !== 'spot';
    for (const entry of Array.isArray(payload?.data) ? payload.data : []) {
      const symbol = String(entry?.instId ?? '').toUpperCase();
      // `BTC-USDT-SWAP` is a perpetual, `BTC-USDT` the spot pair; the venue lists USD / USDC pairs next to them.
      if (swap ? !symbol.endsWith('-USDT-SWAP') : !(symbol.endsWith('-USDT'))) continue;
      const row = tickerRow(symbol, finite(entry?.last), finite(entry?.open24h), finite(entry?.volCcy24h));
      if (row) rows.push(row);
    }
  }
  return orderProducts(rows);
}

/** Biggest 24h turnover first, ties by name: the owner scans from the top of the list. */
export function orderProducts(rows) {
  return [...(Array.isArray(rows) ? rows : [])]
    .sort((a, b) => (b.quoteVolume - a.quoteVolume) || String(a.symbol).localeCompare(String(b.symbol)));
}

/**
 * The rows of the product list that match what was typed in the search box. A symbol is compared with the dashes and
 * spaces dropped (`sol-usdt` finds `SOL-USDT-SWAP`); `row.base`, `row.name` and `nameOf(row)` are matched as plain
 * text, so the Chinese name of a Binance TradFi contract (`英伟达`) finds it just like its code does. `nameOf` is the
 * page's lookup (`row => tradfiCnName(source, row.symbol)`), kept as a parameter so this module stays pure.
 */
export function filterProducts(rows, query, nameOf = null) {
  const text = String(query ?? '').trim().toLowerCase();
  const wanted = text.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!text) return Array.isArray(rows) ? rows : [];
  return (Array.isArray(rows) ? rows : []).filter(row => {
    if (wanted && String(row?.symbol ?? '').replace(/[^A-Z0-9]/g, '').toUpperCase().includes(wanted)) return true;
    for (const value of [row?.base, row?.name, typeof nameOf === 'function' ? nameOf(row) : '']) {
      if (String(value ?? '').toLowerCase().includes(text)) return true;
    }
    return false;
  });
}

// --- Binance product categories ------------------------------------------------------------------------------------
// Binance's contract list is one flat array, but the venue's own app groups it: `underlyingType` (COIN, EQUITY,
// HK_EQUITY, …) is the broad family and `underlyingSubType` (Crypto, TradFi, Alpha, DeFi, Meme, …) the sector. Both come
// from one public CORS-open endpoint, so the browser reads the grouping once per session instead of a hand-kept list.
export const BINANCE_EXCHANGE_INFO_URL = 'https://fapi.binance.com/fapi/v1/exchangeInfo';

/** The first level of the product list: 全部 plus the families the venue itself labels. */
export const BINANCE_PRODUCT_GROUPS = [
  { id: 'all', label: '全部' },
  { id: 'crypto', label: '加密货币' },
  { id: 'tradfi', label: '传统金融' },
  { id: 'commodity', label: '大宗商品' },
  { id: 'alpha', label: 'Alpha' },
];

/** The second level (the fast filter under a family); a family without an entry has no sub-row. */
export const BINANCE_PRODUCT_SUBS = {
  tradfi: [{ id: 'all', label: '全部' }, { id: 'us', label: '美股·ETF' }, { id: 'hk', label: '港股' },
    { id: 'kr', label: '韩股' }, { id: 'pre', label: '盘前' }],
  crypto: [{ id: 'all', label: '全部' }, { id: 'AI', label: 'AI' }, { id: 'Meme', label: 'Meme' },
    { id: 'DeFi', label: 'DeFi' }, { id: 'Layer-1', label: 'L1' }, { id: 'Layer-2', label: 'L2' },
    { id: 'RWA', label: 'RWA' }],
};

// `underlyingType` values that belong to 传统金融 even when the venue leaves them out of `underlyingSubType`.
const TRADFI_TYPES = ['EQUITY', 'HK_EQUITY', 'KR_EQUITY', 'CN_EQUITY', 'COMMODITY', 'PREMARKET', 'FX'];

/**
 * `GET /fapi/v1/exchangeInfo` as `Map<symbol, {type, subs}>`: the contract's `underlyingType` and its
 * `underlyingSubType` list. Entries without a symbol (or without either label) are skipped — the list only needs the
 * ones it can classify.
 */
export function parseBinanceCategories(payload) {
  const categories = new Map();
  for (const entry of Array.isArray(payload?.symbols) ? payload.symbols : []) {
    const symbol = String(entry?.symbol ?? '').trim().toUpperCase();
    const type = String(entry?.underlyingType ?? '').trim();
    const subs = (Array.isArray(entry?.underlyingSubType) ? entry.underlyingSubType : [])
      .map(sub => String(sub ?? '').trim()).filter(Boolean);
    if (!symbol || (!type && !subs.length)) continue;
    categories.set(symbol, { type, subs });
  }
  return categories;
}

/**
 * Whether one product of the Binance contract list belongs to the picked family (`group`) and sub-filter (`sub`).
 * 「全部」 keeps everything, and a product with no metadata yet (the labels are still loading) only shows there.
 */
export function matchesBinanceCategory(meta, group, sub = 'all') {
  if (group === 'all') return true;
  if (!meta) return false;
  const type = String(meta.type ?? '');
  const subs = Array.isArray(meta.subs) ? meta.subs : [];
  if (group === 'commodity') return type === 'COMMODITY';
  if (group === 'alpha') return subs.includes('Alpha');
  if (group === 'tradfi') {
    if (!(subs.includes('TradFi') || TRADFI_TYPES.includes(type) || subs.includes('Pre-IPO'))) return false;
    if (sub === 'all') return true;
    if (sub === 'us') return type === 'EQUITY';
    if (sub === 'hk') return type === 'HK_EQUITY';
    if (sub === 'kr') return type === 'KR_EQUITY';
    if (sub === 'pre') return type === 'PREMARKET' || subs.includes('Pre-IPO');
    return false;
  }
  if (group === 'crypto') {
    if (!(type === 'COIN' || type === 'INDEX' || subs.includes('Crypto'))) return false;
    return sub === 'all' || subs.includes(sub);
  }
  return false;
}

/**
 * The product rows of the picked category, in list order. 「全部」 — and a session where the categories could not be
 * read — leaves the list untouched, so a failed request never empties the product list.
 */
export function filterProductsByCategory(rows, categories, group, sub = 'all') {
  const list = Array.isArray(rows) ? rows : [];
  if (group === 'all' || !categories?.size) return list;
  return list.filter(row => matchesBinanceCategory(categories.get(String(row?.symbol ?? '').toUpperCase()), group, sub));
}

/**
 * `POST /review/market/tickers` answer (Deepcoin: Jesse reads the venue because it sends no CORS headers) as the same
 * `[{symbol, last, change, quoteVolume}]` the direct venues produce.
 */
export function proxyTickerRows(payload) {
  const rows = [];
  for (const entry of Array.isArray(payload?.tickers) ? payload.tickers : []) {
    const row = tickerRow(String(entry?.symbol ?? '').toUpperCase(), finite(entry?.last), finite(entry?.open24h),
      finite(entry?.quoteVolume24h));
    if (row) rows.push(row);
  }
  return orderProducts(rows);
}

// --- Watchlist quotes ---------------------------------------------------------------------------------------------

/**
 * One `@miniTicker` message (combined stream: `{stream, data:{…}}`) as the watchlist row shows it: the last price and
 * the 24-hour change computed from the open (`(c - o) / o`), the pair of numbers the exchange itself puts in the
 * message. Null for anything else (a kline message, a malformed price).
 */
export function parseMiniTicker(message) {
  const data = message?.data ?? message;
  const symbol = String(data?.s ?? '').toUpperCase();
  const close = Number(data?.c);
  const open = Number(data?.o);
  if (!symbol || !Number.isFinite(close) || close <= 0) return null;
  return { symbol, price: close, change: Number.isFinite(open) && open > 0 ? (close - open) / open : null };
}

/** One combined miniTicker stream for a watchlist of one venue (the exchange allows several streams per socket). */
export function miniTickerStreamUrl(symbols, exchange = DEFAULT_QUOTE_EXCHANGE) {
  const base = QUOTE_STREAMS[exchange];
  const pairs = [...new Set((Array.isArray(symbols) ? symbols : []).map(normalizeSymbol).filter(Boolean))];
  return base && pairs.length ? `${base}${pairs.map(pair => `${pair.toLowerCase()}@miniTicker`).join('/')}` : null;
}

// --- Saved choices ------------------------------------------------------------------------------------------------

/**
 * A watchlist row: `{source, market, symbol}`. A bare string is the pre-T-53 format (there was only one source
 * then) and `binance-perp` / `binance-spot` are the pre-T-54 sources: both still restore. `symbol` is normalized per
 * source (a pair for an exchange, US03M…US30Y for the yields).
 */
export function watchItem(value) {
  // Only strings and objects: a number in a hand-edited file is junk, not a pair. `normalizeSymbol` would turn
  // `42` into `42USDT` (a real base name looks like that).
  if (typeof value === 'string') {
    const symbol = normalizeSymbol(value);
    return symbol ? { source: DEFAULT_SOURCE, market: DEFAULT_MARKET, symbol } : null;
  }
  if (!value || typeof value !== 'object') return null;
  const migrated = migrateSource(value.source);
  if (!migrated) return null;
  const source = migrated.source;
  const market = normalizeMarket(source, value.market ?? migrated.market);
  const symbol = symbolOf(source, market, value.symbol);
  return symbol ? { source, market, symbol } : null;
}

/** One row's identity (`binance|swap|BTCUSDT`): the same pair on another market or venue is another row. */
export const watchKey = item => `${item.source}|${item.market ?? ''}|${item.symbol}`;

export const sameWatchItem = (a, b) => !!a && !!b && a.source === b.source && a.symbol === b.symbol
  && (a.market ?? null) === (b.market ?? null);

/** Compare a watchlist row with the chart's selection (`{source, market, symbol}`). */
export const isSelected = (item, source, market, symbol) => item.source === source && item.symbol === symbol
  && (item.market ?? null) === (market ?? null);

/**
 * The saved watchlist. A broken or empty value falls back to the default list (an empty sidebar would look like the
 * page failed); entries are normalized and de-duplicated, so a hand-edited value still lands on real instruments.
 */
export function restoreWatchlist(serialized) {
  const fallback = DEFAULT_WATCHLIST.map(item => ({ ...item }));
  let value;
  try { value = JSON.parse(serialized); } catch { return fallback; }
  if (!Array.isArray(value)) return fallback;
  const list = [], seen = new Set();
  for (const raw of value) {
    const item = watchItem(raw);
    if (!item || seen.has(watchKey(item))) continue;
    seen.add(watchKey(item));
    list.push(item);
  }
  return list.length ? list.slice(0, MAX_WATCHLIST) : fallback;
}

/** The four default yields, appended to a list that does not have them yet (the page does this once). */
export function withDefaultYields(list) {
  let next = Array.isArray(list) ? [...list] : [];
  for (const symbol of DEFAULT_YIELD_SYMBOLS) {
    const item = { source: YIELD_SOURCE, market: null, symbol };
    if (next.some(existing => sameWatchItem(existing, item))) continue;
    next.push(item);
  }
  return next.slice(0, MAX_WATCHLIST);
}

export function addToWatchlist(list, input) {
  const current = Array.isArray(list) ? [...list] : [];
  const item = watchItem(input);
  if (!item || current.some(existing => sameWatchItem(existing, item))) return current;
  return [...current, item].slice(0, MAX_WATCHLIST);
}

/** The watchlist with the row at `from` moved to index `to` (the owner's own order, dragged by the handle). */
export function moveWatchItem(list, from, to) {
  const current = Array.isArray(list) ? [...list] : [];
  if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || from >= current.length || from === to) return current;
  const [item] = current.splice(from, 1);
  current.splice(Math.max(0, Math.min(current.length, to)), 0, item);
  return current;
}

export function removeFromWatchlist(list, input) {
  const item = watchItem(input);
  return (Array.isArray(list) ? list : []).filter(existing => !sameWatchItem(existing, item));
}

/**
 * The last chart on screen (`{source, market, symbol}`). Before T-53 the value was a bare pair string and there was
 * one source; before T-54 the source named a venue (`binance-perp`). Both still restore.
 */
export function restoreSelection(serialized) {
  let value;
  try { value = JSON.parse(serialized); } catch { value = serialized; }
  const item = watchItem(value);
  if (item) return item;
  return { source: DEFAULT_SOURCE, market: DEFAULT_MARKET, symbol: DEFAULT_SYMBOL };
}

/** A source's (and market's) default instrument, in that source's symbol shape. */
export const defaultSymbolFor = (source, market = null) => {
  const wanted = normalizeMarket(source, market);
  return symbolOf(source, wanted, defaultSymbolOf(source, wanted)) || DEFAULT_SYMBOL;
};

/** Only the timeframes this page can draw, smallest first (the same order the checkbox row uses). */
export function orderTimeframes(list) {
  return [...new Set((Array.isArray(list) ? list : []).filter(tf => MARKET_TIMEFRAMES.includes(tf)))]
    .sort((a, b) => MARKET_TIMEFRAMES.indexOf(a) - MARKET_TIMEFRAMES.indexOf(b));
}

/** The checked timeframes; nothing selected (or a broken value) means the default 4h / 1h / 15m / 5m. */
export function restoreTimeframes(serialized) {
  let value;
  try { value = JSON.parse(serialized); } catch { return [...DEFAULT_TIMEFRAMES]; }
  const list = orderTimeframes(value);
  return list.length ? list : [...DEFAULT_TIMEFRAMES];
}

// The phone shows ONE full-width chart and picks its timeframe from the top bar (T-mobile-single-chart), so its single
// choice lives in its own key: the desktop's multi-timeframe list (`MARKET_KEYS.timeframes`) is never overwritten by a
// tap on the phone's pills — the two screens keep their own picture of the same instrument.
export const MOBILE_TF_KEY = 'jesse.market.mobileTf.v1';

/**
 * The timeframe the phone draws: the saved one while it is still one this page can draw, otherwise the desktop list's
 * first timeframe (the phone opens on what is on the big screen), and `15m` when even that is unavailable.
 */
export function restoreMobileTimeframe(saved, desktopTimeframes) {
  const value = String(saved ?? '').trim();
  if (MARKET_TIMEFRAMES.includes(value)) return value;
  const first = Array.isArray(desktopTimeframes) ? desktopTimeframes[0] : null;
  return MARKET_TIMEFRAMES.includes(first) ? first : '15m';
}

/**
 * The timeframes `render()` builds: exactly one while the page is on a phone (its own `mobileTf`), and the whole
 * desktop selection otherwise. A copy is returned either way, so no caller can mutate the saved desktop list.
 */
export function activeTimeframesFor({ mobile, mobileTf, desktopTimeframes } = {}) {
  const desktop = Array.isArray(desktopTimeframes) ? desktopTimeframes : [];
  if (!mobile) return [...desktop];
  return [restoreMobileTimeframe(mobileTf, desktop)];
}

/** `watch` / `products` / `notes`: which of the left column's tabs was open. */
export const restoreAsideTab = serialized => {
  const raw = String(serialized ?? '').trim();
  return raw === 'products' || raw === 'notes' ? raw : 'watch';
};
/** Whether the left watchlist column is collapsed to the compact price-only strip (`'1'` = collapsed, default false). */
export const restoreAsideCollapsed = serialized => String(serialized ?? '').trim() === '1';
/** The product list's contract / spot sub-tab; a source without markets has none (null). */
export function restoreListMarket(serialized) {
  const raw = String(serialized ?? '').trim();
  return MARKETS.some(market => market.id === raw) ? raw : null;
}

export const THEME_MODES = ['light', 'dark', 'system'];
export const DEFAULT_THEME = 'light';

/** Parses a stored theme preference (`light` / `dark` / `system`), falling back to `light` for any invalid value. */
export function restoreTheme(serialized) {
  if (typeof serialized !== 'string') return DEFAULT_THEME;
  const raw = serialized.trim().toLowerCase();
  return THEME_MODES.includes(raw) ? raw : DEFAULT_THEME;
}

/** Resolves `light` / `dark` / `system` to the concrete `light` or `dark` theme given the OS preference. */
export function resolveTheme(mode, systemDark = false) {
  const normalized = restoreTheme(mode);
  if (normalized === 'system') return systemDark ? 'dark' : 'light';
  return normalized;
}

/** Cycles through `light` -> `dark` -> `system` -> `light`. */
export function nextTheme(mode) {
  const index = THEME_MODES.indexOf(restoreTheme(mode));
  return THEME_MODES[(index + 1) % THEME_MODES.length];
}

/**
 * A visible window after `added` bars were prepended: bar positions are indices, so every index moves right by the
 * number of new bars — that is what keeps the picture from jumping when an earlier page lands.
 */
export const shiftLogical = (range, added) => (range ? { from: range.from + added, to: range.to + added } : null);

// --- Cross-market breakout badge ----------------------------------------------------------------------------------

export const BREAKOUT_DAYS = 60;
const BREAKOUT_MIN_BARS = 20;

/** Whether a watchlist row shows the N-day high/low breakout badge (QQQ perpetual and all US treasury yields). */
export function isBreakoutWatched(item) {
  if (!item) return false;
  if (item.source === YIELD_SOURCE) return true;
  return item.source === BINANCE_SOURCE && (item.market ?? DEFAULT_MARKET) === 'swap' && item.symbol === 'QQQUSDT';
}

/**
 * Evaluates whether `price` breaks above the highest high or below the lowest low of the last `days` closed daily
 * bars. The trailing bar of `dailyBars` is always dropped as today's unclosed/forming bar; bars without `high`/`low`
 * (e.g. close-only yield series) fall back to `close`. Fewer than 20 closed bars yields `{state:'none'}`.
 */
export function breakoutStatus(dailyBars, price, days = BREAKOUT_DAYS) {
  if (!Number.isFinite(price)) return { state: 'none' };
  const n = Number.isInteger(days) && days > 0 ? days : BREAKOUT_DAYS;
  const closed = Array.isArray(dailyBars) ? dailyBars.slice(0, -1) : [];
  const valid = [];
  for (const bar of closed) {
    if (!bar || !Number.isFinite(bar.time)) continue;
    const close = Number(bar.close);
    const high = bar.high != null && bar.high !== '' ? Number(bar.high) : close;
    const low = bar.low != null && bar.low !== '' ? Number(bar.low) : close;
    if (!Number.isFinite(high) || !Number.isFinite(low)) continue;
    valid.push({ time: bar.time, high, low });
  }
  if (valid.length < Math.min(BREAKOUT_MIN_BARS, n)) return { state: 'none' };
  const window = valid.slice(-n);
  let maxHigh = -Infinity, highSince = null;
  let minLow = Infinity, lowSince = null;
  for (const bar of window) {
    if (bar.high > maxHigh) { maxHigh = bar.high; highSince = bar.time; }
    if (bar.low < minLow) { minLow = bar.low; lowSince = bar.time; }
  }
  if (price > maxHigh) return { state: 'high', level: maxHigh, since: highSince };
  if (price < minLow) return { state: 'low', level: minLow, since: lowSince };
  return { state: 'none' };
}

// ---- Price decimals ---------------------------------------------------------
// The chart library prints 2 decimals unless told otherwise, so a 0.01417 coin read 「0.01」. The decimals are read off
// the candles themselves, which works the same for every venue (no per-venue tick-size request).
const PRICE_DECIMALS_MIN = 2; // BTC-sized prices keep the two decimals they always had
const PRICE_DECIMALS_MAX = 10; // enough for the smallest quoted coins (1e-8 range) without printing float noise
const PRICE_SAMPLE_BARS = 500; // the newest bars are plenty to see the venue's tick; older ones may use a coarser one
const PRICE_WHOLE_FROM = 1000; // from here on more than 2 decimals is noise (index prints such as 21000.1234)

function decimalsOf(value) {
  for (let digits = 0; digits < PRICE_DECIMALS_MAX; digits += 1) {
    // Relative tolerance: aggregated bars can carry float dust such as 0.014170000000000002.
    if (Math.abs(value - Number(value.toFixed(digits))) <= Math.abs(value) * 1e-9) return digits;
  }
  return PRICE_DECIMALS_MAX;
}

export function pricePrecisionOf(candles) {
  let most = PRICE_DECIMALS_MIN, largest = 0;
  for (const candle of (candles ?? []).slice(-PRICE_SAMPLE_BARS)) {
    for (const value of [candle?.open, candle?.high, candle?.low, candle?.close]) {
      if (!Number.isFinite(value) || value === 0) continue;
      largest = Math.max(largest, Math.abs(value));
      most = Math.max(most, decimalsOf(value));
    }
  }
  return largest >= PRICE_WHOLE_FROM ? PRICE_DECIMALS_MIN : most;
}

/**
 * A price as text. With `precision` (a chart's own decimals) it prints exactly that many, like the chart's axis; without
 * it (watchlist, header) the size of the number decides: 2 from 1000, 2–4 from 1, six significant digits below 1.
 */
export function formatPrice(value, precision = null) {
  if (!Number.isFinite(value)) return '—';
  if (precision !== null) return value.toLocaleString('en-US', { minimumFractionDigits: precision, maximumFractionDigits: precision });
  const size = Math.abs(value);
  if (size >= 1) return value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: size >= PRICE_WHOLE_FROM ? 2 : 4 });
  return value.toLocaleString('en-US', { maximumSignificantDigits: 6 });
}

