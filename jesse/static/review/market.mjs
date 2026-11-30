// Market page: a clean multi-timeframe chart screen (「看行情」), with no signals, orders, labels or backtest
// content. Five sources (T-54, T-cnbc-us-equities): Binance (contract / spot), OKX (contract / spot), Deepcoin
// (contract / spot), the US treasury yields and 美股 / 指数 (QQQ with its pre- / post-market session, the Nasdaq-100
// future and indices, any US ticker). Binance, OKX and CNBC (the yields and the US equities) are CORS-open and read
// straight from the venue's public REST API in the browser — nothing is imported into Jesse's database — and the
// exchanges' public websockets keep them live: the forming bar, the last price, and the watchlist's quotes. Deepcoin
// sends no CORS headers, so its candles and tickers come from Jesse's own proxy (`POST /review/market/candles`,
// `/market/tickers`) and are polled. The two CNBC sources have no push at all: their one-minute series and one quote
// request are polled every 15 seconds.
// The chart behaviour (range linking, price zoom, snapshots) and the overlays (the review page's display settings)
// are reused from the review/finder modules instead of being reimplemented.
import { t as createChart } from './lightweight-charts.mjs?v=20261129d';
import { linkTimeRanges } from './data.mjs?v=20261129d';
import { enablePriceZoom } from './pricezoom.mjs?v=20261129d';
import { STORAGE_KEY, MARKET_STORAGE_KEY, INDICATORS, timeframeLabel, timeframeMinutes, marketPreferences } from './settings.mjs?v=20261129d';
import { calculateIndicator, formingTail } from './indicators.mjs?v=20261129d';
import { mountIndicatorEditor } from './controls.mjs?v=20261129d';
import { legendItems } from './market-legend.mjs?v=20261129d';
import { alignOiToBars, fetchOiHistory, formatOiValue, formatOiCompact, oiBaseOf, oiChangeSince, oiInstrument, oiPeriodFor, openOkxOiStream,
  startBinanceOiPoll, OI_SOURCES } from './market-oi.mjs?v=20261129d';
import { klineStreamUrl, streamUrl, openTicker, openKlines, openMessages, okxCandleChannels, openOkxKlines,
  openOkxTicker, openOkxTickers, openDeepcoinTicker, openDeepcoinTickers } from './live-price.mjs?v=20261129d';
import { addSnapshotButton, addMaximizeButton, captureCard, captureCurrentTab, captureGrid, openAnnotator,
  PageCaptureUnsupported, screenshotSaver, utcStamp } from './snapshot.mjs?v=20261129d';
import { CHART_HEIGHT_KEY, CHART_HEIGHTS, DEFAULT_CHART_HEIGHT, chartHeightOf } from './finder-data.mjs?v=20261129d';
import { BINANCE_SOURCE, DAY_BOUNDARY_KEY, DAY_BOUNDARY_UTC8, DEEPCOIN_SOURCE, MARKETS, MARKET_SOURCES, OKX_SOURCE,
  US_EQUITY_SOURCE, US_EQUITY_INSTRUMENTS, YIELD_SOURCE, YIELD_INSTRUMENTS, DEFAULT_YIELD_SYMBOL, YIELD_POLL_RANGE,
  aggregateCandles, barOpen, candleRequest,
  cnbcSymbolOf, dayOffsetSeconds, exchangeOf, hasMarkets, instrumentName, isCnbcSource, isUsEquitySource,
  isYieldSource, marketLabel, marketsOf, mergeYieldBars,
  mergeYieldDailyClose, normalizeDayBoundary, normalizeMarket, normalizeYieldSymbol, parseCnbcBars, parseCnbcEquityQuotes,
  parseCnbcQuote, parseMarketCandles, restoreDayBoundary, restoreSource, sessionIndicator, sessionTail, signedPoints,
  sourceLabel, symbolOf, synthesizeTimeframeFromDaily, yieldRequest }
  from './market-sources.mjs?v=20261129d';
import { BINANCE_EXCHANGE_INFO_URL, BINANCE_FAPI_MAX_LIMIT, BINANCE_PRODUCT_GROUPS, BINANCE_PRODUCT_SUBS, BREAKOUT_DAYS, MARKET_KEYS, MARKET_TIMEFRAMES, MAX_BARS, MAX_WATCHLIST, PRODUCT_PAGE, PROXY_CANDLES,
  PROXY_TICKERS, aggregateAnswer, addToWatchlist, breakoutStatus, cnbcChartUrl, cnbcQuoteUrl, closedCorrection, defaultSymbolFor, endTimeBefore,
  filterProducts, filterProductsByCategory, hoverTimeInWhitespace, isBreakoutWatched, klinesUrlFor, linkedBarTime, mergeCandles, miniTickerStreamUrl, minutesOf, nextTheme, pageSizeOf, parseBinanceCategories, parseKlines,
  activeTimeframesFor, MOBILE_TF_KEY, restoreMobileTimeframe,
  parseMiniTicker, parseOkxCandles, proxyTickerRows, removeFromWatchlist, moveWatchItem, orderTimeframes,
  resolveTheme, restoreAsideCollapsed, restoreAsideTab, restoreListMarket, restoreSelection, restoreTheme,
  restoreTimeframes, restoreWatchlist, sameWatchItem, shiftLogical, synthesizeBeijingDailyFrom8h, tickerRows,
  formatPrice, pricePrecisionOf,
  tickersUrlFor, watchItem, watchKey, withDefaultYields } from './market-data.mjs?v=20261129d';
// 币安传统金融合约的中文名备注 (T-tradfi-cn-names): the list, the watchlist and the search box all read this one table.
import { tradfiCnName } from './tradfi-names.mjs?v=20261129d';
// Candle notes (double-click a bar): the same box, key, 「注」 markers and stored file as the factor finder; the shared
// module is why a note written on one page shows up on the other.
import { barLabel, barsFor, createBarNoteBox, createBookPicker, barNoteBody, barNoteKey, barNoteOf, filterNoteRows,
  noteDigest, noteIdentity, noteMarkers, noteRowsFrom, noteSummary, noteTimeText, noteWhere, rememberNote, snapshotOf
  } from './bar-notes.mjs?v=20261129d';
// The open 备注本 (`storage/labels/<book>.jsonl`): the same notebook as the factor finder, kept in one localStorage key.
import { bookName, readBook, resolveBook, withBook, writeBook } from './labels.mjs?v=20261129d';
// The owner's own Deepcoin fills (T-59): 「我的成交」 marks his 开多 / 平多 / 开空 / 平空 on the candles of any crypto
// source. The instrument mapping, the per-candle buckets, the markers and their line under the chart are pure functions
// in market-fills.mjs; this page owns the request and the polling.
import { FILLS_ENDPOINT, FILLS_KEY, FILLS_NOT_CONFIGURED, FILLS_POLL_MS, FILLS_WAIT_ENDPOINT, applyFillsWait,
  bucketFills, configuredOf, fillGroupsText, fillLabelsFit, fillsHave, fillsProgressText, fillsRequest, fillsStatusLine,
  fillsStreamText, fillsWaitBackoff, fillsWaitBody, mergeFillRows, mergeMarkers, parseFills }
  from './market-fills.mjs?v=20261129d';
// The 价位 marks (T-62): one small triangle / circle per order at its own average price, drawn as a series primitive so
// a mark sits on the price instead of under the candle. Each timeframe keeps one of three states (2026-11-17): 无 (clean
// candles), 箭头 (only the fill arrows) or 点位 (only the price marks; 1h / 4h / 1D start on the arrows).
import { FILL_PRICES_KEY, FILL_PRICE_MODE_LABELS, FillPricesPrimitive, cycleFillPrices, fillArrowMarkers, fillPriceMarksOn,
  fillPriceMode, nextFillPriceMode, orderMarks, orderMarksText, readFillPrices } from './fill-prices.mjs?v=20261129d';
// Current-candle close countdown (T-64): sits on the price axis right below the 「实时」 label.
import { CountdownPrimitive } from './bar-countdown.mjs?v=20261129d';
// Deepcoin swap positions panel (T-70, T-72): live floating PnL in the bottom-left of the sidebar.
import {
  PNL_MODE_KEY, readPnlMode, formatSignedPrice, POSITIONS_ENDPOINT, POSITIONS_POLL_MS, POSITIONS_STALE_MS, POSITIONS_TICKER_MS, aggregatePositions, createFillRefreshCoalescer, formatPositionsUpdatedText,
  createBurstRefresher, signalActionLabel, signalBannerView, BANNER_FADE_MS,
  formatQty, formatSignedPct, formatSignedUsdt, mergeDeepcoinSubscriptionSymbols, positionBase,
  positionsNeedingTickerFallback, summarizePositions, newestPosition, closeNewestConfirmText, closeNewestReason,
  POSITIONS_WAIT_ENDPOINT, isNewerPositions, positionsWaitBackoff, positionsWaitBody, readPositionsWait,
} from './market-positions.mjs?v=20261129d';
// Trade signal panel (T-73): right-column card below positions; relays intents via Jesse backend.
import {
  TRADE_CLOCK_SYNC_MS, TRADE_DEBOUNCE_MS, TRADE_DEFAULT_MAX_QTY, TRADE_DEFAULT_QTY, TRADE_ENDPOINTS,
  TRADE_HEALTH_POLL_MS, TRADE_KEYS, TRADE_LOCK_MS, TRADE_SYMBOL, TRADE_TTL_MS,
  buildIntentBody, calcClockOffset, computeTradeButtonStates, tradeShortcutAction, ratioQty, ratioFailureText, createBalanceLoader, restoreTradePanel, TRADE_BALANCE_ENDPOINT, TRADE_BALANCE_POLL_MS, TRADE_PANEL_KEY, createDebouncer, describeHealthState, effectiveReceiptState, evaluateTradeGate,
  formatTradeStatusText, parseMaxPositions, positionQtyString, loadPendingSignals, removePendingSignal, savePendingSignal, stepQty, validateTradeQty,
  extractServerMaxQty, syncServerMaxQty,
} from './market-trade.mjs?v=20261129d';
// 条件单 (C5, phase 1: fixed-price orders, rehearsal only): pure helpers; the server owns every rule and engine.
import {
  COND_ACTIONS, COND_CANCEL_CONFIRM_MS, COND_DEFAULT_HOURS, COND_ENDPOINTS, COND_LOCKED_NOTE, COND_MAX_HOURS,
  COND_MIN_HOURS, COND_PREVIEW_MS, COND_PRICE_STEPS,
  COND_INDICATOR_NOTE, COND_RETRY_MS, COND_WAIT_SECONDS, defaultIndicatorTimeframe, indicatorLineChoices, indicatorSourceCheck,
  condIndicatorTimeframes, buildCondCondition, buildCondCreateBody, condDirectionFor, condEngineNotice, condEventNotice, condCreateMode,
  condOrderView, condPreviewText, condRefusalText, countActiveCondOrders, mergeCondEvents, parseCondPrice, sortCondOrders,
  stepCondPrice, validateCondForm, hitTestLine, isTap, condIndicatorLineId, condLineSpecs, condLocalTarget, COND_HIT_RADIUS_DESKTOP, COND_HIT_RADIUS_TOUCH,
  COND_DRAG_MIN_PX, dragOffset, dragTarget, dragDirection, dragLabel, formToDragPreview, sheetScrollDelta, SelectedDotPrimitive, createLineDrag,
  COND_ORDER_DRAG_MIN_PX, buildCondDragUpdate, allSwitchesOff,
  condDialogIntent, runCondIntent, condPopoverAction, condPopoverChrome, condPopoverPlacement, condPopoverState,
  condQuickShortcut, condQuickPlan, condQuickRoute, condQuickFallbackAction, condQuickPointerPrice, condQuickPlacement, formToPricePreview,
  condPrefillFromOrder, condPrefillFromPosition, pickHoveredCondLine, condLineHoverPlacement,
  CHART_INTERACTION,
} from './market-cond.mjs?v=20261129d';

// The bottom bar's four action buttons confirm with one click; hovering 指标线 in the compact sheet explains what it needs
// (the visible hint line is hidden there).
const COND_KIND_TITLE = '跟随页面指标设置里的均线 / BOLL；只能用 Deepcoin BTC 永续的图';

const $ = id => document.getElementById(id);
const UP = '#16a082', DOWN = '#dd6070', SCALE_WIDTH = window.matchMedia?.('(max-width: 700px)').matches ? 54 : 72; // phone: the 72 px minimum left blank space beside the labels
// Same light red as the finder's live price line (虚线, 轴标「实时」); darkened slightly in dark mode for crisp white label text.
const livePriceColor = resolved => (resolved === 'dark' ? '#e06c7b' : '#f19aa4');
// CNBC's extended-hours quote type: 盘前 / 盘后 when its price is the one shown (a regular-session quote has none).
const extMarketLabel = extType => (extType === 'PRE_MKT' ? '盘前' : extType === 'POST_MKT' ? '盘后' : '');
const THEME_META = {
  light: { icon: '☀', label: '浅色' },
  dark: { icon: '☾', label: '深色' },
  system: { icon: '◐', label: '跟随系统' },
};
function chartThemeOptions(resolved) {
  if (resolved === 'dark') {
    return {
      layout: { background: { type: 'solid', color: '#171e29' }, textColor: '#8b98ad' },
      grid: { vertLines: { color: '#1f2838' }, horzLines: { color: '#1f2838' } },
      rightPriceScale: { borderColor: '#263043' },
      timeScale: { borderColor: '#263043' },
      crosshair: {
        vertLine: { color: '#53627a', labelBackgroundColor: '#2c3950' },
        horzLine: { color: '#53627a', labelBackgroundColor: '#2c3950' },
      },
    };
  }
  return {
    layout: { background: { type: 'solid', color: '#ffffff' }, textColor: '#72819a' },
    grid: { vertLines: { color: '#f2f5fa' }, horzLines: { color: '#f2f5fa' } },
    rightPriceScale: { borderColor: '#edf0f5' },
    timeScale: { borderColor: '#edf0f5' },
    crosshair: {
      vertLine: { color: '#9598A1', labelBackgroundColor: '#131722' },
      horzLine: { color: '#9598A1', labelBackgroundColor: '#131722' },
    },
  };
}
// Bars on screen when the page opens. Each chart keeps its own number of bars, which is what the bar-based range
// linking needs: 4h and 5m cannot share one clock window (a 4h window of 200 bars is 33 days, which 5m cannot cover
// inside the 5000-bar cap).
const VIEW_BARS = 180, RIGHT_PAD = 4;
// How many bars each timeframe shows (the owner's own zoom), kept per browser so switching symbol or source rebuilds
// the charts at the same width instead of the default (2026-11-16). Keyed by timeframe: 4h and 5m zoom differently.
const VIEW_KEY = 'jesse.market.viewBars';
const MIN_VIEW_BARS = 10, MAX_VIEW_BARS = 5000;
let viewBars = {};
try { viewBars = JSON.parse(localStorage.getItem(VIEW_KEY) ?? '{}') ?? {}; } catch { viewBars = {}; }
const viewBarsOf = tf => {
  const bars = Number(viewBars?.[tf]);
  return Number.isFinite(bars) && bars >= MIN_VIEW_BARS && bars <= MAX_VIEW_BARS ? bars : VIEW_BARS + RIGHT_PAD;
};
let viewSaveTimer = null;
function rememberViewBars(tf, bars) {
  if (!Number.isFinite(bars) || bars < MIN_VIEW_BARS || bars > MAX_VIEW_BARS) return;
  viewBars = { ...viewBars, [tf]: Math.round(bars * 10) / 10 };
  clearTimeout(viewSaveTimer);
  viewSaveTimer = setTimeout(() => { try { localStorage.setItem(VIEW_KEY, JSON.stringify(viewBars)); } catch { /* this tab only */ } }, 400);
}
// Left of this logical position the chart is close enough to its oldest bar to pull the page before it.
const EARLIER_TRIGGER = 50;
// The forming bar's indicator tail: kline pushes arrive several times a second, and redrawing every overlay line that
// often costs more than it shows (the same 500ms the finder uses).
const TAIL_MS = 500;
// Coming back to a hidden tab refetches the newest bars when it was away longer than this (the sockets may have been
// cut, and a missing bar breaks the overlay lines).
const HIDDEN_REFRESH_MS = 60000;
// A yield is not pushed anywhere: CNBC's one-minute series and its quote are read this often (only while visible).
const POLL_MS = 15000;
// Deepcoin pushes no multi-timeframe candles (its socket has a 1-minute K-line topic only), so the forming bar of every
// panel is fetched from the proxy every 3 seconds; the proxy caches each series for 2 seconds, which is what keeps
// four panels at one upstream request per series per 2 seconds.
const CRYPTO_POLL_MS = 3000;
// The product list and the Deepcoin watchlist quotes: one REST read of a venue's 24h tickers, every 10 seconds.
const TICKER_POLL_MS = 10000;

const fmtPrice = value => formatPrice(value);
// Gives a chart's candle and indicator lines the instrument's own decimals (axis, crosshair label, trigger lines).
const priceFormatOf = precision => ({ type: 'price', precision, minMove: Number((10 ** -precision).toFixed(precision)) });
function syncPricePrecision(panel) {
  const precision = pricePrecisionOf(panel.forming ? [...panel.candles, panel.forming] : panel.candles);
  if (precision === panel.precision) return;
  panel.precision = precision;
  try { panel.series.applyOptions({ priceFormat: priceFormatOf(precision) }); } catch { /* chart rebuilt */ }
}
const signedPercent = change => Number.isFinite(change)
  ? `${change >= 0 ? '+' : '-'}${(Math.abs(change) * 100).toFixed(2)}%` : '';
// A yield is a percentage already: 4.02 → 4.021 (three decimals, the precision CNBC / Tradeweb quotes it with).
const fmtYield = value => Number.isFinite(value) ? value.toFixed(3) : '—';
const stamp = seconds => new Date(seconds * 1000).toISOString().replace('T', ' ').slice(5, 16);
const candleOf = ({ time, open, high, low, close }) => ({ time, open, high, low, close });
const quoteOf = item => ({ source: item.source, market: item.market ?? null, symbol: item.symbol });

const read = key => { try { return localStorage.getItem(key); } catch { return null; } };
const write = (key, value) => { try { localStorage.setItem(key, value); } catch { /* still works for this page */ } };

const saved = restoreSelection(read(MARKET_KEYS.symbol));
// The dropdown is its own saved choice; when it disagrees with the saved chart, the dropdown wins and the chart falls
// back to that source's default instrument (in the market the saved chart was on, when that source has it).
let source = restoreSource(read(MARKET_KEYS.source) ?? saved.source);
let market = normalizeMarket(source, source === saved.source ? saved.market : null);
let symbol = source === saved.source && (saved.market ?? null) === market ? saved.symbol : defaultSymbolFor(source, market);
let watchlist = restoreWatchlist(read(MARKET_KEYS.watchlist));
// The four yields of the owner's screenshot join the list once, and the flag makes deleting them stick.
if (!read(MARKET_KEYS.yieldSeed)) {
  watchlist = withDefaultYields(watchlist);
  write(MARKET_KEYS.watchlist, JSON.stringify(watchlist));
  write(MARKET_KEYS.yieldSeed, '1');
}
let timeframes = restoreTimeframes(read(MARKET_KEYS.timeframes));
// T-mobile-single-chart: a phone draws one full-width chart, so it keeps its single timeframe here — its own key, never
// written back into `timeframes`, which is the desktop's multi-checkbox list (prefs-sync keeps that one in step).
const mobileQuery = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
  ? window.matchMedia('(max-width: 700px)') : null;
const isMobileChartMode = () => Boolean(mobileQuery?.matches);
let mobileTf = restoreMobileTimeframe(read(MOBILE_TF_KEY), timeframes);
/** The timeframes this screen draws right now: one on a phone, the checked ones on a desktop. */
const renderedTimeframes = () => activeTimeframesFor({ mobile: isMobileChartMode(), mobileTf, desktopTimeframes: timeframes });
let dayBoundary = restoreDayBoundary(read(DAY_BOUNDARY_KEY));
// 「自选 | <数据源>」: which of the two left column tabs is open, and the product list's 合约 / 现货 sub-tab.
let asideTab = restoreAsideTab(read(MARKET_KEYS.aside));
let asideCollapsed = restoreAsideCollapsed(read(MARKET_KEYS.asideCollapsed));
let listMarket = normalizeMarket(source, restoreListMarket(read(MARKET_KEYS.listMarket)) ?? market);
// The topbar's / product list's source (T-source-keep-chart), kept apart from the chart's own `source`: switching the
// dropdown browses another venue's products and leaves the instrument on screen alone; only 查看, a product row or a
// 自选 row (openSelection) moves the chart — and then it realigns `browseSource` with it.
let browseSource = source;
/** The market the topbar addresses: the chart's own while both agree with it, the product list's sub-tab otherwise. */
const browseMarket = () => (browseSource === source ? market : normalizeMarket(browseSource, listMarket));
let themeMode = restoreTheme(read(MARKET_KEYS.theme));
const systemDarkQuery = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
  ? window.matchMedia('(prefers-color-scheme: dark)') : null;
const resolvedTheme = () => resolveTheme(themeMode, !!systemDarkQuery?.matches);
let panels = [], pointerPanel = null, rangeLink = null, syncing = false;
// The crosshair under the pointer ({panel, price}), kept so a lone C press can prefill 新建条件单 with that price: set by
// syncCrosshair, cleared when the pointer leaves that chart (or the charts are rebuilt).
let condHover = null;
// The pointer's last client position over a chart ({x, y, type}), kept so the C press can open its sheet beside the mouse
// (condQuickPlacement) instead of in the window's bottom-right corner. A touch never uses it; nothing else reads it.
let condPointer = null;
// The pointer the open sheet was placed beside, or null when it sits in the stylesheet's corner / the phone's bottom.
// The sheet keeps that box for its whole life (a second C only refreshes its price), and closing drops it.
let condSheetPointer = null;
// A released pointer ends the chart gesture (see linkTimeRanges.wheel / release): without it the last chart the owner
// touched kept dragging the other timeframes every time a new bar scrolled it. Registered once, the link is rebuilt.
window.addEventListener('pointerup', () => rangeLink?.release(), { passive: true });
window.addEventListener('pointercancel', () => rangeLink?.release(), { passive: true });
// Every rebuild (source / symbol / timeframe change) bumps this: answers and socket events of an older build are dropped.
let loadVersion = 0;
// Keyed by `watchKey` ({source, market, symbol}): the same pair on two venues or markets is two rows.
let quotes = new Map(), livePrice = null, hiddenAt = 0;
let pollTimer = null, pollBusy = false, pollError = false;
let cryptoPollTimer = null, cryptoPollBusy = false;
let tickerTimer = null, tickerBusy = false;
// 我的成交: whether the checkbox is on (localStorage `jesse.market.fills.v1`, default on), the fills of the instrument on
// screen (oldest first), the left edge of the window they were asked for, and the 60-second poll that keeps the history
// and is the fallback when the push is down. T-63: the fills themselves arrive over the wait endpoint below.
let fillsOn = read(FILLS_KEY) !== '0';
let fillRows = [], fillsBegin = null, fillsTimer = null, fillsNoticeShown = false, fillsProgress = '';
// The push (T-63): the counter the page has already drawn (`seq` of the last wait), the push's state in the status line,
// and the token that ends the wait loop when the instrument changes or the page hides (`fillsWaitRunning` says whether
// the loop of that token is still alive).
let fillsSeq = 0, fillsStream = null, fillsWaitToken = 0, fillsWaitRunning = false;
let fillsWaitTimer = null, fillsWaitWake = null;
// 价位 (T-62): each timeframe's mode, `{tf: 'none'|'arrow'|'point'}` in localStorage
// `jesse.market.fillPrices.v2`; a timeframe not in there takes its default (all 无).
let fillPrices = readFillPrices(read(FILL_PRICES_KEY));
// The 「正在补历史」 line this page last put in the shared status box ('' when the fill line is not there), so a poll that
// finds the store caught up can take its own line away without wiping another feature's message.
let fillsStatus = '';
let stopKlineStream = null, stopPriceStream = null;
let klineKey = '', priceKey = '';
let klineState = '', priceState = '';
const quoteSockets = new Map();
const watchRows = new Map();
// Cross-market N-day breakout badges on watchlist rows (T-67): daily bars cached per watchKey, refreshed every 30m.
const BREAKOUT_REFRESH_MS = 30 * 60 * 1000;
const breakoutCache = new Map();
let breakoutTimer = null, breakoutLastAt = 0, breakoutVersion = 0;
// The product list of the venue on screen: `[{symbol, last, change, quoteVolume}]`, biggest turnover first.
let productRows = [], productShown = PRODUCT_PAGE, productQuery = '', productError = '', productVenue = '';
// Binance's own product grouping (T-binance-categories): the contract list is filtered by the labels of
// `/fapi/v1/exchangeInfo`. The map is a session cache — read once, `null` until it lands — and the two picks are only
// meaningful while the list on screen is Binance's contracts (「全部」 otherwise).
let binanceCategories = null, binanceCategoriesLoading = false;
let productCategory = 'all', productSubcategory = 'all';
// Deepcoin positions panel (T-70, T-72): pushed through the positions long poll (a Position / Trade frame makes Jesse
// re-read the REST positions, about a second end to end), with a 20s plain poll as the fallback and a fresh read on new
// fills / after an order; PnL recalculates on quote updates.
let pnlMode = readPnlMode(localStorage); // 'usdt' | 'diff', see market-positions.mjs
let positionsConfigured = false, positionRows = [], positionTickers = new Map(), positionError = '', positionUpdatedAt = 0;
let tickersBusy = false, bannerState = null, bannerTimer = null, bannerFadeTimer = null;
let positionsTimer = null, positionsBusy = false, positionsPendingFresh = false, lastPositionTickerAt = 0, positionsPaintTimer = null;
// The server second of the positions on screen (`fetched_at`): the plain poll and the long poll run side by side, and an
// older answer that was still in flight must not paint over a newer one.
let positionsFetchedAt = 0;
// The positions long poll: the counter it asks from, the token that ends a loop (page hidden, logout, account switch,
// not configured), and the login token the loop was started with.
let positionsSeq = 0, positionsWaitToken = 0, positionsWaitRunning = false, positionsWaitAuth = null;
let positionsWaitTimer = null, positionsWaitWake = null;
const fillPositionRefresher = createFillRefreshCoalescer(() => loadPositions({ fresh: true }));
// After an order signal, reload positions every second until the set changes (or 15s), so the phone shows the fill at once.
const positionsBurst = createBurstRefresher({ load: () => loadPositions({ fresh: true }), getRows: () => positionRows });

function paintSignalBanner(phase, failText = '') {
  const el = $('signal-banner');
  if (!el || !bannerState) return;
  const view = signalBannerView(phase, bannerState.label, (Date.now() - bannerState.sentAt) / 1000, failText);
  el.textContent = view.text;
  el.className = `signal-banner ${view.tone}`;
  el.hidden = false;
}

function clearBannerTimers() {
  if (bannerTimer) { clearInterval(bannerTimer); bannerTimer = null; }
  if (bannerFadeTimer) { clearTimeout(bannerFadeTimer); bannerFadeTimer = null; }
}

function showSignalBanner(id, label) {
  clearBannerTimers();
  bannerState = { id, label, sentAt: Date.now() };
  paintSignalBanner('sent');
  bannerTimer = setInterval(() => paintSignalBanner('sent'), 1000);
}

// Only the newest signal owns the banner; events of older signals are ignored.
function settleSignalBanner(id, st, detail) {
  if (!bannerState || bannerState.id !== id) return;
  if (st === 'done') { clearBannerTimers(); paintSignalBanner('done'); }
  else if (st === 'failed' || st === 'rejected' || st === 'expired' || st === 'cancelled' || st === 'unknown') {
    clearBannerTimers();
    paintSignalBanner('fail', formatTradeStatusText(st, detail || ''));
  } else return; // queued / running: keep counting
  const el = $('signal-banner');
  bannerFadeTimer = setTimeout(() => { if (el) el.hidden = true; bannerState = null; }, BANNER_FADE_MS);
}

function stopSignalFeedback() {
  positionsBurst.stop();
  clearBannerTimers();
  bannerState = null;
  const el = $('signal-banner');
  if (el) el.hidden = true;
}
// Candle notes: `bars` of POST /review/labels for the whole label file (every source and instrument; a key carries
// the exchange and the symbol), the box under the search field of the 备注 tab, the note a list row jumped to
// (kept so its marker stays amber across the next 3 / 15-second update), and why the last read failed (the tab says
// it instead of pretending there are no notes).
let allBars = {}, noteSearch = '', chosenNote = null, noteError = '';
// The open 备注本 (`storage/labels/<book>.jsonl`, the factor finder's book too), the server's list for its dropdown,
// and the picker control itself (built once in start()).
let book = readBook(localStorage), books = [], bookPicker = null;

function status(message, error = false) {
  const box = $('status');
  box.hidden = !message;
  box.classList.toggle('error', error);
  box.textContent = message;
  // The bar's chip is one short ellipsised line; the whole message stays readable on hover.
  box.title = message;
}

const tokenOf = () => {
  try { return JSON.parse(localStorage.getItem('main') ?? '{}').authToken ?? null; } catch { return null; }
};

// One POST to Jesse, for the one thing the browser cannot read itself (Deepcoin: its API sends no CORS headers) and
// for saving a snapshot. The token is read exactly like the finder does it.
async function post(path, body = {}) {
  const token = tokenOf();
  if (!token) throw new Error('这个数据源要经 Jesse 代理，请先在页面右上角输入 Jesse 密码登录（币安、OKX、美债的图表不需要登录）。');
  const response = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: token },
    body: JSON.stringify(body), credentials: 'same-origin' });
  if (response.status === 401) throw new Error('登录已失效：请清掉浏览器里本站数据后，在右上角重新输入密码。');
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error ?? data.detail ?? `Jesse 请求失败（HTTP ${response.status}）`);
  return data;
}

function saveSelection() {
  write(MARKET_KEYS.symbol, JSON.stringify({ source, market, symbol }));
  write(MARKET_KEYS.source, source);
}

// ---- Clock ------------------------------------------------------------------
// The bar shows both clocks, so a screenshot from another continent still says what 「现在」 was.
function paintClock() {
  const now = new Date();
  const text = `${now.toISOString().slice(11, 19)} UTC · 本地 ${now.toLocaleTimeString('zh-CN', { hour12: false })} · 备注本 ${book}`;
  const clock = $('m-clock');
  clock.textContent = text;
  clock.title = text; // the one-row bar ellipsises it on a narrow window
}

// ---- Charts ----------------------------------------------------------------
function newChart(host) {
  const theme = chartThemeOptions(resolvedTheme());
  const chart = createChart(host, {
    autoSize: true,
    layout: { ...theme.layout, fontSize: 10 },
    grid: theme.grid,
    rightPriceScale: { ...theme.rightPriceScale, minimumWidth: SCALE_WIDTH, scaleMargins: { top: 0.1, bottom: 0.1 } },
    timeScale: { timeVisible: true, secondsVisible: false, ...theme.timeScale, minBarSpacing: 0.05 },
    localization: { locale: 'zh-CN', timeFormatter: time => `${new Date(time * 1000).toISOString().replace('T', ' ').slice(0, 16)} UTC` },
    handleScroll: { mouseWheel: false, pressedMouseMove: true, horzTouchDrag: true, vertTouchDrag: false },
    // Normal (0) not the default Magnet: the vertical line still snaps to bars, the horizontal one follows the
    // mouse so any price level can be read off the scale.
    crosshair: { mode: 0, ...theme.crosshair },
    // Pinch on the plot zooms candle width; dragging the right price scale stretches the candles vertically (library default).
    handleScale: { pinch: true, mouseWheel: true, axisPressedMouseMove: { time: true, price: true } },
  });
  return chart;
}

const initialPreferences = marketPreferences(read(MARKET_STORAGE_KEY), read(STORAGE_KEY));
const preferences = initialPreferences.preferences;
if (initialPreferences.seeded) write(MARKET_STORAGE_KEY, JSON.stringify(preferences));

// Main-chart indicators of the market page's own display settings (MA 均线组 / SMA / EMA / BOLL), calculated over the
// whole loaded history like the finder does. Sub-chart indicators (成交量 / MACD) are not drawn.
function drawOverlay(panel) {
  clearOverlay(panel);
  for (const config of preferences.indicators) {
    if (INDICATORS[config.type].external || INDICATORS[config.type].pane !== 'main') continue; // OI panes: syncOi
    const series = [];
    const lines = [];
    for (const line of (isCnbcSource(source) || panel.tf === '1M' ? sessionIndicator : calculateIndicator)(panel.candles, config, panel.interval).series) {
      const created = panel.chart.addLineSeries({ color: line.color, lineWidth: 1.5, lineStyle: line.dashed ? 2 : 0,
        lastValueVisible: false, priceLineVisible: false, crosshairMarkerVisible: false,
        priceFormat: priceFormatOf(panel.precision ?? 2) });
      created.setData(line.data);
      panel.overlaySeries.push(created);
      series.push(created);
      const values = new Map();
      for (const point of line.data) {
        if (Number.isFinite(point?.value)) values.set(point.time, point.value);
      }
      const lastPoint = line.data.at(-1);
      lines.push({
        color: line.color, values,
        latest: Number.isFinite(lastPoint?.value) ? lastPoint.value : null,
        latestTime: Number.isFinite(lastPoint?.value) ? lastPoint.time : null,
      });
    }
    panel.overlayGroups.push({ config, series, lines });
  }
  paintAllCondLines(); // an indicator order's trigger line moves with the lines just rebuilt
  syncOi(panel); // the open-interest panes follow the same indicator list
}

function clearOverlay(panel) {
  for (const series of panel.overlaySeries ?? []) { try { panel.chart.removeSeries(series); } catch { /* chart rebuilt */ } }
  panel.overlaySeries = [];
  panel.overlayGroups = [];
  if (condSelectedLine?.panel === panel) {
    condSelectedLine = null; // its series was just removed
    panel.selectedDotPrimitive?.setPoint(null);
  }
  clearCondDragPreview(panel);
}

// The last point of every overlaid line for `bar` — the forming bar while it moves, or the bar that just closed
// (formingTail appends its second argument to a copy of the closed bars, so the caller passes the bars before it).
function paintIndicatorTail(panel, bar) {
  const closed = panel.candles;
  const before = closed.at(-1)?.time === bar.time ? closed.slice(0, -1) : closed;
  for (const group of panel.overlayGroups) {
    let tail;
    try { tail = (isCnbcSource(source) || panel.tf === '1M' ? sessionTail : formingTail)(before, bar, group.config, panel.interval); } catch { continue; }
    tail.forEach(({ point }, i) => {
      if (!point) return;
      try { group.series[i]?.update(point); } catch { /* chart rebuilt */ }
      const line = group.lines?.[i];
      if (!line) return;
      if (Number.isFinite(point.value)) {
        line.values.set(point.time, point.value);
        line.latest = point.value;
        line.latestTime = point.time;
      } else {
        line.values.delete(point.time);
        line.latest = null;
        line.latestTime = null;
      }
      if (condSelectedLine?.panel === panel && condSelectedLine?.series === group.series[i]) {
        panel.selectedDotPrimitive?.setPoint(Number.isFinite(point.value) ? { time: point.time, price: point.value } : null);
      }
    });
  }
  paintAllCondLines();
  if (isCondSheetOpen() && condSheetPanel === panel) syncCondDragPreview(panel);
}

// ---- Open interest (持仓量) bands ---------------------------------------------------------------------------------
// Every enabled OI indicator is a sub-chart of its own: lightweight-charts v4 has no panes, so each one is a second,
// small chart stacked at the bottom of the `.chart-host`, with its own right axis in OI units. The host's
// padding-bottom makes room (the autoSize candle chart measures the content box and shrinks); the visible logical range
// and the crosshair are mirrored from the candle chart, and every pane holds exactly one point per candle bar, so
// logical indices match. Data comes from market-oi.mjs.
const OI_PANE_SHARE = 0.22; // a pane's share of the host height: two panes still leave the candles about half
const OI_PANE_MIN = 64; // px: below this the axis labels and the title line no longer fit
const OI_PANE_MAX = 120; // px: on a maximised chart a pane stays a strip, not a second main chart
const OI_PANE_TOP_MARGIN = 0.3; // fraction of the pane kept free above the line for the title line
const OI_VENUES = [['binance', 'OI_BINANCE'], ['okx', 'OI_OKX']]; // top-to-bottom order of the bands
const OI_LIVE_KEEP_S = 60; // live ticks are kept as history samples at most once a minute (3 s ticks would bloat the cache)
const OI_RETRY_MS = 30000; // after a failed history request, wait this long before asking again (no retry storm)
const OKX_LOGIN_NOTE = 'OKX 持仓量历史需登录';
// History shared by every panel of the page: `${venue}|${inst}|${period}` -> { samples, oldestMs, exhausted, loading, error, retryAt }.
const oiHistory = new Map();
const oiLatest = { binance: null, okx: null }; // newest live value per venue: { inst, value, time }
const oiStreams = { binance: { inst: null, stop: null }, okx: { inst: null, stop: null } };

// The enabled OI indicators for the current instrument; empty for sources with no crypto contract (CNBC, yields).
function oiVenuesOn() {
  const base = oiBaseOf(source, symbol);
  if (!base) return [];
  return OI_VENUES.flatMap(([venue, type]) => {
    const config = preferences.indicators.find(entry => entry.type === type);
    const inst = oiInstrument(venue, base);
    return config && inst ? [{ venue, inst, base, color: config.color ?? INDICATORS[type].color }] : [];
  });
}

const oiEntry = (venue, inst, period) => {
  const key = `${venue}|${inst}|${period}`;
  if (!oiHistory.has(key)) oiHistory.set(key, { samples: [], oldestMs: null, exhausted: false, loading: null, error: null, retryAt: 0 });
  return oiHistory.get(key);
};

// One history / live GET. OKX sends no CORS headers, so it can only go through Jesse's relay (login needed); Binance
// goes direct and falls back to the relay like the candles do.
async function oiGetJson(venue, url) {
  const response = venue === 'okx' ? await relayPublic(url) : await fetchPublic(url);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

function mergeOiSamples(older, newer) {
  const byTime = new Map();
  for (const sample of [...older, ...newer]) byTime.set(sample.time, sample);
  return [...byTime.values()].sort((a, b) => a.time - b.time);
}

// Reads history back to `fromMs` unless it is already covered / the venue has nothing older / a recent request failed.
// Deliberately NOT async: `null` must reach the caller as null (an async function would wrap it in a promise, and the
// caller's "nothing to load" check never fired: every call awaited and re-asked, a microtask storm that froze the page).
// Resolves to true when the history reached further back, false otherwise. While a request is in flight it returns
// null too: the caller that started it repaints the panels and keeps paging (see ensureOiHistory).
function loadOiHistory(venue, inst, period, fromMs) {
  const entry = oiEntry(venue, inst, period);
  if (entry.loading) return null;
  if (entry.exhausted || (entry.oldestMs !== null && entry.oldestMs <= fromMs) || Date.now() < entry.retryAt) return null;
  const before = entry.oldestMs;
  entry.loading = (async () => {
    try {
      const rows = await fetchOiHistory(venue, inst, period, { fromMs, getJson: url => oiGetJson(venue, url),
        toMs: entry.oldestMs !== null ? entry.oldestMs - 1 : Date.now() });
      entry.error = null;
      if (!rows.length) entry.exhausted = true; // an empty page: the venue keeps nothing older
      else { entry.samples = mergeOiSamples(rows, entry.samples); entry.oldestMs = entry.samples[0].time * 1000; }
    } catch (error) {
      entry.error = error.message;
      entry.retryAt = Date.now() + OI_RETRY_MS;
    } finally { entry.loading = null; }
    return entry.oldestMs !== null && (before === null || entry.oldestMs < before);
  })();
  return entry.loading;
}

// The panels drawing one history (same venue, instrument and OI period): one request chain serves them all.
const oiPanelsOf = (venue, inst, period) => panels.filter(panel => !panel.empty && panel.oi?.get(venue)?.inst === inst
  && oiPeriodFor(panel.interval) === period);

// Makes sure the panels sharing `panel`'s history have it back to their oldest candle, then redraws them. One chain
// per history: a call that finds a request in flight returns at once, and the chain's owner pages on only while the
// history actually grows, so it ends when covered / exhausted / failed (retried after OI_RETRY_MS on the next redraw).
async function ensureOiHistory(panel, venue, inst) {
  if (venue === 'okx' && !tokenOf()) return; // no relay without a login: the band says so, the live value still works
  const period = oiPeriodFor(panel.interval);
  const sharing = oiPanelsOf(venue, inst, period);
  const oldest = [panel, ...sharing].map(other => other.candles[0]?.time).filter(Number.isFinite);
  if (!oldest.length) return;
  const pending = loadOiHistory(venue, inst, period, Math.min(...oldest) * 1000);
  if (!pending) return;
  const version = loadVersion;
  const grew = await pending;
  if (version !== loadVersion) return;
  for (const other of oiPanelsOf(venue, inst, period)) paintOiData(other);
  if (grew) ensureOiHistory(panel, venue, inst);
}

// Height of one pane for a host of `hostHeight` px (see OI_PANE_*).
const oiPaneHeight = hostHeight => Math.min(OI_PANE_MAX, Math.max(OI_PANE_MIN, Math.round(hostHeight * OI_PANE_SHARE)));
// Height the candle chart really gets: the host minus the room given to the panes (manual chart.resize calls need it).
const mainChartHeight = panel => panel.host.clientHeight - (panel.oiReserve ?? 0);

// Stacks the panes from the bottom of the host upwards and gives the candle chart the rest through padding-bottom.
function layoutOi(panel) {
  const items = [...(panel.oi?.values() ?? [])];
  const height = oiPaneHeight(panel.host.clientHeight);
  panel.oiReserve = items.length * height;
  panel.host.style.paddingBottom = items.length ? `${panel.oiReserve}px` : '';
  items.forEach((item, index) => {
    item.el.style.height = `${height}px`;
    item.el.style.bottom = `${(items.length - 1 - index) * height}px`;
  });
  // The candle chart's own ResizeObserver (autoSize) follows the padding on its own; the panes follow the host width.
  for (const item of items) { try { if (panel.host.clientWidth) item.chart.resize(panel.host.clientWidth, height); } catch { /* chart rebuilt */ } }
  syncOiRange(panel);
}

// The panes show the candle chart's visible logical range: the same index is the same bar in both.
function syncOiRange(panel, range = null) {
  if (!panel.oi?.size) return;
  let visible = range;
  try { visible ??= panel.chart.timeScale().getVisibleLogicalRange(); } catch { return; }
  if (!visible) return;
  for (const item of panel.oi.values()) { try { item.chart.timeScale().setVisibleLogicalRange(visible); } catch { /* chart rebuilt */ } }
}

// The candle chart's crosshair drives the panes: a vertical line at `time` on every pane that has a value there. A pane
// the pointer is on keeps its own (free) horizontal line.
// Only the chart under the mouse shows a horizontal line that means anything: a pane driven from elsewhere would put
// it at that bar's OI value and it hopped up and down with every mouse move, so panes show it only while hovered.
const setHorzLine = (chart, visible) => {
  try { chart.applyOptions({ crosshair: { horzLine: { visible, labelVisible: visible } } }); } catch { /* chart rebuilt */ }
};
// True while the pointer is on one of `panel`'s panes; the pane then drives the page, not the candle chart under it.
const oiPaneHovered = panel => [...(panel.oi?.values() ?? [])].some(item => item.hot);
// On a pane there is no price under the pointer, so the candle charts drop their horizontal lines (they would jump from
// close to close) and get them back when the pointer leaves the pane.
function setCandleHorzLines(visible) {
  for (const panel of panels) if (!panel.empty && panel.chart) setHorzLine(panel.chart, visible);
}
function syncOiCrosshair(panel, time) {
  for (const item of panel.oi?.values() ?? []) {
    if (item.hot) continue;
    const value = time === null ? undefined : item.values.get(time);
    try {
      if (Number.isFinite(value)) item.chart.setCrosshairPosition(value, time, item.series);
      else item.chart.clearCrosshairPosition();
    } catch { /* chart rebuilt */ }
  }
}

function removeOiItem(panel, venue) {
  const item = panel.oi.get(venue);
  if (item.hot) setCandleHorzLines(true); // removed under the pointer: no pointerleave will come
  try { item.chart.remove(); } catch { /* already gone */ }
  item.el.remove();
  panel.oi.delete(venue);
}

function createOiPane(panel, entry) {
  const theme = chartThemeOptions(resolvedTheme());
  const el = document.createElement('div');
  el.className = 'oi-pane';
  const title = document.createElement('div');
  title.className = 'oi-pane-title';
  panel.host.append(el);
  const chart = createChart(el, {
    autoSize: false, // sized by layoutOi: the pane's own box is not what the library would measure first
    width: Math.max(1, panel.host.clientWidth), height: OI_PANE_MIN,
    layout: { ...theme.layout, fontSize: 10 },
    grid: theme.grid,
    // Same minimum axis width as the candle chart, so both plots start and end at the same x.
    rightPriceScale: { ...theme.rightPriceScale, minimumWidth: SCALE_WIDTH, scaleMargins: { top: OI_PANE_TOP_MARGIN, bottom: 0.1 } },
    // The candles' time axis is the only one; the pane just follows it.
    timeScale: { visible: false, ...theme.timeScale, minBarSpacing: 0.05 },
    localization: { locale: 'zh-CN', priceFormatter: formatOiCompact },
    handleScroll: false, handleScale: false,
    crosshair: { mode: 0, ...theme.crosshair },
  });
  setHorzLine(chart, false); // shown only while the pointer is on this pane
  const series = chart.addLineSeries({ color: entry.color, lineWidth: 1.5, priceLineVisible: false, lastValueVisible: true });
  el.append(title);
  const item = { venue: entry.venue, inst: entry.inst, base: entry.base, chart, series, el, title, hot: false,
    values: new Map(), last: null, color: entry.color, formingTime: null };
  // The pointer on a pane drives the candle chart and the other panels (it is `from` in syncCrosshair); the flag keeps
  // the programmatic crosshair moves that come back from that sync from being taken for the pointer.
  el.addEventListener('pointerenter', () => {
    item.hot = true;
    setHorzLine(chart, true);
    setCandleHorzLines(false);
  });
  el.addEventListener('pointerleave', () => {
    item.hot = false;
    setHorzLine(chart, false);
    setCandleHorzLines(true);
    try { chart.clearCrosshairPosition(); } catch { /* chart rebuilt */ }
    // Leaving the card from a pane: nothing else clears the lines this pane put on the other charts. Moving on to the
    // candles instead, their own handler redraws everything on this same pointer move.
    syncing = true;
    try { panel.chart.clearCrosshairPosition(); } catch { /* chart rebuilt */ } finally { syncing = false; }
    syncCrosshair(panel, null);
  });
  chart.subscribeCrosshairMove(event => {
    if (!item.hot || syncing || !event.point || typeof event.time !== 'number') return;
    syncCrosshair(panel, event.time, null);
    // The candle chart gets the vertical line at that bar too (its own handler is not called for pane moves).
    const close = panel.closes.get(event.time) ?? (panel.forming?.time === event.time ? panel.forming.close : undefined);
    if (!Number.isFinite(close)) return;
    syncing = true;
    try { panel.chart.setCrosshairPosition(close, event.time, panel.series); } finally { syncing = false; }
  });
  return item;
}

// Creates / removes / restyles the panes of `panel` to match the indicator list, lays them out, fills them and asks for
// the history they lack.
function syncOi(panel) {
  if (panel.empty || !panel.chart) return;
  panel.oi ??= new Map();
  const on = oiVenuesOn();
  for (const venue of [...panel.oi.keys()]) {
    const wanted = on.find(entry => entry.venue === venue);
    if (!wanted || wanted.inst !== panel.oi.get(venue).inst) removeOiItem(panel, venue);
  }
  for (const entry of on) {
    const item = panel.oi.get(entry.venue);
    if (!item) panel.oi.set(entry.venue, createOiPane(panel, entry));
    else if (item.color !== entry.color) { item.series.applyOptions({ color: entry.color }); item.color = entry.color; }
  }
  // Pane order follows OI_VENUES (Map insertion order may differ after a re-add).
  panel.oi = new Map(OI_VENUES.flatMap(([venue]) => (panel.oi.has(venue) ? [[venue, panel.oi.get(venue)]] : [])));
  if (on.length && !panel.oiObserver) {
    // Border box: the host's content box changes with our own padding, its outer size only with the layout.
    panel.oiObserver = new ResizeObserver(() => layoutOi(panel));
    panel.oiObserver.observe(panel.host, { box: 'border-box' });
  } else if (!on.length && panel.oiObserver) { panel.oiObserver.disconnect(); panel.oiObserver = null; }
  layoutOi(panel);
  paintOiData(panel);
  for (const entry of on) ensureOiHistory(panel, entry.venue, entry.inst);
}

// The pane's line: history aligned to this panel's candles (one point per bar), plus the live value on the forming bar.
function paintOiData(panel) {
  for (const [venue, item] of panel.oi ?? []) {
    const period = oiPeriodFor(panel.interval);
    const entry = oiEntry(venue, item.inst, period);
    const points = alignOiToBars(entry.samples, panel.candles, panel.interval);
    item.values = new Map(points.filter(point => Number.isFinite(point.value)).map(point => [point.time, point.value]));
    item.last = [...item.values].at(-1) ?? null;
    item.formingTime = null;
    // The forming bar gets a (value-less) point too, so the pane has as many bars as the candle chart until a live value arrives.
    if (panel.forming && !(panel.forming.time <= (points.at(-1)?.time ?? -Infinity))) points.push({ time: panel.forming.time });
    try { item.series.setData(points); } catch { continue; /* chart rebuilt */ }
    item.note = venue === 'okx' && !tokenOf() ? OKX_LOGIN_NOTE
      : (entry.error && !entry.samples.length ? `${OI_SOURCES[venue].label}历史读取失败：${entry.error}` : '');
    paintOiForming(panel, venue);
    syncOiRange(panel);
  }
  paintOiTitles(panel, panel.hoverTime ?? null);
}

// The newest live value goes on the bar that is still forming.
function paintOiForming(panel, only = null) {
  if (!panel.forming) return;
  for (const [venue, item] of panel.oi ?? []) {
    const live = oiLatest[venue];
    if ((only && only !== venue) || !live || live.inst !== item.inst) continue;
    const point = { time: panel.forming.time, value: live.value };
    try { item.series.update(point); } catch { continue; /* chart rebuilt */ }
    item.values.set(point.time, point.value);
    item.last = [point.time, point.value];
    if (item.formingTime !== point.time) { item.formingTime = point.time; syncOiRange(panel); } // a new bar moved the candles' window
  }
}

function onOiLive(venue, inst, sample) {
  oiLatest[venue] = { inst, value: sample.value, time: sample.time };
  for (const [key, entry] of oiHistory) {
    if (!key.startsWith(`${venue}|${inst}|`)) continue;
    const last = entry.samples.at(-1);
    if (!last || sample.time - last.time >= OI_LIVE_KEEP_S) entry.samples.push({ time: sample.time, value: sample.value });
  }
  for (const panel of panels) {
    if (panel.empty || !panel.oi?.has(venue)) continue;
    paintOiForming(panel, venue);
    if (!pointerPanel) paintLegend(panel, panel.hoverTime ?? null);
  }
}

// One connection / poll per venue for the whole page, running only while a panel shows that venue's band.
function syncOiLive() {
  const live = panels.some(panel => !panel.empty);
  const wanted = new Map(live ? oiVenuesOn().map(entry => [entry.venue, entry.inst]) : []);
  for (const [venue] of OI_VENUES) {
    const inst = wanted.get(venue) ?? null;
    const stream = oiStreams[venue];
    if (stream.inst === inst) continue;
    stream.stop?.();
    stream.stop = null; stream.inst = inst; oiLatest[venue] = null;
    if (!inst) continue;
    const onValue = sample => onOiLive(venue, inst, sample);
    stream.stop = venue === 'binance'
      ? startBinanceOiPoll(inst, { onValue, onError: () => {}, getJson: url => oiGetJson('binance', url), isHidden: () => document.hidden })
      : openOkxOiStream(inst, { onValue });
  }
}

// Title line of each pane: 「Binance 持仓量 98,770 BTC · 1h +0.35%」, the value of the hovered bar or else the newest one;
// a login / error note replaces it while there is one.
function paintOiTitles(panel, time) {
  for (const [venue, item] of panel.oi ?? []) {
    if (item.note) { item.title.textContent = item.note; continue; }
    const latest = oiLatest[venue]?.inst === item.inst ? oiLatest[venue] : null;
    const hovered = time !== null;
    const value = hovered ? item.values.get(time) : (latest?.value ?? item.last?.[1]);
    // A bar's snapshot is taken at its close; the newest value is as of its own time.
    const at = hovered ? time + panel.interval * 60 : (latest?.time ?? (item.last ? item.last[0] + panel.interval * 60 : null));
    const entry = oiEntry(venue, item.inst, oiPeriodFor(panel.interval));
    const change = Number.isFinite(value) && at !== null ? oiChangeSince(entry.samples, at, value, oiPeriodFor(panel.interval)) : null;
    item.title.textContent = `${OI_SOURCES[venue].label} ${Number.isFinite(value) ? `${formatOiValue(value)} ${item.base}` : '—'}`
      + (change === null ? '' : ` · 1h ${change >= 0 ? '+' : ''}${change.toFixed(2)}%`);
  }
}

const LEGEND_KEY = 'market.legendHidden';
// Indicator legend can cover the candles on a phone, so it folds away; the choice sticks, phones start folded.
function legendHidden() {
  try { const v = localStorage.getItem(LEGEND_KEY); if (v !== null) return v === '1'; } catch { /* storage blocked */ }
  return window.matchMedia?.('(max-width: 700px)').matches ?? false;
}
function applyLegendHidden(hidden) {
  document.body.classList.toggle('legend-off', hidden);
  for (const b of document.querySelectorAll('.legend-toggle')) b.textContent = hidden ? '指标 ▸' : '指标 ▾';
}
function createLegendToggle() {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'legend-toggle';
  b.textContent = legendHidden() ? '指标 ▸' : '指标 ▾';
  b.addEventListener('click', event => {
    event.stopPropagation();
    const hidden = !document.body.classList.contains('legend-off');
    try { localStorage.setItem(LEGEND_KEY, hidden ? '1' : '0'); } catch { /* storage blocked */ }
    applyLegendHidden(hidden);
  });
  return b;
}
document.body.classList.toggle('legend-off', legendHidden());

function paintLegend(panel, time = null) {
  if (!panel?.legend || panel.empty) return;
  const groups = legendItems(panel.overlayGroups, time);
  paintOiTitles(panel, time);
  if (!groups.length) { panel.legend.replaceChildren(); return; }
  const format = source === YIELD_SOURCE ? fmtYield : value => formatPrice(value, panel.precision ?? null);
  const nodes = [];
  for (const group of groups) {
    const groupEl = document.createElement('span');
    groupEl.className = 'market-legend-group';
    if (group.type === 'BOLL') {
      const swatch = document.createElement('span');
      swatch.className = 'market-legend-swatch';
      swatch.style.background = group.color;
      const title = document.createElement('span');
      title.textContent = group.title;
      groupEl.append(swatch, title);
      for (const item of group.items) {
        const itemEl = document.createElement('span');
        itemEl.className = 'market-legend-item';
        itemEl.textContent = `${item.label} ${format(item.value)}`;
        groupEl.append(itemEl);
      }
    } else {
      for (const item of group.items) {
        const itemEl = document.createElement('span');
        itemEl.className = 'market-legend-item';
        const swatch = document.createElement('span');
        swatch.className = 'market-legend-swatch';
        swatch.style.background = item.color;
        itemEl.append(swatch, document.createTextNode(`${item.label} ${format(item.value)}`));
        groupEl.append(itemEl);
      }
    }
    nodes.push(groupEl);
  }
  panel.legend.replaceChildren(...nodes);
}

function refreshIndicators() {
  for (const panel of panels) {
    if (panel.empty || !panel.chart) continue;
    drawOverlay(panel);
    if (panel.forming) paintIndicatorTail(panel, panel.forming);
    paintLegend(panel, panel.hoverTime ?? null);
  }
  syncOiLive(); // an OI indicator added or removed starts or stops its poll / socket
}

function scheduleTail(panel) {
  if (panel.tailTimer) return;
  panel.tailTimer = setTimeout(() => {
    panel.tailTimer = null;
    if (!panel.forming) return;
    paintIndicatorTail(panel, panel.forming);
    // The line under the chart says the newest close too: without this it kept the price of the last *closed* bar
    // while the chart and the watchlist moved on (64,627.70 under the chart, 64,665.90 in the list, 2026-11-17).
    // Left alone while a pointer is on any chart: then the line describes the candle under the crosshair.
    if (!pointerPanel) paintMeta(panel);
    paintLegend(panel, panel.hoverTime ?? null);
  }, TAIL_MS);
}

// Draws or moves the forming bar of one chart. `series.update()` alone: the library keeps a chart that shows its
// newest bar glued to the right edge, at the same candle width. Never set a visible range per tick — that clipped
// past the newest bar and widened the candles on every tick (T-51, see finder.mjs paintForming).
function paintForming(panel, candle) {
  if (!panel || !candle || panel.empty) return;
  const lastClosed = panel.candles.at(-1)?.time ?? -Infinity;
  if (!(candle.time > lastClosed)) return;
  const previous = panel.forming;
  if (previous && candle.time < previous.time) return;
  // The bar that just closed is closed data now: keep it even if the stream's own `closed` message never arrives.
  if (previous && candle.time > previous.time) appendClosed(panel, candleOf(previous));
  const startedBar = previous?.time !== candle.time;
  panel.forming = candle;
  try { panel.series.update(candleOf(candle)); } catch { return; /* chart rebuilt */ }
  // A new forming bar can be a noted one (the 「注」 belongs to that candle's time): every tick would be too often.
  if (startedBar) { paintMarkers(panel); paintOiForming(panel); }
  scheduleTail(panel);
}

// The last-price socket is faster than the candle socket (the candle push is throttled), so the axis price ran ahead
// of the newest candle's close. Each live price therefore also moves the forming bar's close (and widens its
// high/low); the next candle push still overwrites it with the exchange's own figures.
function followLivePrice(price) {
  if (isCnbcSource(source) || !Number.isFinite(price)) return;
  for (const panel of panels) {
    const bar = panel.forming;
    if (!bar || panel.empty || !panel.series) continue;
    if (bar.close === price) continue;
    const next = { ...bar, close: price, high: Math.max(bar.high, price), low: Math.min(bar.low, price) };
    paintForming(panel, next);
  }
}

// The exchange finished a bar: it joins the closed candles (the charts' own data) and its indicator points are
// computed once, so the overlay lines reach it.
function appendClosed(panel, candle) {
  const lastClosed = panel.candles.at(-1)?.time ?? -Infinity;
  if (!(candle.time > lastClosed)) return;
  if (panel.forming && panel.forming.time === candle.time) {
    clearTimeout(panel.tailTimer); panel.tailTimer = null; panel.forming = null;
  }
  panel.candles.push(candle);
  panel.closes.set(candle.time, candle.close);
  panel.byTime.set(candle.time, candle);
  try { panel.series.update(candleOf(candle)); } catch { return; /* chart rebuilt */ }
  paintIndicatorTail(panel, candle);
  paintMeta(panel);
  paintLegend(panel, panel.hoverTime ?? null);
}

// The venue rewrote a bar it had already closed (Deepcoin keeps changing the last seconds of a bar, see
// closedCorrection). `series.update` cannot touch a bar that is not the last point of the data set (the forming bar
// follows it), so the whole set is handed to setBars, which keeps the visible window when the bar count is unchanged.
function replaceClosed(panel, candle) {
  const candles = panel.candles.slice();
  if (!candles.length || candles.at(-1).time !== candle.time) return;
  candles[candles.length - 1] = candle;
  setBars(panel, candles);
}

const visibleLogical = panel => {
  try {
    const range = panel.chart.timeScale().getVisibleLogicalRange();
    return range && Number.isFinite(range.from) && Number.isFinite(range.to) ? range : null;
  } catch { return null; }
};

// The newest bars fill the chart at first, right edge on the last candle (so the library keeps it glued there).
function showNewest(panel) {
  const count = panel.candles.length;
  if (!count) return;
  const to = count + RIGHT_PAD;
  panel.chart.timeScale().setVisibleLogicalRange({ from: to - viewBarsOf(panel.tf), to });
}

const isSynthesizedDailyTf = tf => tf === '1W' || tf === '1M';

function makePanel(tf, answer) {
  const interval = minutesOf(tf) || 43200;
  const card = document.createElement('article');
  card.className = 'chart-card'; card.dataset.interval = interval;
  card.innerHTML = '<div class="chart-head"><h3></h3></div><div class="chart-host"></div><div class="chart-meta"></div>';
  card.querySelector('h3').textContent = tf;
  // The double-click box at the top of this card (a note on one candle of this timeframe), hidden until used.
  // bar-notes.mjs owns it, so the finder's box and this one behave exactly alike.
  const noteBox = createBarNoteBox({ submit: () => submitBarNote(panel), close: () => closeBarNote(panel) });
  card.insertBefore(noteBox.row, card.querySelector('.chart-host'));
  $('charts').append(card);
  const host = card.querySelector('.chart-host');
  const legend = document.createElement('div');
  legend.className = 'market-legend';
  const panel = { tf, interval, card, host, legend, hoverTime: null, noteBox, noteTime: null, empty: false, note: answer.note ?? '',
    candles: answer.closed, closes: new Map(answer.closed.map(candle => [candle.time, candle.close])),
    byTime: new Map(answer.closed.map(candle => [candle.time, candle])),
    overlaySeries: [], overlayGroups: [], forming: answer.forming, tailTimer: null,
    // A CNBC panel keeps the series it is built from (the provider's own bars) so the poll can rebuild its newest bars.
    request: isCnbcSource(source) ? yieldRequest(tf) : null, raw: answer.raw ?? null,
    // Weekly/monthly panels synthesize from daily bars (and Binance futures utc8 1D synthesizes from 8h bars).
    rawDaily: answer.rawDaily ?? null, formingDaily: answer.formingDaily ?? null,
    raw8h: answer.raw8h ?? null, forming8h: answer.forming8h ?? null,
    // CNBC hands back one range per panel: there is no earlier page to ask for.
    loadingEarlier: false, noMore: isCnbcSource(source), sized: false };
  if (!answer.closed.length) {
    card.classList.add('empty');
    host.textContent = `${tf} 周期没有拿到 K 线，稍后刷新试试。`;
    panel.empty = true;
    paintMeta(panel);
    return panel;
  }
  panel.chart = newChart(host);
  panel.series = panel.chart.addCandlestickSeries({ upColor: UP, downColor: DOWN, wickUpColor: UP, wickDownColor: DOWN,
    borderVisible: false, lastValueVisible: false, priceLineVisible: false });
  panel.series.setData(panel.candles);
  syncPricePrecision(panel); // before drawOverlay: the indicator lines copy the decimals
  // 价位 (T-62): the marks live in a primitive on this series (the arrows of setMarkers cannot be placed at a price).
  // Empty until paintFills hands it this panel's orders; detached with the panel in destroyPanels.
  panel.fillPrimitive = new FillPricesPrimitive();
  panel.series.attachPrimitive(panel.fillPrimitive);
  // Bar-close countdown (T-64): axis label directly below the 「实时」 price label, updated every second.
  panel.countdownPrimitive = new CountdownPrimitive({
    intervalMinutes: interval,
    timeframe: tf,
    offsetSeconds: dayOffsetSeconds(tf, source, dayBoundary),
    color: livePriceColor(resolvedTheme()),
  });
  panel.series.attachPrimitive(panel.countdownPrimitive);
  panel.selectedDotPrimitive = new SelectedDotPrimitive();
  panel.series.attachPrimitive(panel.selectedDotPrimitive);
  // Register line-drag before pricezoom on host so tryArm runs first and suspends pricezoom when armed.
  bindCondLineClick(panel, host);
  panel.priceZoom = enablePriceZoom(panel.chart, panel.series, host);
  host.append(legend);
  host.append(createLegendToggle());
  // 条件单 (T-chart-cond-cancel): hovering a dashed trigger line shows a × that cancels that order in one click.
  panel.condHover = createCondLineHover(panel);
  host.append(panel.condHover.el);
  host.addEventListener('mousemove', event => trackCondLineHover(panel, event), { passive: true });
  host.addEventListener('mouseleave', () => {
    if (panel.condOrderDrag?.active?.()) return; // the drag label follows the pointer out of the box too
    hideCondLineHover(panel);
    setCondLineDraggable(panel, false);
  });
  drawOverlay(panel);
  if (panel.forming) { try { panel.series.update(candleOf(panel.forming)); } catch { /* chart not ready */ } paintIndicatorTail(panel, panel.forming); }
  paintMarkers(panel);
  paintMeta(panel);
  paintLegend(panel);
  addSnapshotButton(card, () => snapshotPanel(panel));
  addMaximizeButton(card);
  addFillPricesButton(panel);
  // The pointer's x goes along, so the other charts line up at the moment under it (see linkTimeRanges). A released
  // pointer (and a wheel that stopped) ends the gesture: otherwise the last touched chart kept dragging the others
  // every time a new bar arrived.
  const pointerX = event => event.clientX - host.getBoundingClientRect().left;
  host.addEventListener('pointerdown', event => rangeLink?.activate(panel, pointerX(event)), { capture: true, passive: true });
  host.addEventListener('wheel', event => rangeLink?.wheel(panel, pointerX(event)), { capture: true, passive: true });
  host.addEventListener('pointermove', event => {
    pointerPanel = panel;
    condPointer = { x: event.clientX, y: event.clientY, type: event.pointerType || 'mouse' };
    if (event.buttons) rangeLink?.pointer(panel, pointerX(event));
  }, { passive: true });
  host.addEventListener('pointerleave', () => {
    if (pointerPanel !== panel) return;
    pointerPanel = null;
    condHover = null;
    paintMeta(panel);
    for (const p of panels) {
      if (p.empty) continue;
      p.hoverTime = null;
      paintLegend(p, null);
    }
  });
  panel.chart.subscribeCrosshairMove(event => {
    // The pointer is on an OI pane below: the line on this chart is the pane's copy, and live updates re-report it with
    // a price of its own; acting on it fought the pane's handler and made the other charts' lines jump between the two.
    if (oiPaneHovered(panel)) return;
    const point = event.point ?? null;
    const time = typeof event.time === 'number' ? event.time : null;
    // The library reports no time while the pointer is in the empty space right of the newest candle; the charts are
    // still lined up there, on the moment that space stands for (whitespaceHoverTime).
    const hover = time === null && point ? whitespaceHoverTime(panel, point.x) : null;
    syncCrosshair(panel, time, point ? panel.series.coordinateToPrice(point.y) : null, hover);
  });
  // Double-clicking a candle opens this card's note box. A click on the scales, past the last candle, or on a bar that
  // is not there (a gap in a session market) has no candle and opens nothing; a single click is left alone.
  panel.chart.subscribeDblClick(param => {
    const time = barTimeAt(panel, param);
    closeCondLineMenu();
    if (time !== null) openBarNote(panel, time);
  });
  // Dragged to the left edge: pull the page of bars before the oldest one. `sized` guards the first, unsized layout,
  // which reports a range from bar 0 and would fetch history nobody asked for.
  panel.chart.timeScale().subscribeVisibleLogicalRangeChange(range => {
    if (range) syncOiRange(panel, range); // the OI panes follow, sized or not
    if (!panel.sized || !range) return;
    // The window's width in bars is the zoom to keep for this timeframe (scrolling alone leaves it unchanged).
    rememberViewBars(panel.tf, range.to - range.from);
    // Zooming across FILL_LABEL_PX turns the fill arrows' text on or off (only then: markers are not redrawn per tick).
    if (panel.fillBuckets?.length && fillLabelsFit(plotWidth(panel), range.to - range.from) !== !!panel.fillLabels) {
      paintMarkers(panel);
    }
    if (range.from >= EARLIER_TRIGGER) return;
    loadEarlier(panel);
  });
  // A chart given its window before it had a size shows the wrong span: apply it once it is sized.
  const size = () => {
    if (panel.sized || !host.clientWidth) return;
    panel.sized = true;
    showNewest(panel);
  };
  size();
  if (!panel.sized) {
    panel.observer = new ResizeObserver(size);
    panel.observer.observe(host);
  }
  return panel;
}

function destroyPanels() {
  closeCondLineMenu();
  for (const panel of panels) {
    clearTimeout(panel.tailTimer);
    panel.condOrderDrag?.cancel?.();
    clearCondLines(panel);
    panel.observer?.disconnect();
    panel.oiObserver?.disconnect();
    for (const item of panel.oi?.values() ?? []) { try { item.chart.remove(); } catch { /* already gone */ } }
    try { if (panel.fillPrimitive) panel.series?.detachPrimitive(panel.fillPrimitive); } catch { /* already gone */ }
    panel.fillPrimitive = null;
    try { if (panel.countdownPrimitive) panel.series?.detachPrimitive(panel.countdownPrimitive); } catch { /* already gone */ }
    panel.countdownPrimitive = null;
    try { if (panel.selectedDotPrimitive) panel.series?.detachPrimitive(panel.selectedDotPrimitive); } catch { /* already gone */ }
    panel.selectedDotPrimitive = null;
    try { panel.chart?.remove(); } catch { /* already gone */ }
  }
  panels = []; pointerPanel = null; condHover = null; $('charts').replaceChildren();
}

// The line under a chart: the text, plus the note of the candle under the pointer in the finder's purple, so a 「注」
// can be read in full without opening the box.
function paintMetaText(box, text, barNote = '') {
  box.replaceChildren(document.createTextNode(text));
  if (!barNote) return;
  const span = document.createElement('span');
  span.className = 'bar-note-text';
  span.textContent = ` · 注：${barNote}`;
  box.append(span);
}

// The candle under the pointer (or the newest one) in words, under the chart.
function paintMeta(panel, time = null) {
  const box = panel.card.querySelector('.chart-meta');
  const note = panel.note ? ` · ${panel.note}` : '';
  const dailyNote = dayOffsetSeconds(panel.tf, source, dayBoundary) ? '（北京时间日线）' : '';
  if (panel.empty || !panel.candles.length) { box.textContent = panel.note; return; }
  const candle = time === null ? null : panel.byTime.get(time) ?? (panel.forming?.time === time ? panel.forming : null);
  const barNote = time === null ? '' : barNoteOf(panelNotes(), noteKeyAt(panel, time));
  // The owner's own fills of that candle (T-59), after the candle's numbers: 「开多 2 笔 均价 … 数量 … 手续费 …」.
  // …and, in the 点位 mode, one phrase per order instead of the per-action sums (T-62): the mark's own price is what
  // the owner wants to read there (「开多 64,320.5 ×300（3 笔）」). The 无 and 箭头 modes keep the sums: without marks the
  // per-order prices would name orders nothing on the chart points at.
  const fills = time === null ? '' : (fillPriceMarksOn(fillsOn, fillPrices, panel.tf)
    ? orderMarksText(fillPriceMarksAt(panel, time)) : fillGroupsText(fillGroupsAt(panel, time)));
  const trades = fills ? ` · ${fills}` : '';
  if (!candle) {
    const last = panel.forming ?? panel.candles.at(-1);
    paintMetaText(box, `${panel.candles.length.toLocaleString()} 根 K 线 · 最新 ${stamp(last.time)} UTC · 收 ${formatPrice(last.close, panel.precision ?? null)}`
      + (panel.forming ? '（形成中）' : '') + note + dailyNote, barNote);
    return;
  }
  const at = value => formatPrice(value, panel.precision ?? null);
  const change = candle.open > 0 ? (candle.close - candle.open) / candle.open : null;
  paintMetaText(box, `${stamp(candle.time)} UTC${panel.forming?.time === candle.time ? '（形成中）' : ''}`
    + ` · 开 ${at(candle.open)} · 高 ${at(candle.high)} · 低 ${at(candle.low)} · 收 ${at(candle.close)}`
    + (Number.isFinite(change) ? ` · ${signedPercent(change)}` : '') + note + trades + dailyNote, barNote);
}

// The moment the empty space right of the newest candle of `panel` stands for: the pointer's logical position, one bar
// of this timeframe per slot past the newest bar (the forming one included). null when the pointer is not on the plot,
// or on a session market (the yields), whose bars are not one fixed step apart — those stay unlinked in that space.
function whitespaceHoverTime(panel, x) {
  if (panel.empty || isCnbcSource(source) || !Number.isFinite(x)) return null;
  let logical;
  try { logical = panel.chart.timeScale().coordinateToLogical(x); } catch { return null; }
  return hoverTimeInWhitespace({ logical, lastIndex: panel.candles.length - 1 + (panel.forming ? 1 : 0),
    lastTime: panel.forming?.time ?? panel.candles.at(-1)?.time, stepSeconds: panel.interval * 60 });
}

// `price` is the price under the pointer: every other chart puts its horizontal line at that same price, and falls
// back to its own bar's close when unknown. Only the chart under the mouse drives the others. `hover` is the moment
// that space right of the newest candle stands for, used when `time` is null (a real bar under the pointer).
function syncCrosshair(from, time, price = null, hover = null) {
  if (syncing || from.empty) return;
  if (pointerPanel && from !== pointerPanel) return;
  // The pointer's own chart and its horizontal line: what 「按 C」 reads as the new order's trigger price.
  condHover = pointerPanel === from && Number.isFinite(price) && price > 0 ? { panel: from, price } : null;
  const moment = time ?? hover;
  syncing = true;
  try {
    from.hoverTime = time;
    paintMeta(from, time);
    paintLegend(from, time);
    syncOiCrosshair(from, time);
    for (const panel of panels) {
      if (panel === from || panel.empty) continue;
      // A timeframe that has no bar at that moment yet (it is past its own newest bar) keeps its vertical line on its
      // newest bar, so every chart shows a crosshair under the pointer instead of only the one it is over.
      const t = moment === null ? null : linkedBarTime(panel, barOpen(moment, panel.tf, source, dayBoundary));
      panel.hoverTime = t;
      paintLegend(panel, t);
      syncOiCrosshair(panel, t);
      const close = t === null ? undefined : panel.closes.get(t) ?? (panel.forming?.time === t ? panel.forming.close : undefined);
      const value = Number.isFinite(price) ? price : close;
      if (t !== null && Number.isFinite(value)) panel.chart.setCrosshairPosition(value, t, panel.series);
      else panel.chart.clearCrosshairPosition();
    }
  } finally { syncing = false; }
}

// ---- Snapshots -------------------------------------------------------------
const marketSuffix = () => (market ? ` ${marketLabel(market)}` : '');
// One line under every header: the instrument, its venue and the UTC minute the picture was taken.
const pageCaption = () => `${symbol} · ${sourceLabel(source)}${marketSuffix()} · ${utcStamp()} UTC`;

function snapshotPanel(panel) {
  if (panel.empty || !panel.chart) return;
  const label = `market-${panel.tf}`;
  const canvas = captureCard(panel.card, [panel.chart], { title: panel.tf, subtitle: pageCaption() });
  openAnnotator(canvas, { onSave: screenshotSaver(post, label), fileLabel: label });
}

// 整页截图 (T-topbar-page-screenshot): the camera asks the browser for one frame of this very tab, so the bar, all four
// charts, the right column and any open panel are in the picture. Phone browsers have no getDisplayMedia: there the
// button falls back to the loaded chart cards as one grid and says so, so the annotator still opens with something useful.
function pageGridFallback() {
  const items = panels.filter(panel => !panel.empty && panel.chart).map(panel => captureCard(panel.card, [panel.chart], {
    title: panel.tf, subtitle: pageCaption(),
  }));
  return items.length ? captureGrid(items, 2, `${items.length} 张 K 线图拼图 · ${pageCaption()}`) : null;
}

async function pageSnapshot() {
  let canvas = null;
  try {
    canvas = await captureCurrentTab();
  } catch (error) {
    // A real picker failure (permission policy, capture denied by the OS) is worth a line; only a missing API falls back.
    if (!(error instanceof PageCaptureUnsupported)) { status(`整页截图失败：${error.message}`, true); return; }
    canvas = pageGridFallback();
    if (!canvas) { status('还没有 K 线图可以截图。', true); return; }
    status('这个浏览器不支持整页截图，已改为 K 线图拼图；电脑上的 Chrome / Edge / Safari 可以截整页。');
  }
  // null is the owner closing the browser's picker: no annotator and no error line.
  if (!canvas) return;
  openAnnotator(canvas, { onSave: screenshotSaver(post, 'page-design'), fileLabel: 'page-design' });
}

// ---- Data ------------------------------------------------------------------
/**
 * What a CNBC chart says under it about the series it draws: the feed is Tradeweb's for a yield and CNBC's own for a US
 * equity, its intraday history is the `1D` / `5D` range that panel is built from, and the daily panel is three years
 * of `6M` bars.
 */
function cnbcNote(sourceId, tf) {
  const { range, base } = yieldRequest(tf);
  const feed = isUsEquitySource(sourceId) ? 'CNBC' : 'CNBC（Tradeweb）';
  if (base >= 1440) return `来源 ${feed}，日线，约 3 年`;
  return `来源 ${feed}，${base} 分钟级，约 ${range === '1D' ? '1 天' : '10 天'}盘中历史`;
}

/**
 * A CNBC panel's bars from its source series: `aggregate` is the bucket width in minutes (aggregateCandles counts
 * minutes). The last bucket is always the one still forming — the poll keeps moving it, and the indicator tail that
 * follows it — instead of a half-built bar being drawn as closed.
 */
function cnbcBarsOf(raw, aggregate, tf = '') {
  if (isSynthesizedDailyTf(tf)) return synthesizeTimeframeFromDaily(raw, null, tf, YIELD_SOURCE, dayBoundary);
  const bars = aggregate > 1 ? aggregateCandles(raw, aggregate) : [...raw];
  return bars.length > 1 ? { closed: bars.slice(0, -1), forming: bars.at(-1) } : { closed: bars, forming: null };
}

/**
 * One CNBC chart series (`1D` one-minute, `5D` five-minute, `6M` daily) of `sourceId`, read by the browser: CNBC sends
 * CORS headers, so neither Jesse nor a login token is involved. A yield is asked for by its CNBC code (`US2Y`) and a US
 * equity by its own (`NQ` -> `@ND.1`); the chart endpoint is the same for both.
 */
async function fetchCnbcSeries(sourceId, symbolName, range) {
  const code = cnbcSymbolOf(symbolName, sourceId);
  const what = isUsEquitySource(sourceId) ? '美股' : '美债';
  if (!code) throw new Error(`${symbolName} 不是 CNBC 有的${what}品种。`);
  const response = await fetchPublic(cnbcChartUrl(code, range));
  if (!response.ok) throw new Error(`CNBC ${what}行情请求失败（HTTP ${response.status}），稍后再试。`);
  const bars = parseCnbcBars(await response.json());
  if (!bars.length) throw new Error(`CNBC 没有返回 ${symbolName} 的${what}行情，稍后再试。`);
  return bars;
}

/**
 * Direct browser GET of a public market-data URL; when the browser's own network cannot reach it (a phone on mobile
 * data: "Failed to fetch") and this page is logged in, the same GET is made by Jesse on the Mac and relayed.
 */
async function fetchPublic(url) {
  try {
    return await fetch(url);
  } catch (error) {
    return relayPublic(url);
  }
}

/** The same GET made by Jesse (`POST /review/market/relay`, whitelisted public URLs only); needs the login token. */
async function relayPublic(url) {
  if (!tokenOf()) throw new Error('这个网络连不上行情源；登录 Jesse 后可以经电脑中转（页面右上角输入密码）。');
  const response = await fetch('/review/market/relay', { method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: tokenOf() }, body: JSON.stringify({ url }),
    credentials: 'same-origin' });
  if (response.status === 401) throw new Error('登录已失效：请在页面右上角重新输入密码。');
  return response;
}

async function fetchExchangeJson(url, sourceId, symbolName) {
  const response = await fetchPublic(url);
  if (!response.ok) {
    if (response.status === 400) {
      throw new Error(`${sourceLabel(sourceId)}没有「${symbolName}」这个交易对。输入 btc、BTC-USDT 或 BTC-USDT-SWAP 都可以。`);
    }
    if (response.status === 451 || response.status === 403) {
      throw new Error(`${sourceLabel(sourceId)}拒绝了这次请求（HTTP ${response.status}），这个网络所在地区可能被限制。`);
    }
    throw new Error(`${sourceLabel(sourceId)} K 线请求失败（HTTP ${response.status}），稍后再试。`);
  }
  return response.json();
}

/**
 * Binance futures `/fapi/v1/klines` ignores `timeZone`, so 1D is synthesized from 8h bars (00/08/16 UTC).
 * Each day needs 3 bars, so we ask for `limit * 3 + 2` 8h bars, paging backwards in chunks of 1500.
 */
async function fetchBinanceFuturesDaily(symbolName, { limit = KLINE_LIMIT, endTime = null } = {}) {
  let remaining = Math.max(1, Math.trunc(limit)) * 3 + 2;
  let cursor = Number.isFinite(endTime) ? endTime : null;
  let allClosed8h = [];
  let forming8h = null;
  while (remaining > 0) {
    const batch = Math.min(remaining, BINANCE_FAPI_MAX_LIMIT);
    const url = klinesUrlFor(BINANCE_SOURCE, 'swap', symbolName, '1D', { limit: batch, endTime: cursor });
    const payload = await fetchExchangeJson(url, BINANCE_SOURCE, symbolName);
    const parsed = parseKlines(payload, Date.now());
    if (cursor === null && parsed.forming) forming8h = parsed.forming;
    if (!parsed.closed.length && !parsed.forming) break;
    allClosed8h = mergeCandles(parsed.closed, allClosed8h);
    remaining -= parsed.closed.length;
    if (parsed.closed.length + (parsed.forming ? 1 : 0) < batch) break;
    const oldest = parsed.closed[0]?.time ?? parsed.forming?.time;
    if (!Number.isFinite(oldest)) break;
    cursor = endTimeBefore(oldest);
  }
  return { ...synthesizeBeijingDailyFrom8h(allClosed8h, forming8h), raw8h: allClosed8h, forming8h, note: '' };
}

/**
 * One page of candles of one source. Binance answers in one REST page (fapi for the perpetual, api/v3 for spot), OKX
 * in its own envelope; Deepcoin comes from Jesse's proxy, which reads the venue and hands back the series the panel
 * needs (a bucketed panel asks for 1m and is aggregated here, so both pages agree on buckets). The two CNBC sources are
 * one chart range each, kept whole as `raw` so the 15-second poll can rebuild the panel's newest bars from it.
 */
async function fetchCandles(sourceId, marketId, symbolName, tf, options = {}) {
  if (isCnbcSource(sourceId)) {
    const request = yieldRequest(tf);
    const raw = await fetchCnbcSeries(sourceId, symbolName, options.range ?? request.range);
    return { raw, ...cnbcBarsOf(raw, request.aggregate, tf), note: cnbcNote(sourceId, tf) };
  }
  const boundary = options.dayBoundary ?? dayBoundary;
  if (isSynthesizedDailyTf(tf)) {
    const daily = await fetchCandles(sourceId, marketId, symbolName, '1D', options);
    const synthesized = synthesizeTimeframeFromDaily(daily.closed, daily.forming, tf, sourceId, boundary);
    return { ...synthesized, rawDaily: daily.closed, formingDaily: daily.forming,
      raw8h: daily.raw8h ?? null, forming8h: daily.forming8h ?? null, note: daily.note };
  }
  const request = candleRequest(sourceId, tf, boundary);
  const limit = Math.max(1, Math.trunc((options.limit ?? pageSizeOf(sourceId)) * (request.scale ?? request.aggregate)));
  if (sourceId === DEEPCOIN_SOURCE) {
    const answer = await post(PROXY_CANDLES, { source: DEEPCOIN_SOURCE, market: marketId, symbol: symbolName,
      interval: request.interval, limit: Math.min(limit, 1000),
      ...(Number.isFinite(options.before) ? { before: Math.trunc(options.before) } : {}) });
    const parsed = parseMarketCandles(answer);
    const bucketed = request.aggregate > 1 ? aggregateAnswer(parsed.closed, parsed.forming, request.aggregate)
      : { closed: parsed.closed, forming: parsed.forming };
    return { closed: bucketed.closed, forming: bucketed.forming, note: parsed.note };
  }
  if (sourceId === BINANCE_SOURCE && marketId !== 'spot' && tf === '1D' && boundary === DAY_BOUNDARY_UTC8) {
    return fetchBinanceFuturesDaily(symbolName, { ...options, limit });
  }
  const payload = await fetchExchangeJson(
    klinesUrlFor(sourceId, marketId, symbolName, tf, { ...options, limit, dayBoundary: boundary }),
    sourceId, symbolName);
  if (sourceId === OKX_SOURCE) return { ...parseOkxCandles(payload), note: '' };
  return { ...parseKlines(payload, Date.now()), note: '' };
}

// Everything is capped at MAX_BARS like the exchange panels.
const panelAnswer = answer => ({ ...answer,
  closed: answer.closed.length > MAX_BARS ? answer.closed.slice(-MAX_BARS) : answer.closed });

// Replaces a panel's candles without moving what the owner is looking at: the visible window is shifted by the
// number of bars that came in before the bar it started on (prepended history), so nothing jumps.
function setBars(panel, next) {
  if (panel.empty) return;
  const capped = next.length > MAX_BARS ? next.slice(next.length - MAX_BARS) : next;
  const logical = visibleLogical(panel);
  const first = panel.candles[0]?.time;
  panel.candles = capped;
  panel.closes = new Map(capped.map(candle => [candle.time, candle.close]));
  panel.byTime = new Map(capped.map(candle => [candle.time, candle]));
  panel.series.setData(panel.candles);
  syncPricePrecision(panel);
  drawOverlay(panel);
  const lastClosed = panel.candles.at(-1)?.time ?? -Infinity;
  if (panel.forming && panel.forming.time <= lastClosed) {
    clearTimeout(panel.tailTimer); panel.tailTimer = null; panel.forming = null;
  }
  if (panel.forming) {
    try { panel.series.update(candleOf(panel.forming)); } catch { /* chart rebuilt */ }
    paintIndicatorTail(panel, panel.forming);
  }
  // After the forming bar is back on the data set: a note can sit on that bar, and a marker needs its candle.
  paintMarkers(panel);
  paintMeta(panel);
  paintLegend(panel, panel.hoverTime ?? null);
  if (!logical || !Number.isFinite(first)) return;
  const index = panel.candles.findIndex(candle => candle.time === first);
  // -1: the old oldest bar fell off the front (the MAX_BARS cap), so every index moved left by the trimmed bars.
  const shift = index >= 0 ? index : -(next.length - capped.length);
  if (shift) panel.chart.timeScale().setVisibleLogicalRange(shiftLogical(logical, shift));
}

/**
 * A CNBC panel redrawn from its source series after a poll: the buckets are rebuilt (the last one is still forming),
 * the visible window stays where it is, and the indicator lines reach the new last bar.
 */
function applyCnbcBars(panel) {
  if (panel.empty || !panel.raw) return;
  if (panel.raw.length > MAX_BARS) panel.raw = panel.raw.slice(-MAX_BARS);
  const { closed, forming } = cnbcBarsOf(panel.raw, panel.request.aggregate, panel.tf);
  // setBars drops the forming bar the chart was drawing (it replaces the whole data set), so it is re-created below.
  clearTimeout(panel.tailTimer); panel.tailTimer = null; panel.forming = null;
  setBars(panel, closed);
  if (forming) paintForming(panel, forming);
}

// One page of older bars for a chart dragged to its left edge. The limit keeps a timeframe at most MAX_BARS bars.
async function loadEarlier(panel) {
  if (panel.empty || panel.loadingEarlier || panel.noMore || panel.candles.length >= MAX_BARS) return;
  const version = loadVersion;
  panel.loadingEarlier = true;
  try {
    const limit = Math.min(pageSizeOf(source), MAX_BARS - panel.candles.length);
    const synthesizedDaily = isSynthesizedDailyTf(panel.tf);
    const futuresDaily = source === BINANCE_SOURCE && market !== 'spot'
      && (panel.tf === '1D' || synthesizedDaily) && dayBoundary === DAY_BOUNDARY_UTC8 && panel.raw8h?.length;
    const oldest = futuresDaily ? panel.raw8h[0].time
      : (synthesizedDaily && panel.rawDaily?.length ? panel.rawDaily[0].time : panel.candles[0].time);
    // Binance pages by `endTime` (ms, inclusive, hence the one millisecond); the proxied and OKX sources page by the
    // open time of the oldest bar already loaded.
    const query = source === BINANCE_SOURCE ? { limit, endTime: endTimeBefore(oldest) } : { limit, before: oldest };
    const answer = await fetchCandles(source, market, symbol, panel.tf, query);
    if (version !== loadVersion || panel.empty) return;
    if (synthesizedDaily) {
      if (futuresDaily) {
        if (!answer.raw8h?.length) { panel.noMore = true; return; }
        const merged8h = mergeCandles(panel.raw8h, answer.raw8h);
        if (merged8h.length === panel.raw8h.length) { panel.noMore = true; return; }
        panel.raw8h = merged8h;
        const daily = synthesizeBeijingDailyFrom8h(panel.raw8h, panel.forming8h);
        panel.rawDaily = daily.closed;
        if (daily.forming) panel.formingDaily = daily.forming;
      } else {
        if (!answer.rawDaily?.length) { panel.noMore = true; return; }
        const mergedDaily = mergeCandles(panel.rawDaily ?? [], answer.rawDaily);
        if (mergedDaily.length === (panel.rawDaily?.length ?? 0)) { panel.noMore = true; return; }
        panel.rawDaily = mergedDaily;
      }
      const synthesized = synthesizeTimeframeFromDaily(panel.rawDaily, panel.formingDaily, panel.tf, source, dayBoundary);
      setBars(panel, synthesized.closed);
      if (synthesized.forming) paintForming(panel, synthesized.forming);
    } else if (futuresDaily) {
      if (!answer.raw8h?.length) { panel.noMore = true; return; }
      const merged8h = mergeCandles(panel.raw8h, answer.raw8h);
      if (merged8h.length === panel.raw8h.length) { panel.noMore = true; return; }
      panel.raw8h = merged8h;
      const synthesized = synthesizeBeijingDailyFrom8h(panel.raw8h, panel.forming8h);
      const next = mergeCandles(panel.candles, synthesized.closed);
      setBars(panel, next);
    } else {
      const { closed } = answer;
      if (!closed.length) { panel.noMore = true; return; /* the contract's listing is the end of the history */ }
      const next = mergeCandles(panel.candles, closed);
      if (next.length === panel.candles.length) { panel.noMore = true; return; }
      setBars(panel, next);
    }
    // The window grew to the left: an older candle may hold an older fill, so the range is asked for again.
    if (fillsBegin !== null && Number.isFinite(panel.candles[0]?.time) && panel.candles[0].time < fillsBegin) loadFills();
  } catch {
    // A failed page just leaves the history as it was; the next drag towards the left tries again.
  } finally { panel.loadingEarlier = false; }
}

// The newest bars of one timeframe, merged into what is already loaded (by open time, newest wins).
async function refreshPanel(panel, version) {
  if (panel.empty) return;
  try {
    const answer = await fetchCandles(source, market, symbol, panel.tf, { limit: pageSizeOf(source) });
    if (version !== loadVersion) return;
    if (answer.raw8h) panel.raw8h = mergeCandles(panel.raw8h ?? [], answer.raw8h);
    if (answer.forming8h && (!panel.forming8h || answer.forming8h.time >= panel.forming8h.time)) {
      panel.forming8h = answer.forming8h;
    }
    if (isSynthesizedDailyTf(panel.tf)) {
      if (answer.rawDaily) panel.rawDaily = mergeCandles(panel.rawDaily ?? [], answer.rawDaily);
      if (answer.formingDaily && (!panel.formingDaily || answer.formingDaily.time >= panel.formingDaily.time)) {
        panel.formingDaily = answer.formingDaily;
      }
      const synthesized = synthesizeTimeframeFromDaily(panel.rawDaily ?? [], panel.formingDaily, panel.tf, source, dayBoundary);
      if (!synthesized.closed.length) return;
      setBars(panel, mergeCandles(panel.candles, synthesized.closed));
      if (synthesized.forming && (!panel.forming || synthesized.forming.time >= panel.forming.time)) {
        paintForming(panel, synthesized.forming);
      }
      return;
    }
    if (!answer.closed.length) return;
    setBars(panel, mergeCandles(panel.candles, answer.closed));
    // The REST answer's forming bar is a snapshot of the same bar the stream is drawing: only replace ours with a
    // newer one, never move it backwards.
    if (answer.forming && (!panel.forming || answer.forming.time > panel.forming.time)) paintForming(panel, answer.forming);
  } catch {
    // A failed catch-up just leaves the history as it was; the socket keeps pushing, and the next reconnect or the
    // next drag towards the left asks again.
  }
}

async function refreshAll() {
  const version = loadVersion;
  await Promise.all(panels.map(panel => refreshPanel(panel, version)));
}

// ---- Building --------------------------------------------------------------
// Builds every checked timeframe from freshly fetched candles. Only a symbol / timeframe change (and the first
// draw) goes through here: live updates change the charts in place.
async function render() {
  const version = ++loadVersion;
  const ordered = [...renderedTimeframes()].sort((a, b) => MARKET_TIMEFRAMES.indexOf(a) - MARKET_TIMEFRAMES.indexOf(b));
  status(`正在读取 ${symbol} 的 K 线…`);
  let answers;
  try { answers = await Promise.all(ordered.map(tf => fetchCandles(source, market, symbol, tf, { limit: pageSizeOf(source) }))); }
  catch (error) { if (version === loadVersion) status(error.message, true); return; }
  if (version !== loadVersion) return;
  destroyPanels();
  panels = ordered.map((tf, i) => makePanel(tf, panelAnswer(answers[i])));
  paintAllCondLines();
  rangeLink = linkTimeRanges(panels.filter(panel => !panel.empty));
  status('');
  // The sockets (or, for a proxied source, the poll's own line) own the light red line, so the stream state is
  // settled first.
  syncStreams();
  syncOiLive(); // after the panels exist: a new symbol restarts the OI poll / socket, a CNBC symbol stops them
  if (isCnbcSource(source)) paintCnbcPrice(); else paintLivePrice();
  if (panels[0]) paintMeta(panels[0]);
  paintLastPrice();
  // 我的成交: the freshly built panels get the fills already read (a timeframe change keeps them), and the window of a
  // new instrument / a newly opened page is asked for once.
  paintFills();
  syncFillsPolling();
  syncFillsWait();
  loadFills();
}

/**
 * Switches the whole page to another instrument (source + market + symbol). One cheap request first: a typo must be
 * reported instead of wiping the charts that are on screen. Returns false when the instrument could not be read.
 */
async function openSelection(nextSource, nextMarket, input) {
  const wantedMarket = normalizeMarket(nextSource, nextMarket);
  const next = symbolOf(nextSource, wantedMarket, input);
  if (!next) {
    status(isYieldSource(nextSource)
      ? '请选一个美债品种：US03M / US02Y / US05Y / US10Y / US20Y / US30Y。'
      : (isUsEquitySource(nextSource)
        ? '请输入美股代码，例如 QQQ、NQ、NVDA、@ND.1。'
        : (nextSource === BINANCE_SOURCE ? '请输入币种，例如 btc、BTCUSDT、BTC-USDT。'
          : '请输入币种，例如 btc、BTC-USDT、BTC-USDT-SWAP。')), true);
    return false;
  }
  const same = nextSource === source && wantedMarket === market && next === symbol;
  const version = ++loadVersion;
  try {
    // A yield / a US equity is probed with the small `1D` range (a few hundred one-minute bars) instead of the panel's
    // whole series.
    await fetchCandles(nextSource, wantedMarket, next, renderedTimeframes()[0],
      isCnbcSource(nextSource) ? { range: YIELD_POLL_RANGE } : { limit: 5 });
  } catch (error) {
    if (version === loadVersion) { status(error.message, true); paintSource(); }
    return false;
  }
  if (version !== loadVersion) return false;
  // 手机端: a pick from the 自选 drawer closes it (and the control drawer) so the charts are visible at once.
  closeMobileDrawers();
  // The highlighted note of a 备注 row belonged to the instrument that was on screen.
  chosenNote = null;
  // The topbar controls and the product list follow the instrument that was just opened, so the next 查看 / ☆ acts on it.
  browseSource = nextSource;
  if (same) { paintSource(); paintAside(); await render(); return true; }
  source = nextSource; market = wantedMarket; symbol = next;
  // The fills belonged to the instrument that was on screen; render() asks for this one's. The push's counter goes back
  // to 0 as well, so the next instrument gets the layer's retained fills too (its own REST store dedups them), and the
  // wait loop of the old instrument is ended — its answer must not land on the new instrument's rows.
  fillRows = []; fillsBegin = null; fillsSeq = 0;
  stopFillsWait();
  // The product list's sub-tab stays on the market it showed, unless this source has no such market.
  listMarket = normalizeMarket(browseSource, listMarket);
  saveSelection();
  livePrice = null;
  paintSource(); paintAside(); paintWatchlist(); paintLastPrice();
  syncStreams(); syncPolling();
  if (asideTab === 'products') loadProducts();
  await render();
  // The notes are the whole label file; read again so a note written elsewhere (the finder, a restart) is drawn.
  loadNotes();
  return true;
}

/**
 * The dropdown (T-source-keep-chart): browse another venue's products without moving the chart on screen. Only the
 * topbar controls and the right column follow; the chart's `source` / `market` / `symbol`, its candles, live price,
 * fills and conditional orders stay exactly as they were until 查看 or a product / 自选 row opens something.
 */
function switchSource(next) {
  if (!MARKET_SOURCES.some(entry => entry.id === next) || next === browseSource) { paintSource(); return; }
  browseSource = next;
  listMarket = normalizeMarket(browseSource, listMarket);
  productRows = [];
  productError = '';
  productShown = PRODUCT_PAGE;
  productCategory = 'all';
  productSubcategory = 'all';
  paintSource();
  paintAside();
  syncTickerPolling();
  if (asideTab === 'products') loadProducts();
}

function paintSource() {
  const select = $('m-source');
  select.replaceChildren(...MARKET_SOURCES.map(entry => {
    const option = document.createElement('option'); option.value = entry.id; option.textContent = entry.label;
    return option;
  }));
  select.value = browseSource;
  select.onchange = () => switchSource(select.value);
  paintSymbolBox();
}

// The symbol control follows the browsing source: a text box for an exchange (with that venue's own spelling), a text
// box for 美股 / 指数 (any ticker CNBC quotes, plus the built-in QQQ / NQ / NVDA shortcuts), the six whitelisted codes for
// the yields (the upstream has nothing else, so typing is pointless there). While the dropdown browses a venue the chart
// is not on, the box starts empty (yields: US10Y) so the next 查看 addresses that venue.
function paintSymbolBox() {
  const select = $('m-yield'), input = $('m-symbol');
  const yields = browseSource === YIELD_SOURCE;
  const onChart = browseSource === source;
  input.hidden = yields;
  $('m-yield-label').hidden = !yields;
  if (isUsEquitySource(browseSource)) {
    input.value = onChart ? symbol : '';
    input.placeholder = '如 QQQ / NQ / NVDA / @ND.1';
    return;
  }
  if (!yields) {
    input.value = onChart ? symbol : '';
    input.placeholder = browseSource === BINANCE_SOURCE ? 'btc / BTCUSDT / BTC-USDT' : 'btc / BTC-USDT / BTC-USDT-SWAP';
    return;
  }
  select.replaceChildren(...YIELD_INSTRUMENTS.map(({ symbol: code, name }) => {
    const option = document.createElement('option'); option.value = code; option.textContent = `${code}（${name}）`;
    return option;
  }));
  select.value = onChart ? (normalizeYieldSymbol(symbol) || DEFAULT_YIELD_SYMBOL) : DEFAULT_YIELD_SYMBOL;
  select.onchange = () => openSelection(browseSource, null, select.value);
}

// ---- Left column: 「自选 | <数据源>」 ----------------------------------------
const rowLabel = item => instrumentName(item.source, item.symbol);
const itemTag = item => [sourceLabel(item.source), item.market ? marketLabel(item.market) : ''].filter(Boolean).join(' ');

function paintAside() {
  for (const button of document.querySelectorAll('.aside-tab')) {
    const tab = button.dataset.tab;
    button.setAttribute('aria-pressed', String(tab === asideTab));
    if (tab === 'products') button.textContent = sourceLabel(browseSource);
  }
  $('watchlist').hidden = asideTab !== 'watch';
  $('products').hidden = asideTab !== 'products';
  $('notes').hidden = asideTab !== 'notes';
  if (asideTab === 'products') paintProducts();
  if (asideTab === 'notes') paintNoteList();
}

function paintAsideCollapsed() {
  document.body.classList.toggle('aside-collapsed', asideCollapsed);
  const toggle = $('aside-toggle');
  if (!toggle) return;
  // The column is on the right: it folds toward the right edge, so the expanded arrow points right.
  toggle.textContent = asideCollapsed ? '‹' : '›';
  const label = asideCollapsed ? '展开自选' : '收起自选';
  toggle.title = label;
  toggle.setAttribute('aria-label', label);
  toggle.setAttribute('aria-expanded', String(!asideCollapsed));
}

function setAsideCollapsed(next) {
  asideCollapsed = Boolean(next);
  write(MARKET_KEYS.asideCollapsed, asideCollapsed ? '1' : '0');
  paintAsideCollapsed();
  requestAnimationFrame(() => {
    window.dispatchEvent(new Event('resize'));
    for (const panel of panels) {
      if (panel.empty || !panel.chart || !panel.host?.clientWidth) continue;
      panel.chart.resize(panel.host.clientWidth, mainChartHeight(panel));
    }
  });
}

function setAsideTab(tab) {
  asideTab = tab === 'products' ? 'products' : tab === 'notes' ? 'notes' : 'watch';
  write(MARKET_KEYS.aside, asideTab);
  paintAside();
  syncTickerPolling();
  if (asideTab === 'products') loadProducts();
  // The list is read from the file again when its tab is opened: a note may have been written on the finder since.
  if (asideTab === 'notes') loadNotes();
}

// ---- Top bar drawers (T-narrow-topbar) --------------------------------------
// 使用说明: the long usage text of the page lives in a drawer under the bar (the bar's 说明 button opens it), folded away
// by default so it does not eat chart height. The open state survives a reload in localStorage.
const NOTICE_KEY = 'jesse.market.notice.open';
function applyNotice(open) {
  const drawer = $('market-notice'), button = $('notice-toggle');
  if (!drawer || !button) return;
  drawer.hidden = !open;
  button.setAttribute('aria-expanded', String(open));
}
function setNoticeOpen(open) {
  applyNotice(open);
  write(NOTICE_KEY, open ? '1' : '0');
}
function paintNotice() {
  applyNotice(read(NOTICE_KEY) === '1');
}
// 页面导航 (T-topbar-nav-menu): the two page links live behind one icon button at the right end of the bar, so the ~44 px
// row fits a 1920 px window without scrolling. The menu is a fixed panel outside <header> (the bar clips overflow-y);
// clicking anywhere else or pressing Escape closes it again.
function setNavMenuOpen(open) {
  const menu = $('nav-menu'), toggle = $('nav-toggle');
  if (!menu || !toggle) return;
  menu.hidden = !open;
  toggle.setAttribute('aria-expanded', String(open));
}
// The bar is one row on a desktop, but a phone (or the login box of a logged-out page) can make it taller: the sticky
// right column and the two drawers hang off its measured height instead of a hard-coded 44 px.
function watchTopbarHeight() {
  const bar = document.querySelector('.market-topbar');
  if (!bar) return;
  const apply = () => {
    const height = Math.round(bar.getBoundingClientRect().height);
    if (height > 0) document.documentElement.style.setProperty('--market-topbar-h', `${height}px`);
  };
  apply();
  if (typeof ResizeObserver === 'function') new ResizeObserver(apply).observe(bar);
  else window.addEventListener('resize', apply);
}

// ---- Phone drawers (T-mobile-layout) ---------------------------------------
// On a phone both the 自选 card and the whole toolbar are drawers hanging under the one-row bar (body classes, styled in
// review.css under @media(max-width:700px)): closed they take no layout space, so the first K-line chart fills the
// screen between the bar and the bottom 下单 bar. The two buttons are display:none on a desktop, so the classes below
// never change a desktop layout.
const MOBILE_WATCH_CLASS = 'mobile-watch-open';
const MOBILE_CONTROLS_CLASS = 'mobile-controls-open';
const mobileDrawerOpen = () => document.body.classList.contains(MOBILE_WATCH_CLASS)
  || document.body.classList.contains(MOBILE_CONTROLS_CLASS);
function closeMobileDrawers() {
  document.body.classList.remove(MOBILE_WATCH_CLASS, MOBILE_CONTROLS_CLASS);
  $('m-mobile-sym')?.setAttribute('aria-expanded', 'false');
  $('m-mobile-tools')?.setAttribute('aria-expanded', 'false');
}
// Only one overlay at a time: opening a drawer closes the other drawer and the two bottom sheets (持仓 / 条件单), so a
// tap on the chart never lands on a hidden layer.
function setMobileDrawer(which, open) {
  const watch = which === 'watch';
  const own = watch ? MOBILE_WATCH_CLASS : MOBILE_CONTROLS_CLASS;
  const other = watch ? MOBILE_CONTROLS_CLASS : MOBILE_WATCH_CLASS;
  const button = $(watch ? 'm-mobile-sym' : 'm-mobile-tools');
  const otherButton = $(watch ? 'm-mobile-tools' : 'm-mobile-sym');
  document.body.classList.remove(other);
  otherButton?.setAttribute('aria-expanded', 'false');
  document.body.classList.toggle(own, open);
  button?.setAttribute('aria-expanded', String(open));
  if (!open) return;
  document.body.classList.remove('pos-open');
  $('trade-summary')?.setAttribute('aria-expanded', 'false');
  setCondListOpen(false);
}
function toggleMobileDrawer(which) {
  const on = which === 'watch' ? MOBILE_WATCH_CLASS : MOBILE_CONTROLS_CLASS;
  setMobileDrawer(which, !document.body.classList.contains(on));
}

// ---- Watchlist -------------------------------------------------------------
function paintWatchlist() {
  watchRows.clear();
  const box = $('watchlist');
  // Only a mixed list needs the venue tag: with one source and one market the whole sidebar is that one.
  const mixed = new Set(watchlist.map(item => `${item.source}|${item.market ?? ''}`)).size > 1;
  box.replaceChildren(...watchlist.map(item => {
    const row = document.createElement('div');
    row.className = 'watch-row';
    row.dataset.source = item.source;
    row.setAttribute('aria-pressed', String(item.source === source && item.symbol === symbol
      && (item.market ?? null) === (market ?? null)));
    const button = document.createElement('button');
    button.type = 'button'; button.className = 'watch-main';
    button.setAttribute('aria-label', `看 ${item.symbol}（${itemTag(item)}）的行情`);
    // Two lines (owner's layout, 2026-11-17): name · price · change on one line, the price and the change right-aligned
    // so the numbers of every row line up; under it the venue in small type, right-aligned.
    const tag = document.createElement('span');
    tag.className = 'watch-tag';
    tag.textContent = mixed ? itemTag(item)
      : (item.market ? marketLabel(item.market) : (item.source === YIELD_SOURCE ? '美债' : sourceLabel(item.source)));
    const badge = document.createElement('span');
    badge.className = 'watch-badge';
    badge.hidden = true;
    const badgeArrow = document.createElement('span');
    badgeArrow.className = 'watch-badge-arrow';
    const badgeText = document.createElement('span');
    badgeText.className = 'watch-badge-text';
    badge.append(badgeArrow, badgeText);
    const sub = document.createElement('span');
    sub.className = 'watch-sub';
    // 休市 / 盘前 / 盘后 capsule (T-cnbc-market-status-badge): a CNBC instrument whose quote is not live right now says
    // so next to the 20-day badge, so a frozen QQQ is never mistaken for a live one. `paintQuotes` fills it in.
    const mkt = document.createElement('span');
    mkt.className = 'watch-mkt';
    mkt.hidden = true;
    // 中文名备注 (T-tradfi-cn-names / T-cnbc-us-equities): a Binance TradFi contract or a US instrument carries a small
    // grey name between the badge and the venue tag. It is one truncated line in the sub line, so adding it can never
    // grow the row.
    const cnName = tradfiCnName(item.source, item.symbol);
    const cn = document.createElement('span');
    cn.className = 'watch-cn';
    cn.textContent = cnName;
    cn.hidden = !cnName;
    sub.append(badge, cn, tag);
    // The session capsule sits right after the 20-day badge, before the 中文名, so the two badges never crowd the
    // venue tag on the right of the sub line.
    sub.insertBefore(mkt, cn);
    if (cnName) button.title = `${item.symbol}｜${cnName}（${itemTag(item)}）`;
    const line = document.createElement('span');
    line.className = 'watch-line';
    const name = document.createElement('strong');
    name.textContent = rowLabel(item);
    const price = document.createElement('span'); price.className = 'watch-last';
    const change = document.createElement('span'); change.className = 'watch-change';
    line.append(name, price, change);
    button.append(line, sub);
    button.onclick = () => openSelection(item.source, item.market, item.symbol);
    const remove = document.createElement('button');
    remove.type = 'button'; remove.className = 'watch-del'; remove.textContent = '×';
    remove.setAttribute('aria-label', `把 ${item.symbol}（${itemTag(item)}）从自选里删掉`);
    remove.onclick = event => { event.stopPropagation(); dropWatch(item); };
    const handle = document.createElement('span');
    handle.className = 'watch-drag'; handle.textContent = '⠿';
    handle.title = '按住上下拖动，调整自选顺序';
    handle.onpointerdown = event => startWatchDrag(event, row);
    row.append(handle, button, remove);
    watchRows.set(watchKey(item), { row, price, change, badge, badgeArrow, badgeText, mkt, item });
    return row;
  }));
  paintQuotes();
}

function paintBreakoutBadge(parts, quote) {
  if (!parts.badge) return;
  const entry = breakoutCache.get(watchKey(parts.item));
  if (!isBreakoutWatched(parts.item) || !entry || entry.failures >= 3 || !entry.bars || !Number.isFinite(quote?.price)) {
    parts.badge.hidden = true;
    parts.badge.className = 'watch-badge';
    parts.badge.removeAttribute('title');
    return;
  }
  const result = breakoutStatus(entry.bars, quote.price, BREAKOUT_DAYS);
  if (result.state === 'none') {
    parts.badge.hidden = true;
    parts.badge.className = 'watch-badge';
    parts.badge.removeAttribute('title');
    return;
  }
  const high = result.state === 'high';
  parts.badgeArrow.textContent = high ? '↑' : '↓';
  parts.badgeText.textContent = `${BREAKOUT_DAYS}日${high ? '高' : '低'}`;
  parts.badge.className = `watch-badge ${high ? 'up' : 'down'}`;
  const yields = parts.item.source === YIELD_SOURCE;
  const offset = dayOffsetSeconds('1D', parts.item.source, dayBoundary);
  const date = Number.isFinite(result.since) ? new Date((result.since + offset) * 1000).toISOString().slice(0, 10) : '';
  const levelText = yields ? fmtYield(result.level) : fmtPrice(result.level);
  parts.badge.title = `创 ${BREAKOUT_DAYS} 日新${high ? '高' : '低'}｜原${high ? '高' : '低'}点 ${levelText}${date ? ` · ${date}` : ''}`;
  parts.badge.hidden = false;
}

function paintMarketTag(parts, quote) {
  if (!parts.mkt) return;
  const label = quote?.marketLabel ?? '';
  parts.mkt.textContent = label;
  parts.mkt.hidden = !label;
  // 休市 is the muted "this price is frozen" chip; 盘前 / 盘后 is the warm "trading, but not the regular session" one.
  parts.mkt.className = `watch-mkt${quote?.marketState === 'closed' ? ' closed' : ' ext'}`;
  if (!label) { parts.mkt.removeAttribute('title'); return; }
  parts.mkt.title = `${label}（上次报价：${quote?.lastDate || '—'}）`;
}

function paintQuotes() {
  for (const [key, parts] of watchRows) {
    const quote = quotes.get(key);
    const yields = parts.item.source === YIELD_SOURCE;
    parts.price.textContent = quote && Number.isFinite(quote.price)
      ? (yields ? fmtYield(quote.price) : fmtPrice(quote.price)) : '—';
    // A yield's change is in percentage points (+0.03), a pair's is a percentage of its open (+1.20%).
    parts.change.textContent = quote && Number.isFinite(quote.change)
      ? (yields ? signedPoints(quote.change) : signedPercent(quote.change)) : '';
    // 涨绿跌红, like every other page of the review extension.
    const dir = quote?.change > 0 ? ' up' : quote?.change < 0 ? ' down' : '';
    parts.price.className = `watch-last${dir}`;
    parts.change.className = `watch-change${dir}`;
    paintBreakoutBadge(parts, quote);
    paintMarketTag(parts, quote);
  }
  paintLastPrice();
}

const inWatchlist = item => watchlist.some(existing => sameWatchItem(existing, item));

/**
 * 「加入自选」 of the toolbar: the instrument the topbar addresses — the browsing venue while the chart is elsewhere
 * (T-source-keep-chart), so switching to Binance and typing `sol` adds Binance's SOL.
 */
function addWatch(nextSource, nextMarket, input) {
  const wanted = normalizeMarket(nextSource, nextMarket);
  const name = symbolOf(nextSource, wanted, input);
  if (!name) return;
  const item = watchItem({ source: nextSource, market: wanted, symbol: name });
  if (item) addWatchItem(item);
}

// Custom order of the watchlist: press the ⠿ handle and drag the row up or down. Pointer events (not HTML drag and
// drop) so it also works with a finger on a phone or tablet. The rows move live while dragging; the new order is
// saved when the pointer is released.
function startWatchDrag(event, row) {
  event.preventDefault();
  const box = $('watchlist');
  const from = [...box.children].indexOf(row);
  if (from < 0) return;
  const horizontal = getComputedStyle(box).flexDirection === 'row'; // the phone layout lays the rows out side by side
  row.classList.add('dragging');
  try { event.target.setPointerCapture(event.pointerId); } catch { /* still follows window events */ }
  const move = moving => {
    for (const other of box.children) {
      if (other === row) continue;
      const rect = other.getBoundingClientRect();
      const inside = horizontal ? moving.clientX >= rect.left && moving.clientX <= rect.right
        : moving.clientY >= rect.top && moving.clientY <= rect.bottom;
      if (!inside) continue;
      const before = horizontal ? moving.clientX < rect.left + rect.width / 2 : moving.clientY < rect.top + rect.height / 2;
      box.insertBefore(row, before ? other : other.nextSibling);
      break;
    }
  };
  const end = () => {
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', end);
    window.removeEventListener('pointercancel', end);
    row.classList.remove('dragging');
    const to = [...box.children].indexOf(row);
    if (to === from) return;
    watchlist = moveWatchItem(watchlist, from, to);
    write(MARKET_KEYS.watchlist, JSON.stringify(watchlist));
    paintWatchlist();
  };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', end);
  window.addEventListener('pointercancel', end);
}

function dropWatch(item) {
  watchlist = removeFromWatchlist(watchlist, item);
  if (!watchlist.length) { watchlist = restoreWatchlist(null); status('自选不能全删光，已恢复默认列表。', true); }
  write(MARKET_KEYS.watchlist, JSON.stringify(watchlist));
  const keys = new Set(watchlist.map(watchKey));
  quotes = new Map([...quotes].filter(([key]) => keys.has(key)));
  for (const key of breakoutCache.keys()) { if (!keys.has(key)) breakoutCache.delete(key); }
  paintWatchlist(); paintProducts();
  syncStreams();
  syncBreakoutPolling();
}

/** The ☆ / ★ of a product row: one click adds the row to the watchlist, the next removes it. */
function toggleStar(item) {
  if (inWatchlist(item)) dropWatch(item); else addWatchItem(item);
}

/** One row into the watchlist (the toolbar button and a product row's ☆ share this). */
function addWatchItem(item) {
  if (inWatchlist(item)) return;
  if (watchlist.length >= MAX_WATCHLIST) { status(`自选最多 ${MAX_WATCHLIST} 个，先删掉一个再加。`, true); return; }
  watchlist = addToWatchlist(watchlist, item);
  write(MARKET_KEYS.watchlist, JSON.stringify(watchlist));
  paintWatchlist(); paintProducts();
  syncStreams();
  syncBreakoutPolling();
}

// ---- Product list ----------------------------------------------------------
// Every function below reads `browseSource` (T-source-keep-chart): the list is the browsing venue's, even while the
// chart on screen belongs to another one. The watchlist, the candles, the fills and the conditional orders stay on the
// chart's own `source`.
/** The rows the second tab lists: the browsing venue's tickers, the six yields, or the built-in US list. */
function productList() {
  if (browseSource === YIELD_SOURCE) {
    return YIELD_INSTRUMENTS.map(({ symbol: code, name }) => {
      const quote = quotes.get(watchKey({ source: YIELD_SOURCE, market: null, symbol: code }));
      return { symbol: code, name, last: quote?.price, change: quote?.change };
    });
  }
  // 美股 / 指数: the built-in list (CNBC carries anything, but a list of every US ticker would be a product list the
  // upstream does not serve); the price and the percent change come from the same quote request as the watchlist.
  if (isUsEquitySource(browseSource)) {
    return US_EQUITY_INSTRUMENTS.map(({ symbol: code, name }) => {
      const quote = quotes.get(watchKey({ source: US_EQUITY_SOURCE, market: null, symbol: code }));
      return { symbol: code, name, last: quote?.price, change: quote?.change };
    });
  }
  return productRows;
}

function paintProducts() {
  // 合约 / 现货 is a sub-tab of the list, and the yields have none.
  const subTabs = $('product-markets');
  const markets = marketsOf(browseSource);
  subTabs.hidden = markets.length === 0;
  subTabs.replaceChildren(...MARKETS.filter(entry => markets.includes(entry.id)).map(entry => {
    const button = document.createElement('button');
    button.type = 'button'; button.className = 'product-market';
    button.textContent = entry.label;
    button.setAttribute('aria-pressed', String(entry.id === listMarket));
    button.onclick = () => {
      if (listMarket === entry.id) return;
      listMarket = entry.id;
      write(MARKET_KEYS.listMarket, listMarket);
      productShown = PRODUCT_PAGE;
      paintProducts();
      loadProducts();
    };
    return button;
  }));
  const search = $('product-search');
  if (search.value !== productQuery) search.value = productQuery;
  search.placeholder = isYieldSource(browseSource) ? '搜索，如 10y'
    : (isUsEquitySource(browseSource) ? '搜索代码或中文名，如 qqq / 纳指 / nvda'
      : (browseSource === BINANCE_SOURCE && listMarket === 'swap' ? '搜索代码或名称，如 nvda / 英伟达' : '搜索，如 sol'));

  // Only Binance's contract list carries the venue's own labels; on spot and on the other venues both pill rows are
  // hidden and the picks fall back to 「全部」, so a leftover family filter cannot empty a list it does not describe.
  const categoriesOn = browseSource === BINANCE_SOURCE && listMarket === 'swap';
  if (!categoriesOn) { productCategory = 'all'; productSubcategory = 'all'; }
  paintProductCategories(categoriesOn);

  const rows = filterProducts(filterProductsByCategory(productList(), binanceCategories, productCategory, productSubcategory), productQuery,
    row => tradfiCnName(browseSource, row.symbol));
  const shown = rows.slice(0, productShown);
  const box = $('product-list');
  box.replaceChildren(...shown.map(row => productRow(row)));
  const more = $('product-more');
  more.hidden = rows.length <= shown.length;
  more.textContent = `显示更多（还有 ${(rows.length - shown.length).toLocaleString()} 个）`;
  const count = $('product-count');
  // The count follows the filters on screen (categories and search), which is what the row list above it holds.
  count.textContent = rows.length
    ? (isCnbcSource(browseSource)
      ? `${rows.length.toLocaleString()} 个品种` + (productError ? ' · 报价刷新失败，稍后重试' : '')
      : `${rows.length.toLocaleString()} 个 USDT 产品` + (productError ? ' · 报价刷新失败，稍后重试' : ''))
    : (productError ? '报价刷新失败，稍后重试' : (isCnbcSource(browseSource) ? '' : '正在读取产品列表…'));
}

/** One pill of the category / sub-category rows. */
function productCategoryButton(entry, active, onPick) {
  const button = document.createElement('button');
  button.type = 'button'; button.className = 'product-cat';
  button.textContent = entry.label;
  button.setAttribute('aria-pressed', String(entry.id === active));
  button.onclick = onPick;
  return button;
}

/**
 * The two pill rows above the search box: the families of `BINANCE_PRODUCT_GROUPS` and, under the picked family, its
 * sub-filter from `BINANCE_PRODUCT_SUBS` (only once the labels have landed — an empty map has nothing to filter).
 * Picking either one restarts the list at its first page.
 */
function paintProductCategories(shown) {
  const groups = $('product-categories');
  const subs = $('product-subcategories');
  groups.hidden = !shown;
  groups.replaceChildren(...(shown ? BINANCE_PRODUCT_GROUPS.map(entry => productCategoryButton(entry, productCategory, () => {
    if (productCategory === entry.id) return;
    productCategory = entry.id;
    productSubcategory = 'all';
    productShown = PRODUCT_PAGE;
    paintProducts();
  })) : []));
  const subEntries = BINANCE_PRODUCT_SUBS[productCategory] ?? [];
  const subsOn = shown && !!subEntries.length && (binanceCategories?.size ?? 0) > 0;
  subs.hidden = !subsOn;
  subs.replaceChildren(...(subsOn ? subEntries.map(entry => productCategoryButton(entry, productSubcategory, () => {
    if (productSubcategory === entry.id) return;
    productSubcategory = entry.id;
    productShown = PRODUCT_PAGE;
    paintProducts();
  })) : []));
  if (shown) ensureBinanceCategories();
}

/**
 * Reads Binance's product labels once per session (`/fapi/v1/exchangeInfo`, public and CORS-open). A failure is silent:
 * the list then stays on 「全部」 instead of blocking the products behind a request the page cannot make.
 */
async function ensureBinanceCategories() {
  if (browseSource !== BINANCE_SOURCE || listMarket !== 'swap') return;
  if (binanceCategories || binanceCategoriesLoading) return;
  binanceCategoriesLoading = true;
  try {
    const response = await fetchPublic(BINANCE_EXCHANGE_INFO_URL);
    if (!response.ok) return;
    binanceCategories = parseBinanceCategories(await response.json());
    paintProducts();
  } catch {
    // No labels, no categories: 全部 still lists every product.
  } finally {
    binanceCategoriesLoading = false;
  }
}

function productRow(row) {
  const item = watchItem({ source: browseSource, market: isYieldSource(browseSource) ? null : listMarket, symbol: row.symbol });
  const element = document.createElement('div');
  element.className = 'watch-row product-row';
  const button = document.createElement('button');
  button.type = 'button'; button.className = 'watch-main';
  button.setAttribute('aria-label', `看 ${row.symbol} 的行情`);
  const name = document.createElement('strong');
  name.textContent = row.name ?? instrumentName(browseSource, row.symbol);
  // A CNBC row that is not trading right now carries the same 休市 / 盘前 / 盘后 capsule as the watchlist, right after the
  // code and before the 中文名: the list is repainted by the 15-second quote poll, so the tag follows the session
  // without its own request.
  const marketQuote = isCnbcSource(browseSource) && item ? quotes.get(watchKey(item)) : null;
  if (marketQuote?.marketLabel) {
    const mkt = document.createElement('span');
    mkt.className = `watch-mkt ${marketQuote.marketState === 'closed' ? 'closed' : 'ext'}`;
    mkt.textContent = marketQuote.marketLabel;
    mkt.title = `${marketQuote.marketLabel}（上次报价：${marketQuote.lastDate || '—'}）`;
    name.append(mkt);
  }
  // 中文名 below/next to the code, in small grey type: `NVDA 英伟达`. Inline inside the code line so the row keeps
  // its one-line height; the tooltip of the button says it too.
  const cn = tradfiCnName(browseSource, row.symbol);
  if (cn) {
    const cnTag = document.createElement('span');
    cnTag.className = 'watch-cn';
    cnTag.textContent = cn;
    name.append(cnTag);
    button.title = `${row.symbol}｜${cn}`;
  }
  const quote = document.createElement('span');
  quote.className = 'watch-quote';
  const price = document.createElement('span'); price.className = 'watch-last';
  const change = document.createElement('span'); change.className = 'watch-change';
  const yields = isYieldSource(browseSource);
  price.textContent = Number.isFinite(row.last) ? (yields ? fmtYield(row.last) : fmtPrice(row.last)) : '—';
  change.textContent = Number.isFinite(row.change) ? (yields ? signedPoints(row.change) : signedPercent(row.change)) : '';
  change.className = `watch-change${row.change > 0 ? ' up' : row.change < 0 ? ' down' : ''}`;
  quote.append(price, change);
  button.append(name, quote);
  button.onclick = () => openSelection(browseSource, isYieldSource(browseSource) ? null : listMarket, row.symbol);
  const star = document.createElement('button');
  const starred = !!item && inWatchlist(item);
  star.type = 'button';
  star.className = `product-star${starred ? ' on' : ''}`;
  star.textContent = starred ? '★' : '☆';
  star.setAttribute('aria-pressed', String(starred));
  star.setAttribute('aria-label', starred ? `把 ${row.symbol} 从自选里删掉` : `把 ${row.symbol} 加入自选`);
  star.onclick = event => { event.stopPropagation(); if (item) toggleStar(item); };
  element.append(button, star);
  return element;
}

/** The rows the product list needs to be able to draw: which (browsing) venue, which market. */
const productRequest = () => ({
  source: browseSource,
  market: isYieldSource(browseSource) ? null : listMarket,
  key: `${browseSource}|${isYieldSource(browseSource) ? '' : listMarket}`,
});

async function loadProducts() {
  if (asideTab !== 'products' || document.hidden) return;
  const request = productRequest();
  if (isCnbcSource(request.source)) {
    // The yield / US rows are already in the watchlist quotes: one CNBC quote request refreshes all of them.
    paintProducts();
    try {
      await (isUsEquitySource(request.source) ? refreshUsEquityQuotes() : refreshYieldQuotes());
      productError = '';
    } catch (error) { productError = error.message; }
    paintProducts();
    return;
  }
  // Another venue or market than the rows on screen: they are not this list any more, so nothing is shown until the
  // answer lands (a stale Binance list under an OKX heading would be worse than an empty one for a second).
  if (request.key !== productVenue) { productRows = []; productVenue = request.key; productError = ''; }
  try {
    const rows = await fetchProducts(request.source, request.market);
    if (request.key !== productRequest().key) return; // the tab moved to another venue meanwhile
    productRows = rows;
    productError = '';
  } catch (error) {
    productError = error.message;
  }
  paintProducts();
}

/** One venue's product list: the direct REST read for Binance / OKX, Jesse's proxy for Deepcoin. */
async function fetchProducts(sourceId, marketId) {
  if (sourceId === DEEPCOIN_SOURCE) {
    return proxyTickerRows(await post(PROXY_TICKERS, { source: DEEPCOIN_SOURCE, market: marketId }));
  }
  const response = await fetchPublic(tickersUrlFor(sourceId, marketId));
  if (!response.ok) throw new Error(`${sourceLabel(sourceId)} 产品列表请求失败（HTTP ${response.status}），稍后再试。`);
  return tickerRows(sourceId, marketId, await response.json());
}

// ---- Prices and streams ----------------------------------------------------
// 手机端 (T-mobile-layout): the phone bar is one 44 px row, so the current instrument and its newest price sit in the
// #m-mobile-sym pill (BTC 58,453 ▾) instead of in the toolbar's #m-last line. No price yet → the name alone.
function paintMobileSymbol(price) {
  const pill = $('m-mobile-sym');
  if (!pill) return;
  const name = rowLabel({ source, symbol });
  const text = Number.isFinite(price)
    ? `${name} ${source === YIELD_SOURCE ? fmtYield(price) : fmtPrice(price)} ▾`
    : `${name} ▾`;
  pill.textContent = text;
}

function paintLastPrice() {
  const quote = quotes.get(watchKey({ source, market, symbol }));
  const drawn = panels.filter(panel => !panel.empty).at(-1)?.candles.at(-1)?.close;
  const price = Number.isFinite(livePrice) ? livePrice : quote?.price ?? drawn;
  paintMobileSymbol(price);
  if (source === YIELD_SOURCE) {
    // A closed yield (a holiday) says 休市 next to its points: the number is CNBC's last print, not a live one.
    $('m-last').textContent = Number.isFinite(price)
      ? `${symbol} 最新 ${fmtYield(price)}${Number.isFinite(quote?.change) ? ` · 今天 ${signedPoints(quote.change)}` : ''}`
        + (quote?.marketLabel ? ` · ${quote.marketLabel}` : '')
      : symbol;
    schedulePaintPositions();
    return;
  }
  if (isUsEquitySource(source)) {
    // 美股 / 指数: a price and a percent change (636.61 · +0.42%), plus 盘前 / 盘后 when CNBC's extended-hours quote is
    // the one being shown (that is the whole point of reading QQQ here: the session outside 09:30-16:00 ET), and 休市
    // when the instrument is not trading at all (a holiday / the weekend: the price is the last one CNBC has).
    const session = quote?.marketLabel || extMarketLabel(quote?.extType);
    $('m-last').textContent = Number.isFinite(price)
      ? `${symbol} 最新 ${fmtPrice(price)}${Number.isFinite(quote?.change) ? ` · ${signedPercent(quote.change)}` : ''}`
        + (session ? ` · ${session}` : '')
      : symbol;
    schedulePaintPositions();
    return;
  }
  $('m-last').textContent = Number.isFinite(price)
    ? `${symbol} 最新 ${fmtPrice(price)}${Number.isFinite(quote?.change) ? ` · 24h ${signedPercent(quote.change)}` : ''}`
    : symbol;
  schedulePaintPositions();
}

// The last traded price as a light red dashed line with an axis label on every chart (the finder's own line).
function paintLivePrice() {
  const title = ''; // no 「实时」 tag: it covered the candles left of the axis
  const countdownPrice = isCnbcSource(source) ? null : livePrice;
  for (const panel of panels) {
    if (panel.empty || !panel.series) continue;
    panel.countdownPrimitive?.setPrice(countdownPrice);
    if (livePrice === null) {
      if (panel.livePriceLine) { try { panel.series.removePriceLine(panel.livePriceLine); } catch { /* chart rebuilt */ } }
      panel.livePriceLine = null;
      continue;
    }
    const options = { price: livePrice, color: livePriceColor(resolvedTheme()), lineWidth: 1, lineStyle: 2, axisLabelVisible: true, title };
    if (panel.livePriceLine) panel.livePriceLine.applyOptions(options);
    else panel.livePriceLine = panel.series.createPriceLine(options);
  }
}

// A CNBC source has no websocket: the line is the newest value the poll brought back — the last bar of a chart on
// screen, or the quote when there is none.
function paintCnbcPrice() {
  const newest = panels.filter(panel => !panel.empty)
    .map(panel => panel.forming ?? panel.candles.at(-1))
    .filter(Boolean)
    .sort((a, b) => a.time - b.time).at(-1);
  const quote = quotes.get(watchKey({ source, market, symbol }));
  livePrice = newest ? newest.close : (Number.isFinite(quote?.price) ? quote.price : null);
  paintLivePrice();
  paintLastPrice();
  // The header's note carries the numbers just read, so it is repainted here.
  paintLiveNote();
}

const quotesReconnecting = () => [...quoteSockets.values()].some(socket => socket.state === 'reconnecting');

function paintLiveNote() {
  const note = $('m-live-note');
  if (source === YIELD_SOURCE) {
    // No websocket at all: CNBC's one-minute series is read on a timer.
    note.hidden = false;
    note.textContent = pollError ? '美债 · CNBC 轮询失败，稍后重试' : '美债 · CNBC 每 15 秒更新';
    return;
  }
  if (isUsEquitySource(source)) {
    // Same timer, same endpoints: the US equity / index series is one CNBC chart range per panel.
    note.hidden = false;
    note.textContent = pollError ? '美股 · CNBC 轮询失败，稍后重试' : '美股 · CNBC 每 15 秒更新';
    return;
  }
  const parts = [];
  if (priceState === 'reconnecting') parts.push('实时价格重连中');
  if (klineState === 'reconnecting') parts.push('形成中的 K 线重连中');
  if (quotesReconnecting()) parts.push('自选报价重连中');
  note.hidden = false;
  if (parts.length) { note.textContent = parts.join(' · '); return; }
  if (source === DEEPCOIN_SOURCE) {
    // The venue sends no CORS header: the candles come from Jesse every 3 seconds, and only the swap market's price
    // also has a public push (its spot endpoint has no ticker cluster).
    const how = market === 'spot' ? '每 3 秒经 Jesse 轮询' : '价格走 Deepcoin 推送、K 线每 3 秒经 Jesse 轮询';
    note.textContent = livePrice === null ? '等待第一次轮询' : `实时 · ${how}`;
    return;
  }
  note.textContent = livePrice === null ? '等待第一次推送' : '实时';
}

/** The kline socket of the current source: a descriptor with a key (so a redundant resubscribe is skipped) and an
 *  `open` that returns its stop(). Binance and OKX only; Deepcoin and the yields have no candle stream. */
function klineStreamFor() {
  if (source === BINANCE_SOURCE) {
    const url = klineStreamUrl(exchangeOf(source, market), symbol, renderedTimeframes(),
      { beijingDaily: dayBoundary === DAY_BOUNDARY_UTC8, dayBoundary });
    return url ? { key: url, open: callbacks => openKlines(url, callbacks) } : null;
  }
  if (source === OKX_SOURCE) {
    const tfs = renderedTimeframes();
    const channels = okxCandleChannels(tfs, dayBoundary);
    if (!channels.length) return null;
    return { key: `${symbol}|${market}|${channels.join(',')}`,
      open: callbacks => openOkxKlines(symbol, tfs, { ...callbacks, dayBoundary }) };
  }
  return null;
}

/** The last-price socket: Binance's aggTrade, OKX's tickers channel, Deepcoin's swap ticker topic. */
function priceStreamFor() {
  if (source === BINANCE_SOURCE) {
    const url = streamUrl(exchangeOf(source, market), symbol);
    return url ? { key: url, open: callbacks => openTicker(url, callbacks) } : null;
  }
  if (source === OKX_SOURCE) return { key: `okx|${symbol}`, open: callbacks => openOkxTicker(symbol, callbacks) };
  if (source === DEEPCOIN_SOURCE && market !== 'spot') {
    // The spot endpoint has no ticker cluster, so a spot chart's price comes from the 3-second candle poll instead.
    return { key: `deepcoin|${symbol}`, open: callbacks => openDeepcoinTicker(market, symbol, callbacks) };
  }
  return null;
}

// One socket per job: the forming bar + the bar that just closed, the last traded price, and the watchlist's quotes.
function syncStreams() {
  const kline = klineStreamFor();
  if ((kline?.key ?? '') !== klineKey) {
    stopKlineStream?.(); stopKlineStream = null;
    klineKey = kline?.key ?? ''; klineState = '';
    if (kline) stopKlineStream = kline.open({ onKline, onState: onKlineState });
  }
  const price = priceStreamFor();
  if ((price?.key ?? '') !== priceKey) {
    stopPriceStream?.(); stopPriceStream = null;
    priceKey = price?.key ?? ''; priceState = ''; livePrice = null;
    paintLivePrice(); paintLastPrice();
    if (price) {
      stopPriceStream = price.open({
        onPrice: next => { const first = livePrice === null; livePrice = next; followLivePrice(next); paintLivePrice(); paintLastPrice(); if (first) paintLiveNote(); },
        onState: state => { priceState = state; paintLiveNote(); },
      });
    }
  }
  syncQuoteStreams();
  syncCryptoPoll();
  syncTickerPolling();
  paintLiveNote();
}

/**
 * The watchlist's quotes. Binance pushes them on one `@miniTicker` combined stream per venue, OKX on one socket that
 * carries every watched instrument. Deepcoin has no CORS and its spot socket has no ticker cluster, so those rows
 * come from the 10-second REST read of the venue's ticker list (see pollTickers). The yield rows come from the poll.
 */
function syncQuoteStreams() {
  const specs = quoteSocketSpecs();
  for (const [name, socket] of [...quoteSockets]) {
    if (specs.get(name)?.key === socket.key) continue;
    socket.stop?.();
    quoteSockets.delete(name);
  }
  for (const [name, spec] of specs) {
    if (quoteSockets.has(name)) continue;
    const socket = { key: spec.key, state: '', stop: null };
    socket.stop = spec.open({
      onQuote: quote => {
        quotes.set(watchKey({ source: quote.source, market: quote.market, symbol: quote.symbol }),
          { symbol: quote.symbol, price: quote.price, change: quote.change, updatedAt: Date.now() });
        paintQuotes();
      },
      onState: state => {
        socket.state = state;
        paintLiveNote();
        if (name === 'deepcoin' && positionRows.length) schedulePaintPositions();
      },
    });
    quoteSockets.set(name, socket);
  }
  paintLiveNote();
}

function quoteSocketSpecs() {
  const specs = new Map();
  const binance = new Map(), okx = new Map(), deepcoin = new Set();
  const add = item => {
    if (item.source === BINANCE_SOURCE) {
      const exchange = exchangeOf(item.source, item.market);
      if (!exchange) return;
      if (!binance.has(exchange)) binance.set(exchange, { market: item.market ?? 'swap', symbols: [] });
      binance.get(exchange).symbols.push(item.symbol);
    } else if (item.source === OKX_SOURCE) {
      okx.set(item.symbol, item.market ?? 'swap');
    } else if (item.source === DEEPCOIN_SOURCE && (item.market ?? 'swap') === 'swap') {
      // Swap rows ride Deepcoin's public ticker socket; spot rows have none and stay on the 10-second REST read.
      deepcoin.add(item.symbol);
    }
  };
  for (const item of watchlist) add(item);
  add({ source, market, symbol });

  for (const [exchange, { market: venueMarket, symbols }] of binance) {
    const url = miniTickerStreamUrl(symbols, exchange);
    if (!url) continue;
    specs.set(`binance|${exchange}`, { key: url, open: ({ onQuote, onState }) => openMessages(url, { onState,
      onMessage: message => {
        const quote = parseMiniTicker(message);
        if (quote) onQuote({ ...quote, source: BINANCE_SOURCE, market: venueMarket });
      } }) });
  }
  if (okx.size) {
    const instIds = [...okx.keys()];
    specs.set('okx', { key: `${instIds.join(',')}`, open: ({ onQuote, onState }) => openOkxTickers(instIds, { onState,
      onQuote: quote => onQuote({ source: OKX_SOURCE, market: okx.get(quote.symbol) ?? 'swap', symbol: quote.symbol,
        price: quote.price, change: quote.change }) }) });
  }
  const deepcoinSymbols = mergeDeepcoinSubscriptionSymbols(deepcoin, positionRows);
  if (deepcoinSymbols.length) {
    specs.set('deepcoin', { key: deepcoinSymbols.join(','), open: ({ onQuote, onState }) => openDeepcoinTickers(deepcoinSymbols, { onState,
      onQuote: quote => onQuote({ source: DEEPCOIN_SOURCE, market: 'swap', symbol: quote.symbol, price: quote.price,
        change: quote.change }) }) });
  }
  return specs;
}

function onBinanceFutures8hKline(panel, candle) {
  if (candle.closed) {
    const last8h = panel.raw8h?.at(-1)?.time ?? -Infinity;
    if (candle.time > last8h + 8 * 3600) { refreshPanel(panel, loadVersion); return; }
    panel.raw8h = mergeCandles(panel.raw8h ?? [], [candleOf(candle)]);
    if (panel.forming8h?.time === candle.time) panel.forming8h = null;
  } else {
    if (panel.forming8h && candle.time > panel.forming8h.time) {
      panel.raw8h = mergeCandles(panel.raw8h ?? [], [candleOf(panel.forming8h)]);
    }
    panel.forming8h = candle;
  }
  const daily = synthesizeBeijingDailyFrom8h(panel.raw8h ?? [], panel.forming8h);
  const { closed, forming } = isSynthesizedDailyTf(panel.tf)
    ? (() => {
        panel.rawDaily = daily.closed;
        panel.formingDaily = daily.forming;
        return synthesizeTimeframeFromDaily(panel.rawDaily, panel.formingDaily, panel.tf, source, dayBoundary);
      })()
    : daily;
  const lastClosed = panel.candles.at(-1)?.time ?? -Infinity;
  for (const bar of closed) {
    if (bar.time > lastClosed) appendClosed(panel, bar);
  }
  if (forming) paintForming(panel, forming);
}

function onDailyKlineForSynthesized(panel, candle) {
  if (candle.closed) {
    const lastDaily = panel.rawDaily?.at(-1)?.time ?? -Infinity;
    if (candle.time > lastDaily + 86400) { refreshPanel(panel, loadVersion); return; }
    panel.rawDaily = mergeCandles(panel.rawDaily ?? [], [candleOf(candle)]);
    if (panel.formingDaily?.time === candle.time) panel.formingDaily = null;
  } else {
    if (panel.formingDaily && candle.time > panel.formingDaily.time) {
      panel.rawDaily = mergeCandles(panel.rawDaily ?? [], [candleOf(panel.formingDaily)]);
    }
    panel.formingDaily = candleOf(candle);
  }
  const { closed, forming } = synthesizeTimeframeFromDaily(panel.rawDaily ?? [], panel.formingDaily, panel.tf, source, dayBoundary);
  const lastClosed = panel.candles.at(-1)?.time ?? -Infinity;
  for (const bar of closed) {
    if (bar.time > lastClosed) appendClosed(panel, bar);
  }
  if (forming) paintForming(panel, forming);
}

function onKline(candle) {
  if (source === BINANCE_SOURCE && market !== 'spot' && dayBoundary === DAY_BOUNDARY_UTC8 && candle.tf === '8h') {
    for (const panel of panels) {
      if (!panel.empty && (panel.tf === '1D' || isSynthesizedDailyTf(panel.tf))) onBinanceFutures8hKline(panel, candle);
    }
    return;
  }
  if (candle.tf === '1D') {
    for (const panel of panels) {
      if (!panel.empty && isSynthesizedDailyTf(panel.tf)) onDailyKlineForSynthesized(panel, candle);
    }
  }
  const panel = panels.find(item => !item.empty && item.tf === candle.tf);
  if (!panel) return;
  if (!candle.closed) { paintForming(panel, candle); return; }
  const lastClosed = panel.candles.at(-1)?.time ?? -Infinity;
  // A gap (a bar or more never arrived) is not worth patching by hand: refetch the page and merge it.
  if (candle.time > lastClosed + panel.interval * 60) { paintForming(panel, candle); refreshPanel(panel, loadVersion); return; }
  appendClosed(panel, candle);
}

function onKlineState(state) {
  const dropped = klineState === 'reconnecting';
  klineState = state;
  paintLiveNote();
  // A dropped socket means bars may have been missed, and a single missing bar breaks the overlay lines (that is how
  // the missing Bollinger band looked). Catch up once it is back.
  if (state === 'connected' && dropped) refreshAll();
}

// ---- Polling ---------------------------------------------------------------
// Deepcoin: every 3 seconds ask the proxy for the newest two bars of every panel and hand them to the same routines a
// socket would call, so the forming bar keeps moving and a bar that closed lands in the history. `forming` and
// `closed` are both display-only here (the panel's own candles are updated by appendClosed / paintForming).
function syncCryptoPoll() {
  const wanted = source === DEEPCOIN_SOURCE;
  if (wanted && !cryptoPollTimer) cryptoPollTimer = setInterval(pollDeepcoin, CRYPTO_POLL_MS);
  if (!wanted && cryptoPollTimer) { clearInterval(cryptoPollTimer); cryptoPollTimer = null; }
}

async function pollDeepcoin() {
  if (document.hidden || cryptoPollBusy || source !== DEEPCOIN_SOURCE) return;
  cryptoPollBusy = true;
  const version = loadVersion;
  try {
    for (const panel of panels.filter(item => !item.empty)) {
      if (version !== loadVersion) break;
      const answer = await fetchCandles(source, market, symbol, panel.tf, { limit: 2 });
      let closed = answer.closed, forming = answer.forming;
      if (isSynthesizedDailyTf(panel.tf)) {
        const lastDaily = panel.rawDaily?.at(-1)?.time ?? -Infinity;
        const newestDaily = answer.rawDaily?.at(-1);
        if (newestDaily && newestDaily.time > lastDaily + 86400) {
          refreshPanel(panel, version);
          continue;
        }
        if (answer.rawDaily?.length) panel.rawDaily = mergeCandles(panel.rawDaily ?? [], answer.rawDaily);
        panel.formingDaily = answer.formingDaily ?? null;
        ({ closed, forming } = synthesizeTimeframeFromDaily(panel.rawDaily ?? [], panel.formingDaily, panel.tf, source, dayBoundary));
      }
      const newest = closed.at(-1);
      const lastClosed = panel.candles.at(-1)?.time ?? -Infinity;
      const action = closedCorrection(panel.candles.at(-1), newest);
      if (action === 'append') {
        // One or two bars arrived. More than one bar of gap means a whole bar was missed (the tab was busy or the
        // poll failed): the page of bars is refetched and merged instead of a hole being left in the overlay lines.
        if (!isSynthesizedDailyTf(panel.tf) && newest.time > lastClosed + panel.interval * 60) refreshPanel(panel, version);
        else appendClosed(panel, candleOf(newest));
      } else if (action === 'replace') {
        replaceClosed(panel, candleOf(newest));
      }
      if (forming) paintForming(panel, forming);
      // No ticker socket for this market (spot): the newest close is the price line.
      if (!priceKey && (forming || newest)) {
        livePrice = (forming ?? newest).close;
        paintLivePrice(); paintLastPrice();
      }
    }
  } catch { /* the next tick tries again; the header keeps the last state */ }
  finally { cryptoPollBusy = false; }
}

// The product list and the Deepcoin watchlist quotes share one 10-second ticker read: every 10 seconds while the
// list is open (the venue's REST list, not a socket per product), and for the Deepcoin rows of the watchlist. The two
// CNBC lists have no ticker endpoint — their rows are read by the 15-second quote poll below.
function syncTickerPolling() {
  const wanted = (asideTab === 'products' && browseSource !== YIELD_SOURCE && hasMarkets(browseSource))
    || deepcoinRestRows().length > 0;
  if (wanted && !tickerTimer) tickerTimer = setInterval(pollTickers, TICKER_POLL_MS);
  if (!wanted && tickerTimer) { clearInterval(tickerTimer); tickerTimer = null; }
}

const deepcoinRows = () => watchlist.filter(item => item.source === DEEPCOIN_SOURCE);
// The Deepcoin rows the socket cannot price (spot: the venue has no spot ticker cluster), read by REST every 10 s.
const deepcoinRestRows = () => deepcoinRows().filter(item => (item.market ?? 'swap') === 'spot');

async function pollTickers() {
  if (document.hidden || tickerBusy) return;
  tickerBusy = true;
  try {
    if (asideTab === 'products' && browseSource !== YIELD_SOURCE && hasMarkets(browseSource)) await loadProducts();
    await refreshDeepcoinQuotes();
  } catch { /* the next tick tries again; the list keeps what it has */ }
  finally { tickerBusy = false; paintProducts(); }
}

/** Deepcoin quotes of the rows that have no socket: one ticker read per market present in the watchlist. */
async function refreshDeepcoinQuotes() {
  const markets = new Set(deepcoinRestRows().map(item => item.market ?? 'swap'));
  if (asideTab === 'products' && browseSource === DEEPCOIN_SOURCE && listMarket) markets.add(listMarket);
  for (const venueMarket of markets) {
    let rows;
    try { rows = await fetchProducts(DEEPCOIN_SOURCE, venueMarket); } catch { continue; }
    const bySymbol = new Map(rows.map(row => [row.symbol, row]));
    for (const item of deepcoinRestRows()) {
      if ((item.market ?? 'swap') !== venueMarket) continue;
      const row = bySymbol.get(item.symbol);
      if (!row) continue;
      quotes.set(watchKey(item), { symbol: item.symbol, price: row.last, change: row.change });
    }
    if (venueMarket === listMarket && browseSource === DEEPCOIN_SOURCE && asideTab === 'products') {
      productRows = rows;
      productVenue = `${browseSource}|${listMarket}`;
    }
  }
  paintQuotes();
}

// Every 15 seconds read CNBC for the two sources that have no push (美债 / 美股 / 指数): the current session's
// one-minute bars for the panels on screen, and one quote request per source for the rows in the watchlist (and the
// product list, while it is open). A hidden page does not poll and coming back polls once.
const yieldRows = () => watchlist.filter(item => item.source === YIELD_SOURCE);
const usEquityRows = () => watchlist.filter(item => item.source === US_EQUITY_SOURCE);
const cnbcRows = () => watchlist.filter(item => isCnbcSource(item.source));
const yieldSymbolsToQuote = () => {
  const symbols = new Set(yieldRows().map(item => item.symbol));
  if (asideTab === 'products' && browseSource === YIELD_SOURCE) for (const code of YIELD_INSTRUMENTS) symbols.add(code.symbol);
  if (source === YIELD_SOURCE) symbols.add(symbol);
  return [...symbols];
};
const usEquitySymbolsToQuote = () => {
  const symbols = new Set(usEquityRows().map(item => item.symbol));
  if (asideTab === 'products' && browseSource === US_EQUITY_SOURCE) for (const entry of US_EQUITY_INSTRUMENTS) symbols.add(entry.symbol);
  if (source === US_EQUITY_SOURCE) symbols.add(symbol);
  return [...symbols];
};

function syncPolling() {
  const wanted = isCnbcSource(source) || cnbcRows().length > 0
    || (asideTab === 'products' && isCnbcSource(browseSource));
  if (wanted && !pollTimer) pollTimer = setInterval(pollCnbc, POLL_MS);
  if (!wanted && pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  if (wanted) pollCnbc();
}

async function pollCnbc() {
  if (document.hidden || pollBusy) return;
  pollBusy = true;
  const version = loadVersion;
  try {
    // Both sources are polled whatever the chart shows: the watchlist of one can be on screen while the other one's
    // chart is, and a quote request without symbols returns null without a request.
    await Promise.all([pollCnbcPanels(version), refreshYieldQuotes(), refreshUsEquityQuotes()]);
    pollError = false;
  } catch { pollError = true; }
  finally {
    pollBusy = false;
    if (isCnbcSource(source) && version === loadVersion) paintCnbcPrice();
    paintLiveNote();
  }
}

/**
 * One `1D` read (the session's one-minute bars) merged into every panel on screen: an intraday panel re-buckets the
 * newest bars from it (the last one stays forming), and the daily panel takes the newest minute as today's close.
 */
async function pollCnbcPanels(version) {
  if (!isCnbcSource(source) || !panels.length) return;
  const minutes = await fetchCnbcSeries(source, symbol, YIELD_POLL_RANGE);
  if (version !== loadVersion) return;
  for (const panel of panels) {
    if (panel.empty || !panel.request || !panel.raw) continue;
    panel.raw = panel.request.base >= 1440
      ? mergeYieldDailyClose(panel.raw, minutes.at(-1))
      : mergeYieldBars(panel.raw, panel.request.base, minutes);
    applyCnbcBars(panel);
  }
}

/**
 * The value and today's change of every yield on screen, in one CNBC quote request. The rows the list is showing are
 * repainted with it, and the failure goes to the poll, which reports it in the header instead of leaving a row that
 * silently never updates.
 */
async function refreshYieldQuotes() {
  const url = cnbcQuoteUrl(yieldSymbolsToQuote().map(code => cnbcSymbolOf(code, YIELD_SOURCE)).filter(Boolean));
  if (!url) return;
  const response = await fetchPublic(url);
  if (!response.ok) throw new Error(`CNBC 美债报价请求失败（HTTP ${response.status}），稍后再试。`);
  for (const quote of parseCnbcQuote(await response.json())) {
    quotes.set(watchKey({ source: YIELD_SOURCE, market: null, symbol: quote.symbol }),
      { symbol: quote.symbol, price: quote.price, change: quote.change,
        marketState: quote.marketState, marketLabel: quote.marketLabel, lastDate: quote.lastDate });
  }
  paintQuotes();
  if (asideTab === 'products' && browseSource === YIELD_SOURCE) paintProducts();
}

/**
 * The same read for 美股 / 指数, with its own parser: a price (CNBC's extended-hours print while one is live) and a
 * percentage change, never a yield's points. `extType` tells the header whether the price is a 盘前 / 盘后 one.
 */
async function refreshUsEquityQuotes() {
  const symbols = usEquitySymbolsToQuote();
  const url = cnbcQuoteUrl(symbols.map(code => cnbcSymbolOf(code, US_EQUITY_SOURCE)).filter(Boolean));
  if (!url) return;
  const response = await fetchPublic(url);
  if (!response.ok) throw new Error(`CNBC 美股报价请求失败（HTTP ${response.status}），稍后再试。`);
  for (const quote of parseCnbcEquityQuotes(await response.json())) {
    quotes.set(watchKey({ source: US_EQUITY_SOURCE, market: null, symbol: quote.symbol }),
      { symbol: quote.symbol, price: quote.price, change: quote.change, extType: quote.extType,
        marketState: quote.marketState, marketLabel: quote.marketLabel, lastDate: quote.lastDate });
  }
  paintQuotes();
  if (asideTab === 'products' && browseSource === US_EQUITY_SOURCE) paintProducts();
}

async function fetchBreakoutItem(item) {
  if (isCnbcSource(item.source)) return fetchCnbcSeries(item.source, item.symbol, '6M');
  const answer = await fetchCandles(item.source, item.market ?? 'swap', item.symbol, '1D', {
    limit: BREAKOUT_DAYS + 10, dayBoundary });
  if (answer.forming) return [...answer.closed, answer.forming];
  if (!answer.closed.length) return [];
  return [...answer.closed, { time: answer.closed.at(-1).time + 86400, close: answer.closed.at(-1).close }];
}

async function refreshBreakoutBars({ onlyCrypto = false, onlyMissing = false } = {}) {
  const targets = watchlist.filter(item => {
    if (!isBreakoutWatched(item)) return false;
    if (onlyCrypto && isCnbcSource(item.source)) return false;
    if (onlyMissing && breakoutCache.has(watchKey(item))) return false;
    return true;
  });
  if (!targets.length) return;
  const version = onlyCrypto ? ++breakoutVersion : breakoutVersion;
  if (!onlyCrypto && !onlyMissing) breakoutLastAt = Date.now();
  await Promise.allSettled(targets.map(async item => {
    const key = watchKey(item);
    try {
      const bars = await fetchBreakoutItem(item);
      if (!isCnbcSource(item.source) && version !== breakoutVersion) return;
      breakoutCache.set(key, { bars, failures: 0 });
    } catch {
      if (!isCnbcSource(item.source) && version !== breakoutVersion) return;
      const prev = breakoutCache.get(key);
      const failures = (prev?.failures ?? 0) + 1;
      breakoutCache.set(key, { bars: failures >= 3 ? null : (prev?.bars ?? null), failures });
    }
  }));
  paintQuotes();
}

function syncBreakoutPolling() {
  const targets = watchlist.filter(isBreakoutWatched);
  if (targets.length && !breakoutTimer) {
    breakoutTimer = setInterval(() => { if (!document.hidden) refreshBreakoutBars(); }, BREAKOUT_REFRESH_MS);
  }
  if (!targets.length && breakoutTimer) { clearInterval(breakoutTimer); breakoutTimer = null; }
  if (targets.length) refreshBreakoutBars({ onlyMissing: true });
}

// ---- Candle notes ----------------------------------------------------------
// The finder's candle notes on the market page too (2026-11-16): double-click any candle of any chart, write one line,
// and it is stored as a `kind=bar` row of the same project file as the signal marks (POST /review/label). The key
// names the exchange and the symbol the finder's way (`Binance Perpetual Futures` + `BTC-USDT`), so one candle is one
// note on both pages; bar-notes.mjs owns the key, the box, the 「注」 markers and the snapshot a note carries.

const noteId = () => noteIdentity(source, market, symbol);
const panelNotes = () => barsFor(allBars, noteId());
const noteKeyAt = (panel, time) => barNoteKey(noteId(), panel.tf, time);
// The forming bar is a candle too: it can be noted, its snapshot taken mid-bar.
const hasBar = (panel, time) => !!panel && (panel.closes.has(time) || panel.forming?.time === time);

// The purple 「注」 squares of one chart (only its own timeframe, only candles that are drawn), the jumped-to one amber,
// and the owner's own Deepcoin fills of the same candles (T-59) in the same call: a stable sort by time keeps a note
// and a fill of one candle side by side instead of one replacing the other.
function paintMarkers(panel) {
  if (!panel?.series) return;
  const chosen = chosenNote && chosenNote.tf === panel.tf ? chosenNote.time : null;
  panel.series.setMarkers(mergeMarkers(
    noteMarkers(panelNotes(), panel.tf, time => hasBar(panel, time), chosen),
    // The arrows are the coarse view of the fills: only a chart in the 箭头 mode has them (T-62) — 点位 draws the same
    // orders on the price itself, 无 keeps the candles clean — and 我的成交 switched off takes them all away.
    fillArrowMarkers(panel.fillBuckets ?? [], time => hasBar(panel, time), { labels: fillLabelsOn(panel) },
      { on: fillsOn, mode: fillPriceMode(fillPrices, panel.tf) })));
}

// Whether this chart is zoomed in enough for the fill arrows to carry text (each candle FILL_LABEL_PX wide or more).
const plotWidth = panel => { try { return panel.chart.timeScale().width(); } catch { return NaN; } };
function fillLabelsOn(panel) {
  const range = visibleLogical(panel);
  const on = !!range && fillLabelsFit(plotWidth(panel), range.to - range.from);
  panel.fillLabels = on;
  return on;
}

// Without a Jesse login the note calls cannot run at all (unlike the Binance / OKX / CNBC charts), so a failure says
// what to do instead of the proxy's own wording.
const noteErrorText = error => (tokenOf() ? error.message
  : '备注存在 Jesse 的项目文件里：先在页面右上角输入 Jesse 密码登录。');

// Every candle note of the label file: the charts draw their own instrument's, the 备注 tab lists them all.
async function loadNotes() {
  try {
    const data = await post('/review/labels', withBook({}, book));
    allBars = data.bars ?? {};
    noteError = '';
  } catch (error) {
    noteError = noteErrorText(error);
    if (asideTab === 'notes') paintNoteList();
    return; /* the charts keep the notes they have; the next read tries again */
  }
  for (const panel of panels) paintMarkers(panel);
  if (asideTab === 'notes') paintNoteList();
}

// ---- 我的成交 (T-59) --------------------------------------------------------
// The owner's own Deepcoin trades, drawn on the candles of whatever crypto source is on screen: a BTC trade is the same
// trade on Binance, OKX or Deepcoin, 合约 is the perpetual (SWAP) and 现货 the spot pair (SPOT). Neither CNBC source
// (the treasury yields, 美股 / 指数) is a market he trades there, so nothing is requested for them. The fill requests
// and the API key stay on the Jesse side (POST /review/market/fills); the browser only ever sees the parsed fills of
// the loaded history.
const fillsCharts = () => !isCnbcSource(source);

/** The oldest candle loaded across the panels: the left edge of the window the fills are asked for. */
function fillsWindowStart() {
  let oldest = null;
  for (const panel of panels) {
    const first = panel.empty ? null : panel.candles[0]?.time;
    if (Number.isFinite(first) && (oldest === null || first < oldest)) oldest = first;
  }
  return oldest;
}

/** The groups of one candle (`[{label, count, price, size, fee, feeCcy}]`), [] when nothing traded in it. */
const fillGroupsAt = (panel, time) => (panel.fillBuckets ?? []).find(bucket => bucket.time === time)?.groups ?? [];

/** The order marks of one candle (`[{time, price, action, open, count, …}]`), [] when no order traded in it. */
const fillPriceMarksAt = (panel, time) => (panel.orderMarks ?? []).filter(mark => mark.time === time);

/** Re-bucket the fills into every panel's own timeframe, then redraw the marks, the arrows and the line under each chart. */
function paintFills() {
  for (const panel of panels) {
    const offsetSeconds = dayOffsetSeconds(panel.tf, source, dayBoundary);
    const barTime = t => barOpen(t, panel.tf, source, dayBoundary);
    panel.fillBuckets = fillsOn ? bucketFills(fillRows, panel.interval, { offsetSeconds, barTime }) : [];
    // One mark per order, at its own average price, for every timeframe: the page only draws the timeframes in the
    // 'point' mode (the marks are still cheap to group, and the line under the chart needs them).
    panel.orderMarks = fillsOn ? orderMarks(fillRows, panel.interval, { offsetSeconds, barTime }) : [];
    paintFillPrices(panel);
    paintMarkers(panel);
    paintMeta(panel);
  }
}

// What each mode means in the button's title, so a click is never a guess.
const FILL_PRICE_MODE_TITLE = { none: '这根 K 线上不画箭头也不画成交价位', arrow: '只画方向箭头', point: '只画成交价上的小记号' };

/**
 * The 价位 marks of one chart and the state of its 「价位」 button: the primitive gets the orders in the 'point' mode and
 * nothing otherwise; the button shows this timeframe's mode (「价位·无」/「价位·箭头」/「价位·点位」) and is disabled while 我的
 * 成交 is off. `aria-pressed` stays the binary reading of "this chart draws something for the fills": false in 无 only.
 */
function paintFillPrices(panel) {
  const mode = fillPriceMode(fillPrices, panel.tf);
  const button = panel.fillPricesButton;
  if (button) {
    const next = nextFillPriceMode(mode);
    button.textContent = `价位·${FILL_PRICE_MODE_LABELS[mode]}`;
    button.setAttribute('aria-label', `成交标记：现在${FILL_PRICE_MODE_LABELS[mode]}`);
    button.setAttribute('aria-pressed', mode === 'none' ? 'false' : 'true');
    button.disabled = !fillsOn;
    button.title = fillsOn
      ? `现在：${FILL_PRICE_MODE_TITLE[mode]}（${panel.tf} 周期单独记住）；点一下改成「${FILL_PRICE_MODE_LABELS[next]}」`
      : '先勾上「我的成交」';
  }
  panel.fillPrimitive?.setMarks(mode === 'point' ? (panel.orderMarks ?? []) : []);
}

/** 「价位」 on one chart card: moves this timeframe to its next mode, remembered per browser (and mirrored by T-58). */
function addFillPricesButton(panel) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'snapshot-btn fill-prices-btn';
  button.textContent = '价位';
  button.setAttribute('aria-label', '切换这张图的成交标记');
  button.onclick = () => {
    fillPrices = cycleFillPrices(fillPrices, panel.tf);
    write(FILL_PRICES_KEY, JSON.stringify(fillPrices));
    paintFills();
  };
  (panel.card.querySelector('.chart-head h3') ?? panel.card.querySelector('.chart-head') ?? panel.card).append(button);
  panel.fillPricesButton = button;
  paintFillPrices(panel);
}

function clearFills() {
  fillRows = []; fillsBegin = null; fillsProgress = '';
  paintFills();
  paintFillsStatus('');
}

/**
 * The fills' own line in the status box: the backfill progress, or why the venue refused. `''` takes that line away again
 * (and only it — a message another feature wrote in the meantime stays).
 */
function paintFillsStatus(text, error = false) {
  if (text) {
    fillsStatus = text;
    status(text, error);
    return;
  }
  if (fillsStatus && $('status').textContent === fillsStatus) status('');
  fillsStatus = '';
}

/** The 「我的成交」 line: the backfill text of the last poll, then the push's own state (T-63). Either may be missing, so
 * the line goes away when neither applies — and a message another feature wrote in the box is left alone. */
function paintFillsLine() {
  paintFillsStatus(fillsStatusLine(fillsProgress, fillsStream));
}

/** The wait's own sleep, which `stopFillsWait` can wake early (a page that hid while the loop was backing off). */
function fillsWaitSleep(ms) {
  return new Promise(resolve => {
    fillsWaitWake = () => { fillsWaitWake = null; resolve(); };
    fillsWaitTimer = setTimeout(() => { fillsWaitTimer = null; fillsWaitWake?.(); }, ms);
  });
}

/**
 * The push's long poll (T-63): one request open while 「我的成交」 is on, the page is visible and the chart is 合约 (the
 * venue's private stream is perpetuals only), which is what makes a fill appear in about a second. The 60-second poll
 * still runs: it carries the history, the backfill progress and a push that is down.
 */
function syncFillsWait() {
  const wanted = fillsOn && fillsCharts() && market !== 'spot' && !document.hidden;
  if (!wanted) { stopFillsWait(); return; }
  if (fillsWaitRunning) return;
  const token = fillsWaitToken;
  fillsWaitRunning = true;
  runFillsWait(token).finally(() => { if (token === fillsWaitToken) fillsWaitRunning = false; });
}

/** End the wait loop (instrument change, page hidden, checkbox off): the in-flight answer of that token is dropped. */
function stopFillsWait() {
  fillsWaitToken += 1;
  fillsWaitRunning = false;
  if (fillsWaitTimer) { clearTimeout(fillsWaitTimer); fillsWaitTimer = null; }
  fillsWaitWake?.();
  fillsWaitWake = null;
  if (fillsStream) { fillsStream = null; paintFillsLine(); }
}

/**
 * The loop behind `syncFillsWait`: a long poll returns at once when a fill was pushed and after ~25 seconds otherwise,
 * so the page keeps exactly one request open. A failed request (Jesse restarting, a dropped network) is retried after
 * 2 / 5 / 10 seconds and says 「成交实时：未连接」 while it waits; the 60-second poll keeps drawing in the meantime.
 */
async function runFillsWait(token) {
  let failures = 0;
  while (token === fillsWaitToken) {
    const body = fillsWaitBody(source, market, symbol, fillsSeq);
    if (!body) return;
    try {
      const answer = await post(FILLS_WAIT_ENDPOINT, body);
      if (token !== fillsWaitToken) return;
      failures = 0;
      fillsStream = answer?.stream ?? null;
      const merged = applyFillsWait(fillRows, answer, fillsBegin);
      fillsSeq = Math.max(fillsSeq, merged.seq);
      if (parseFills(answer).length) { fillRows = merged.rows; paintFills(); fillPositionRefresher.trigger(); }
      paintFillsLine();
      // A push that cannot serve this project (no key, a deleted `.env.deepcoin`) answers at once forever: stop, and let
      // the 60-second poll show the reason and start the loop again when it can.
      if (fillsStream?.state === 'off') { stopFillsWait(); return; }
    } catch {
      if (token !== fillsWaitToken) return;
      fillsStream = null;
      paintFillsLine();
      await fillsWaitSleep(fillsWaitBackoff(failures));
      failures += 1;
    }
  }
}

// The 60-second poll runs only while the checkbox is on and the charts are a crypto source; a hidden page does not poll
// and coming back reads once (onVisibility).
function syncFillsPolling() {
  const wanted = fillsOn && fillsCharts();
  if (wanted && !fillsTimer) fillsTimer = setInterval(() => { if (!document.hidden) loadFills(); }, FILLS_POLL_MS);
  if (!wanted && fillsTimer) { clearInterval(fillsTimer); fillsTimer = null; }
}

/**
 * One read of the fills inside the loaded window. An unconfigured project says so once in the status line and draws
 * nothing (that is not an error); a failed read says why in the same line and leaves the charts and the old marks alone.
 *
 * The backend keeps the fills in the project folder (T-60), so a poll only pulls what is new and this answer may still be
 * missing the older part of the window: `complete: false` says how far back the store got (`covered_from`), the markers
 * of what is there are drawn anyway, and the next poll continues the backfill. A venue that refused the request answers
 * with the stored fills plus an `error`, which is shown instead of the backfill line.
 *
 * The first read of an instrument asks for the whole window; every read after it sends the range the page already has
 * (`fillsHave`) and merges the increment in (T-61). The range is not reset when the window grows left — `begin` moves
 * and the backend then returns the older fills the backfill has added — only when the instrument changes, because those
 * fills belong to another instrument.
 */
async function loadFills() {
  if (!fillsOn || !fillsCharts()) { clearFills(); return; }
  const begin = fillsWindowStart();
  if (begin === null) return;
  const have = fillsHave(fillRows);
  const body = fillsRequest(source, market, symbol, begin, null, have);
  if (!body) { clearFills(); return; }
  const version = loadVersion;
  try {
    const answer = await post(FILLS_ENDPOINT, body);
    if (version !== loadVersion) return;
    if (!configuredOf(answer)) {
      clearFills();
      // Once per page: every poll would say the same thing.
      if (!fillsNoticeShown) { fillsNoticeShown = true; status(FILLS_NOT_CONFIGURED); }
      return;
    }
    // An incremental answer is only the part that changed: it is merged into what is drawn, not assigned over it.
    // (A backend from before T-61 answers a full list; merging that is the same answer.) A full answer (`have` is null,
    // after the instrument changed) still merges what is drawn — a pushed fill that arrived while this request was in
    // flight must not be thrown away, and `openSelection` has already emptied the rows of the old instrument.
    fillRows = mergeFillRows(fillRows, parseFills(answer), body.begin);
    fillsBegin = body.begin;
    paintFills();
    // '"我的成交：正在补历史，已到 <date>" while the store still walks into the past (the markers of what it has are drawn
    // anyway), and once it has caught up the line goes away again. A refused request says why instead. The push's own
    // state is the line's second segment (T-63); a configured answer also lets a stopped wait loop start again.
    if (answer.error) {
      paintFillsStatus([`我的成交：${answer.error}`, fillsStreamText(fillsStream)].filter(Boolean).join(' · '), true);
    } else {
      fillsProgress = fillsProgressText(answer);
      paintFillsLine();
      syncFillsWait();
    }
  } catch (error) {
    if (version === loadVersion) status(`Deepcoin 成交读取失败：${error.message}`, true);
  }
}

/** The 「我的成交」 checkbox: remembered per browser (and mirrored into storage/review-prefs.json like every jesse.* key). */
function paintFillsToggle() {
  const box = $('m-fills');
  box.checked = fillsOn;
  box.onchange = () => {
    fillsOn = box.checked;
    write(FILLS_KEY, fillsOn ? '1' : '0');
    if (!fillsOn) { clearFills(); syncFillsPolling(); syncFillsWait(); return; }
    fillsNoticeShown = false;
    paintFills();
    syncFillsPolling();
    syncFillsWait();
    loadFills();
  };
}

// ---- Label books -----------------------------------------------------------
// The notes live in `storage/labels/<book>.jsonl`; the picker at the top of the 备注 tab switches which notebook this
// page reads and writes (2026-11-16, the user: "我有不同的备注文件，怎么切换可以继续工作？"). The factor finder keeps its
// book in the same localStorage key, so the two pages always work in one notebook; a book the server no longer has
// falls back to the default with a line saying so.
function buildBookPicker() {
  bookPicker = createBookPicker({ change: name => switchBook(name), create: name => createBook(name) });
  $('note-book').append(bookPicker.row);
}

// The server's list (name, rows, last written) and the book this page may use. A failed list leaves `books` empty and
// does NOT touch `noteError`: the notes themselves are a separate request, and a page that cannot list books still has
// its notes (the picker then shows the open book alone).
async function loadBooks() {
  try {
    const data = await post('/review/label-books', {});
    books = data.books ?? [];
  } catch {
    books = []; // an old server without books: the default one keeps working (the picker shows it alone)
  }
  const wanted = book;
  const resolved = resolveBook(books, wanted);
  book = resolved.name;
  if (book !== wanted) writeBook(localStorage, book);
  bookPicker?.setBooks(books, book);
  bookPicker?.note(resolved.missing ? `备注本「${resolved.missing}」在服务器上不在了，已回到「${book}」` : '');
  paintClock();
  return book;
}

// Switch to another book: remember it, re-read that book's notes (charts and 备注 list) and say which one is open.
async function switchBook(name) {
  const next = bookName(name);
  if (next === book) return;
  book = next;
  writeBook(localStorage, book);
  bookPicker?.setBooks(books, book);
  await loadBooks();
  // The highlighted note belonged to the book that was open.
  chosenNote = null;
  await loadNotes();
  for (const panel of panels) paintMarkers(panel);
  status(`已切换到备注本「${book}」`);
}

// 新建: the picker has already checked the name (plain file name, not taken). An existing name is the server's 409.
async function createBook(name) {
  try { await post('/review/label-books/create', { name }); }
  catch (error) { bookPicker?.say(noteErrorText(error)); return; }
  bookPicker?.hideForm();
  book = name;
  writeBook(localStorage, book);
  status(`已新建并切换到备注本「${name}」`);
  await loadBooks();
  await loadNotes();
}

// The 备注 tab: `品种 · 来源 · 周期 · K 线时间 UTC` and the first 40 characters of the text, newest candle first; a row
// jumps to the chart that holds that candle. Long lists are cut off and narrowed with the search field instead.
const NOTE_ROWS_SHOWN = 200;

function paintNoteList() {
  const all = noteRowsFrom(allBars);
  const rows = filterNoteRows(all, noteSearch);
  const box = $('note-list');
  const count = rows.length === all.length ? `${all.length}` : `${rows.length} / ${all.length}`;
  $('note-count').textContent = `${count} 条备注`;
  box.replaceChildren(...rows.slice(0, NOTE_ROWS_SHOWN).map(row => {
    const button = document.createElement('button');
    button.type = 'button'; button.className = 'note-row'; button.title = row.note;
    const head = document.createElement('strong');
    head.textContent = `${row.symbol} · ${noteWhere(row)} · ${row.tf} · ${noteTimeText(row.time)} UTC`;
    const text = document.createElement('small');
    text.textContent = noteDigest(row.note);
    button.append(head, text);
    button.onclick = () => jumpToNote(row);
    return button;
  }));
  const message = rows.length ? (rows.length > NOTE_ROWS_SHOWN ? `只显示最新的 ${NOTE_ROWS_SHOWN} 条，用上面的搜索缩小范围。` : '')
    : (noteError ? `读不到备注：${noteError}`
      : (all.length ? '没有匹配的备注。' : '还没有备注：双击图上任意 K 线，写下你的想法。'));
  if (!message) return;
  const hint = document.createElement('p');
  hint.className = 'notes-empty';
  hint.textContent = message;
  box.append(hint);
}

// The candle a double-click landed on. The library reports the candle under the pointer; `logical` covers a click a
// few pixels outside it. A click on the price / time scale, past the last candle, or on a bar that is not there (the
// night / weekend gap of a yield chart) has no candle and starts nothing.
function barTimeAt(panel, param) {
  const pane = panel.chart.paneSize(), point = param?.point;
  if (!point || !pane || point.x < 0 || point.y < 0 || point.x > pane.width || point.y > pane.height) return null;
  if (typeof param.time === 'number' && hasBar(panel, param.time)) return param.time;
  const index = Math.round(param.logical);
  const candle = Number.isFinite(index) ? panel.candles[index] : null;
  return candle && hasBar(panel, candle.time) ? candle.time : null;
}

function openBarNote(panel, time) {
  // One box at a time: the box belongs to the candle it was opened on.
  for (const other of panels) if (other !== panel) closeBarNote(other);
  panel.noteTime = time;
  panel.noteBox.show(`${barLabel(time, panel.tf)} 这根 K 线的看法`, barNoteOf(panelNotes(), noteKeyAt(panel, time)));
}

function closeBarNote(panel) {
  if (!panel?.noteBox) return;
  panel.noteBox.hide(); panel.noteTime = null;
}

// Enter in the box: one `kind=bar` row carrying the candle's numbers (a bar still forming is flagged, so the reader
// knows the values were taken mid-bar). An empty box is the explicit "delete this note" row; Esc leaves without saving.
async function submitBarNote(panel) {
  const time = panel.noteTime;
  if (time === null) return;
  const text = panel.noteBox.value();
  const form = noteId();
  const key = barNoteKey(form, panel.tf, time);
  const forming = panel.forming?.time === time;
  const candles = forming ? [...panel.candles, panel.forming] : panel.candles;
  // A session market (the yields) counts its indicator windows over consecutive bars, the way a trading app does.
  const snapshot = snapshotOf(candles, time, panel.interval, isYieldSource(source) || panel.tf === '1M');
  try {
    await post('/review/label', barNoteBody({ form, tf: panel.tf, time, text, book,
      bar: snapshot ? { ...snapshot, ...(forming ? { forming: true } : {}) } : null }));
  } catch (error) { panel.noteBox.say(noteErrorText(error)); return; }
  allBars = rememberNote(allBars, key, text, panel.tf, time);
  closeBarNote(panel);
  paintMarkers(panel);
  if (asideTab === 'notes') paintNoteList();
  status(text ? `已保存 ${barLabel(time, panel.tf)} 的备注` : `已删除 ${barLabel(time, panel.tf)} 的备注`);
}

// A 备注 row: switch to its source / instrument, check its timeframe, scroll to that candle and highlight it amber
// (the finder jumps to a signal the same way).
async function jumpToNote(row) {
  if (!row.target) {
    status(`这条备注的来源「${row.exchange} · ${row.symbol}」在看行情页没有对应数据源。`, true);
    return;
  }
  if (!MARKET_TIMEFRAMES.includes(row.tf)) { status(`看行情页没有 ${row.tf} 这个周期。`, true); return; }
  if (isMobileChartMode()) {
    // The phone draws one chart only: the note's timeframe becomes that chart (its own key, the desktop list is left
    // alone) and the render() openSelection runs below finds the panel.
    if (mobileTf !== row.tf) {
      mobileTf = row.tf;
      write(MOBILE_TF_KEY, mobileTf);
      paintTimeframes();
    }
  } else if (!timeframes.includes(row.tf)) {
    timeframes = orderTimeframes([...timeframes, row.tf]);
    write(MARKET_KEYS.timeframes, JSON.stringify(timeframes));
    paintTimeframes();
  }
  if (!await openSelection(row.target.source, row.target.market, row.target.symbol)) return;
  const panel = panels.find(item => item.tf === row.tf && !item.empty);
  if (!panel) { status(`${row.tf} 周期还没有拿到 K 线，跳不过去。`, true); return; }
  // An older note lies before the first page: load earlier pages (the same ones a drag to the left asks for) until
  // that candle is in, the MAX_BARS cap is reached or the history ends (2026-11-16, a 15m note 20 days back failed).
  while (panel.candles.length && panel.candles[0].time > row.time && !panel.noMore && panel.candles.length < MAX_BARS) {
    const before = panel.candles.length;
    status(`正在往前加载 ${row.tf} K 线，找 ${noteSummary(row)}…`);
    await loadEarlier(panel);
    if (panel.candles.length === before) break; // a failed page or a page already loading: stop instead of spinning
  }
  if (!showNoteBar(panel, row.time)) {
    status(`那根 ${row.tf} K 线不在已加载的历史里（每个周期最多 ${MAX_BARS} 根）。`, true);
    return;
  }
  status(`已跳到 ${noteSummary(row)}`);
}

// Puts the window on one candle (about a screenful around it), shows its numbers and marks it as the chosen note.
function showNoteBar(panel, time) {
  const index = panel.candles.findIndex(candle => candle.time === time);
  const position = index >= 0 ? index : panel.forming?.time === time ? panel.candles.length : -1;
  if (position < 0) return false;
  chosenNote = { tf: panel.tf, time };
  const half = viewBarsOf(panel.tf) / 2;
  panel.chart.timeScale().setVisibleLogicalRange({ from: position - half, to: position + half });
  paintMarkers(panel);
  const candle = panel.byTime.get(time) ?? panel.forming;
  if (candle) { try { panel.chart.setCrosshairPosition(candle.close, time, panel.series); } catch { /* not sized yet */ } }
  paintMeta(panel, time);
  return true;
}

// ---- Controls --------------------------------------------------------------
function paintTimeframes() {
  const box = $('m-timeframes');
  // A phone draws one full-width chart, so its strip is a single-choice row of pills (no 16 px checkboxes: the width
  // goes to the chart, and a tap cannot leave zero or four charts on screen).
  if (isMobileChartMode()) {
    box.replaceChildren(...MARKET_TIMEFRAMES.map(tf => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'mobile-tf-btn';
      button.textContent = tf;
      button.setAttribute('aria-pressed', String(tf === mobileTf));
      button.setAttribute('aria-label', `${tf} 周期`);
      button.onclick = () => {
        if (tf === mobileTf) return;
        mobileTf = tf;
        write(MOBILE_TF_KEY, mobileTf);
        for (const other of box.querySelectorAll('.mobile-tf-btn')) {
          other.setAttribute('aria-pressed', String(other.textContent === mobileTf));
        }
        status('');
        render();
      };
      return button;
    }));
    return;
  }
  box.replaceChildren(...MARKET_TIMEFRAMES.map(tf => {
    const label = document.createElement('label');
    const input = document.createElement('input');
    input.type = 'checkbox'; input.value = tf; input.checked = timeframes.includes(tf);
    input.setAttribute('aria-label', `${tf} 周期`);
    input.onchange = () => {
      const checked = [...box.querySelectorAll('input:checked')].map(item => item.value);
      // At least one chart: unchecking the last one keeps it on and says why.
      if (!checked.length) { input.checked = true; status('至少要留一个周期。', true); return; }
      timeframes = checked;
      write(MARKET_KEYS.timeframes, JSON.stringify(timeframes));
      status('');
      render();
    };
    label.append(input, document.createTextNode(tf));
    return label;
  }));
}

function paintDayBoundary() {
  const select = $('m-day-boundary');
  if (!select) return;
  select.value = dayBoundary;
  select.onchange = () => switchDayBoundary(select.value);
}

/**
 * Switches the 1D day boundary between Beijing 00:00 ('utc8') and UTC 00:00 ('utc').
 * Reloads only the 1D panel (candles, countdown offset, fill buckets, and kline stream); other panels stay untouched.
 */
async function switchDayBoundary(nextBoundary) {
  const next = normalizeDayBoundary(nextBoundary);
  if (next === dayBoundary) return;
  dayBoundary = next;
  write(DAY_BOUNDARY_KEY, dayBoundary);
  paintDayBoundary();
  refreshBreakoutBars({ onlyCrypto: true });
  if (isCnbcSource(source)) return;
  syncStreams();
  const affected = panels.filter(item => item.tf === '1D' || isSynthesizedDailyTf(item.tf));
  if (!affected.length) return;
  if (affected.some(panel => panel.empty)) { await render(); return; }
  const version = loadVersion;
  try {
    const answers = await Promise.all(affected.map(panel => fetchCandles(source, market, symbol, panel.tf, { limit: pageSizeOf(source) })));
    if (version !== loadVersion) return;
    affected.forEach((panel, i) => {
      if (panel.empty) return;
      const answer = answers[i];
      panel.rawDaily = answer.rawDaily ?? null;
      panel.formingDaily = answer.formingDaily ?? null;
      panel.raw8h = answer.raw8h ?? null;
      panel.forming8h = answer.forming8h ?? null;
      panel.noMore = false;
      panel.loadingEarlier = false;
      if (panel.countdownPrimitive) {
        panel.countdownPrimitive.offsetSeconds = dayOffsetSeconds(panel.tf, source, dayBoundary);
        panel.countdownPrimitive.tick();
      }
      clearTimeout(panel.tailTimer); panel.tailTimer = null; panel.forming = null;
      setBars(panel, panelAnswer(answer).closed);
      if (answer.forming) paintForming(panel, answer.forming);
      showNewest(panel);
    });
    paintFills();
  } catch (error) {
    if (version === loadVersion) status(error.message, true);
  }
}

// 适应屏幕 gives each chart row the height left by the bar and one card head. The market page has a single 44 px bar
// (not the finder's two toolbars), so its rows are taller than the finder's shared fit height.
const MARKET_FIT_CHART_HEIGHT = 'max(240px, calc((100svh - var(--market-topbar-h, 44px) - 84px) / 2))';
const applyHeight = px => {
  document.documentElement.dataset.chartH = String(px);
  document.documentElement.style.setProperty('--chart-h', px ? `${px}px` : MARKET_FIT_CHART_HEIGHT);
};

function paintHeight() {
  let px = DEFAULT_CHART_HEIGHT;
  try { px = chartHeightOf(localStorage.getItem(CHART_HEIGHT_KEY)); } catch { /* 适应屏幕 */ }
  const select = $('m-height');
  select.replaceChildren(...CHART_HEIGHTS.map(([height, label]) => {
    const option = document.createElement('option'); option.value = String(height); option.textContent = label; return option;
  }));
  select.value = String(px);
  applyHeight(px);
  select.onchange = () => {
    const height = Number(select.value);
    applyHeight(height);
    try { localStorage.setItem(CHART_HEIGHT_KEY, String(height)); } catch { /* this page only */ }
  };
}

// ---- Deepcoin positions panel (T-70) ----------------------------------------
/**
 * True while the Deepcoin public ticker socket (watchlist rows + every open position's instrument) is up. The socket
 * reports 'connected' / 'reconnecting' (openSocket in live-price.mjs); comparing against 'open' instead made every
 * fresh Deepcoin quote count as stale, so the positions' 价差 / 浮盈 sat on the REST ticker read and only moved when a
 * positions answer arrived (~20 s).
 */
const deepcoinQuotesConnected = () => quoteSockets.get('deepcoin')?.state === 'connected';

function schedulePaintPositions() {
  if (positionsPaintTimer || !positionsConfigured) return;
  positionsPaintTimer = setTimeout(() => {
    positionsPaintTimer = null;
    paintPositions();
  }, 150);
}

function paintPositions() {
  const panel = $('positions-panel');
  if (!panel) return;
  if (!tokenOf() || !positionsConfigured) {
    panel.hidden = true;
    return;
  }
  panel.hidden = false;
  const updatedEl = $('positions-updated');
  if (updatedEl) {
    updatedEl.textContent = formatPositionsUpdatedText(positionUpdatedAt, Boolean(positionError));
    updatedEl.classList.toggle('error', Boolean(positionError));
  }
  const liveInstId = source === DEEPCOIN_SOURCE && market === 'swap' ? symbol : '';
  const wsConnected = deepcoinQuotesConnected();
  const { rows, total, avgDiff } = summarizePositions(positionRows, {
    quotes,
    tickers: positionTickers,
    livePrice,
    liveInstId,
    wsConnected,
    now: Date.now(),
  });
  // With the socket down or silent, keep the REST price moving every POSITIONS_TICKER_MS instead of only after the next
  // positions answer; refreshPositionTickers throttles itself and returns at once while the WS quotes are fresh.
  refreshPositionTickers().catch(() => {});
  const listEl = $('positions-list');
  if (positionError && !rows.length) {
    const err = document.createElement('div');
    err.className = 'positions-error';
    err.textContent = positionError;
    listEl.replaceChildren(err);
  } else if (!rows.length) {
    const empty = document.createElement('div');
    empty.className = 'positions-empty';
    empty.textContent = '当前无持仓';
    listEl.replaceChildren(empty);
  } else {
    listEl.replaceChildren(...rows.map(row => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'pos-row';
      btn.setAttribute('aria-label', `切换到 ${row.inst_id} 合约图表`);
      btn.onclick = () => openSelection(DEEPCOIN_SOURCE, 'swap', row.inst_id);

      const left = document.createElement('span');
      left.className = 'pos-left';
      const title = document.createElement('span');
      title.className = 'pos-title';
      const name = document.createElement('span');
      name.textContent = positionBase(row.inst_id);
      const side = document.createElement('span');
      side.className = `pos-side ${row.side}`;
      side.textContent = row.side === 'short' ? '空' : '多';
      title.append(name, side);
      const sub = document.createElement('span');
      sub.className = 'pos-sub';
      sub.textContent = `${formatQty(row.qty)} @ ${Number.isFinite(row.avg_px) ? fmtPrice(row.avg_px) : '—'}`;
      left.append(title, sub);

      const right = document.createElement('span');
      right.className = 'pos-right';
      const shown = pnlMode === 'diff' ? row.diff : row.pnl;
      const dir = shown > 0 ? ' up' : shown < 0 ? ' down' : '';
      const pnlEl = document.createElement('span');
      pnlEl.className = `pos-pnl${dir}`;
      pnlEl.textContent = pnlMode === 'diff' ? formatSignedPrice(row.diff) : formatSignedUsdt(row.pnl);
      const pctEl = document.createElement('span');
      pctEl.className = `pos-pct${dir}`;
      pctEl.textContent = formatSignedPct(row.pct);
      right.append(pnlEl, pctEl);

      btn.append(left, right);
      // A separate 平仓 button (never nested in the row button, which switches the chart) closes just this position.
      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.className = 'pos-close';
      closeBtn.textContent = '平仓';
      closeBtn.dataset.lockKey = positionLockKey(row);
      closeBtn.setAttribute('aria-label', `平掉这个 ${positionBase(row.inst_id)} ${row.side === 'short' ? '空' : '多'}单持仓`);
      closeBtn.onclick = () => closeOnePosition(row);
      const item = document.createElement('div');
      item.className = 'pos-item';
      // The buttons live in their own bar under the info row: on a 235 px card the info and both buttons on one line
      // overlapped, so the info row keeps the full width and the action bar splits the buttons evenly.
      const actions = document.createElement('div');
      actions.className = 'pos-actions';
      actions.append(closeBtn);
      item.append(btn, actions);
      // 条件平 sets a conditional close for this very position. Only Deepcoin's BTC perpetual can carry such a stop
      // (condPrefillFromPosition returns null elsewhere), so the other rows keep their single 平仓 button.
      const condPrefill = condPrefillFromPosition(row);
      if (condPrefill) {
        const condBtn = document.createElement('button');
        condBtn.type = 'button';
        condBtn.className = 'pos-cond-close';
        condBtn.textContent = '条件平';
        condBtn.setAttribute('aria-label', '为这张持仓设平仓条件单');
        condBtn.onclick = () => openCondDialog(condPrefill);
        actions.append(condBtn);
      }
      return item;
    }));
    paintPositionCloseButtons();
  }

  const summaryEl = $('positions-summary');
  if (summaryEl) {
    const groups = aggregatePositions(positionRows);
    summaryEl.hidden = !groups.length;
    summaryEl.replaceChildren(...(groups.length ? [Object.assign(document.createElement('span'), { className: 'positions-summary-title', textContent: '总持仓' })] : []),
      ...groups.map(group => {
        const line = document.createElement('span');
        line.className = `positions-summary-line ${group.side}`;
        line.textContent = `${group.side === 'short' ? '空单' : '多单'} ${formatQty(group.qty)} ${group.base}`;
        return line;
      }));
  }

  // 金额 mode: floating P&L in USDT. 价差 mode: the average price difference per coin (a long's 现价 - 开仓价, a short's
  // 开仓价 - 现价), so the number does not depend on how big the position is; "—" when the positions are different coins.
  const diffMode = pnlMode === 'diff';
  const headline = diffMode ? avgDiff : total;
  const headlineText = diffMode ? formatSignedPrice(avgDiff) : `${formatSignedUsdt(total)} USDT`;
  const totalEl = $('positions-total');
  const totalDir = headline > 0 ? ' up' : headline < 0 ? ' down' : '';
  totalEl.className = `positions-total${totalDir}`;
  const label = document.createElement('span');
  label.textContent = diffMode ? '平均价差' : '合计';
  const amount = document.createElement('span');
  amount.textContent = headlineText;
  totalEl.replaceChildren(label, amount);
  const modeBtn = $('pnl-mode');
  if (modeBtn) {
    modeBtn.textContent = diffMode ? '价差' : '金额';
    modeBtn.setAttribute('aria-label', `持仓盈亏显示：${diffMode ? '价差' : '金额'}（点击切换）`);
  }
  // The phone's bottom bar shows the same headline (Deepcoin app's 「汇总」 row); tapping it opens the details.
  const summaryBtn = $('trade-summary');
  if (summaryBtn) {
    const [labelEl, amtEl] = summaryBtn.children;
    labelEl.textContent = rows.length ? `汇总：(${rows.length})` : '汇总：无持仓';
    amtEl.textContent = rows.length ? (diffMode ? `价差 ${headlineText}` : headlineText) : '';
    summaryBtn.className = `trade-summary${totalDir}`;
  }
}

async function refreshPositionTickers() {
  if (tickersBusy || document.hidden || !positionRows.length) return;
  const wsConnected = deepcoinQuotesConnected();
  if (!positionsNeedingTickerFallback(positionRows, quotes, { wsConnected, now: Date.now() }).length) return;
  if (Date.now() - lastPositionTickerAt < POSITIONS_TICKER_MS) return;
  lastPositionTickerAt = Date.now();
  tickersBusy = true;
  try {
    const rows = await fetchProducts(DEEPCOIN_SOURCE, 'swap');
    positionTickers = new Map(rows.map(row => [row.symbol, row.last]));
    paintPositions();
  } catch { /* keep previous ticker prices or mark_px fallback */ }
  finally { tickersBusy = false; }
}

async function loadPositions({ fresh = false } = {}) {
  if (!tokenOf()) {
    stopSignalFeedback();
    stopPositionsWait();
    positionsConfigured = false;
    positionRows = [];
    positionUpdatedAt = 0;
    positionsFetchedAt = 0;
    syncQuoteStreams();
    paintPositions();
    return;
  }
  if (document.hidden) return;
  if (positionsBusy) {
    if (fresh) positionsPendingFresh = true;
    return;
  }
  positionsBusy = true;
  try {
    const answer = await post(POSITIONS_ENDPOINT, fresh ? { fresh: true } : {});
    if (answer?.configured === false) {
      stopPositionsWait();
      positionsConfigured = false;
      positionRows = [];
      positionError = '';
      positionUpdatedAt = 0;
      positionsFetchedAt = 0;
      syncQuoteStreams();
      paintPositions();
      return;
    }
    applyPositionsAnswer(answer);
    syncPositionsWait();
  } catch (error) {
    if (positionsConfigured) {
      positionError = error.message;
      paintPositions();
    }
  } finally {
    positionsBusy = false;
    if (positionsPendingFresh && !document.hidden) {
      positionsPendingFresh = false;
      loadPositions({ fresh: true });
    }
  }
}

/**
 * Draw one positions answer (the plain poll's or the long poll's): the success path of loadPositions. An answer older
 * than the one on screen is dropped (see positionsFetchedAt). It never takes positionsBusy, so a pushed change is drawn
 * even while a plain read is in flight; that read is then the older one and is dropped by the same check.
 */
function applyPositionsAnswer(answer) {
  if (!isNewerPositions(answer?.fetched_at, positionsFetchedAt)) return false;
  positionsConfigured = true;
  positionRows = Array.isArray(answer?.positions) ? answer.positions : [];
  positionError = '';
  positionUpdatedAt = Date.now();
  const fetchedAt = Number(answer?.fetched_at);
  if (Number.isFinite(fetchedAt) && fetchedAt > 0) positionsFetchedAt = fetchedAt;
  syncQuoteStreams();
  paintPositions();
  // Ticker fallback runs on its own (tickersBusy) so a slow network never holds positionsBusy; it repaints PnL itself.
  refreshPositionTickers().catch(() => {});
  return true;
}

/** The positions wait's own sleep, which `stopPositionsWait` can wake early. */
function positionsWaitSleep(ms) {
  return new Promise(resolve => {
    positionsWaitWake = () => { positionsWaitWake = null; resolve(); };
    positionsWaitTimer = setTimeout(() => { positionsWaitTimer = null; positionsWaitWake?.(); }, ms);
  });
}

/**
 * The positions long poll: one request open while logged in, configured and visible. Jesse answers at once when the
 * private push made it re-read the positions, and after ~25 seconds otherwise. Started by a successful loadPositions
 * (so it only runs for a configured project) and ended by stopPositionsWait.
 */
function syncPositionsWait() {
  const auth = tokenOf();
  const wanted = Boolean(auth) && positionsConfigured && !document.hidden;
  if (!wanted || (positionsWaitRunning && auth !== positionsWaitAuth)) stopPositionsWait();
  if (!wanted || positionsWaitRunning) return;
  if (auth !== positionsWaitAuth) positionsSeq = 0;
  positionsWaitAuth = auth;
  const token = positionsWaitToken;
  positionsWaitRunning = true;
  runPositionsWait(token, auth).finally(() => { if (token === positionsWaitToken) positionsWaitRunning = false; });
}

/** End the positions loop (page hidden, logout, account switch, not configured): its in-flight answer is dropped. */
function stopPositionsWait() {
  positionsWaitToken += 1;
  positionsWaitRunning = false;
  if (positionsWaitTimer) { clearTimeout(positionsWaitTimer); positionsWaitTimer = null; }
  positionsWaitWake?.();
  positionsWaitWake = null;
}

/**
 * The loop behind `syncPositionsWait`. A failed request is retried after 2 / 5 / 10 seconds (the 20-second plain poll
 * keeps the panel up to date meanwhile); a login that changed or went away ends it, and the next loadPositions starts it
 * again for the new login.
 */
async function runPositionsWait(token, auth) {
  let failures = 0;
  while (token === positionsWaitToken) {
    if (tokenOf() !== auth || document.hidden) { stopPositionsWait(); return; }
    try {
      const answer = await post(POSITIONS_WAIT_ENDPOINT, positionsWaitBody(positionsSeq));
      if (token !== positionsWaitToken || tokenOf() !== auth) return;
      failures = 0;
      const wait = readPositionsWait(answer);
      positionsSeq = wait.seq;
      if (!wait.configured) { stopPositionsWait(); loadPositions(); return; }
      if (wait.changed && !document.hidden) applyPositionsAnswer(answer);
    } catch {
      if (token !== positionsWaitToken) return;
      await positionsWaitSleep(positionsWaitBackoff(failures));
      failures += 1;
    }
  }
}

function syncPositionsPolling() {
  if (positionsTimer) clearInterval(positionsTimer);
  positionsTimer = setInterval(() => loadPositions(), POSITIONS_POLL_MS);
}

function onVisibility() {
  if (document.hidden) {
    hiddenAt = Date.now(); fillPositionRefresher.cancel(); positionsBurst.pause(); stopPositionsWait(); return;
  }
  positionsBurst.resume();
  const away = hiddenAt ? Date.now() - hiddenAt : 0;
  hiddenAt = 0;
  // A hidden page stops polling CNBC, so coming back reads it at once. The sockets keep the newest bars, but a
  // background tab may have been cut or throttled long enough to leave a hole: refetch the newest bars of every
  // timeframe when it was away for over a minute.
  if (isCnbcSource(source)) pollCnbc();
  else if (away > HIDDEN_REFRESH_MS) { refreshAll(); pollCnbc(); }
  if (watchlist.some(isBreakoutWatched) && Date.now() - breakoutLastAt >= BREAKOUT_REFRESH_MS) refreshBreakoutBars();
  if (asideTab === 'products') loadProducts();
  // Notes and the owner's fills may have arrived while this page was in the background.
  loadNotes();
  if (fillsOn && fillsCharts()) loadFills();
  // The push stops while the page is hidden (no request in the background) and comes back with the page.
  syncFillsWait();
  // The positions long poll stopped with the page; this read starts it again (it needs to know the project is
  // configured first).
  loadPositions();
  loadTradeHealth();
  reconcilePendingSignals();
  syncTradeEventsLoop();
  loadCondOrders();
  syncCondWaitLoop();
}

// ---- 条件单 (C5) ------------------------------------------------------------
// Phase 1: fixed-price orders and rehearsal only. The browser never decides a trigger: the server engine watches the
// price and dispatches; this code only creates / cancels orders and shows what the engine reports.
let condOrders = [];
let condEngine = null;
let condSeq = 0;            // last engine event number this page has seen
let condSeqKnown = false;   // false until the first list answer tells us the engine's counter
let condWaitRunning = false;
let condShowClosed = false;
let condLoadBusy = false;
let condCancelArm = null;   // {id, timer}: the order whose 撤销 button waits for its confirming second click
let condForm = null;        // the dialog's current fields
let condPreviewTimer = null;
let condPreviewBusy = false;
let condSubmitBusy = false;
let condListOpen = false;
let condDialogMode = null;  // 'modal' | 'sheet' | null
let condSheetPanel = null;  // the chart panel whose line is being edited in sheet mode
let condPreviewDragTimer = null;
let condViewportDetach = null;

const condMessage = (id, text, tone = '') => {
  const el = $(id);
  if (!el) return;
  el.textContent = text || '';
  el.className = `${el.className.split(' ')[0]}${tone ? ` ${tone}` : ''}`;
};

/** The dialog's preview line: the compact sheet clamps it, so the whole sentence stays readable as a hover title. */
function condPreviewMessage(text, tone = '') {
  condMessage('cond-preview', text, tone);
  const el = $('cond-preview');
  if (el) el.title = text || '';
}

/** The phone lays the list out as a bottom layer (CSS); on the desktop it is a fixed popover placed by JS. */
const isPhoneCondLayout = () => {
  const tradePanel = $('trade-panel');
  return Boolean(tradePanel) && getComputedStyle(tradePanel).position === 'fixed';
};

/**
 * Desktop: put the fixed popover left of the 条件单 button, level with it (condPopoverPlacement in market-cond.mjs).
 * The phone layer places itself in CSS, so the inline box is cleared there; that also keeps a window resize that
 * crosses the 700 px breakpoint from leaving stale inline geometry behind.
 */
function placeCondPanel() {
  const panel = $('cond-panel');
  if (!panel) return;
  if (!condListOpen || isPhoneCondLayout()) {
    panel.style.left = '';
    panel.style.top = '';
    panel.style.width = '';
    panel.style.maxHeight = '';
    return;
  }
  const anchor = $('cond-toggle')?.getBoundingClientRect();
  const place = condPopoverPlacement({ anchor, viewport: { width: window.innerWidth, height: window.innerHeight } });
  panel.style.left = `${place.left}px`;
  panel.style.top = `${place.top}px`;
  panel.style.width = `${place.width}px`;
  panel.style.maxHeight = `${place.maxHeight}px`;
}

function setCondListOpen(open) {
  condListOpen = Boolean(open);
  document.body.classList.toggle('cond-open', condListOpen);
  $('cond-toggle')?.setAttribute('aria-expanded', String(condListOpen));
  if (condListOpen) { closeMobileDrawers(); document.body.classList.remove('pos-open'); paintCondQuick(); }
  placeCondPanel();
}

/** One press / key reported by the DOM: the pure helpers decide whether the popover changes (market-cond.mjs). */
function applyCondPopoverEvent(event) {
  const next = condPopoverState(condListOpen, condPopoverAction({ open: condListOpen, ...event }));
  if (next !== condListOpen) setCondListOpen(next);
}

// Phone layer tabs (CSS shows them only at <= 700px): 「新建」 / 「列表」.
function setCondTab(tab) {
  const panel = $('cond-panel');
  if (!panel) return;
  panel.dataset.tab = tab;
  for (const btn of panel.querySelectorAll('.cond-order-tab')) btn.setAttribute('aria-selected', String(btn.dataset.tab === tab));
}

/** The 新建 tab: drop-downs for the timeframe and the line (the phone's main way to pick a line), filled from the page's indicator settings. */
function paintCondQuick() {
  const lineSelect = $('cond-quick-line');
  const tfSelect = $('cond-quick-tf');
  if (!lineSelect || !tfSelect) return;
  const choices = indicatorLineChoices(preferences.indicators);
  const support = indicatorSourceCheck({ source, market, symbol });
  const usable = choices.filter(item => !item.disabled);
  const keepLine = lineSelect.value;
  const keepTf = tfSelect.value;
  lineSelect.textContent = '';
  for (const item of choices) {
    const opt = document.createElement('option');
    opt.value = item.id;
    opt.textContent = item.disabled ? `${item.label}（${item.disabled}）` : item.label;
    opt.disabled = Boolean(item.disabled);
    lineSelect.append(opt);
  }
  if (!choices.length) {
    const none = document.createElement('option');
    none.textContent = '页面还没有均线 / BOLL';
    lineSelect.append(none);
  }
  lineSelect.value = usable.some(item => item.id === keepLine) ? keepLine : (usable[0]?.id ?? '');
  const shown = condIndicatorTimeframes(panels.filter(panel => !panel.empty).map(panel => panel.tf));
  tfSelect.textContent = '';
  for (const tf of condIndicatorTimeframes(null)) {
    const opt = document.createElement('option');
    opt.value = tf;
    opt.textContent = tf === '1D' ? `1D（${dayBoundary === 'utc' ? 'UTC' : '北京'}日界）` : tf;
    tfSelect.append(opt);
  }
  tfSelect.value = condIndicatorTimeframes(null).includes(keepTf) ? keepTf : defaultIndicatorTimeframe(panels.find(panel => !panel.empty)?.tf, shown);
  $('cond-quick-hint').textContent = support.ok ? (usable.length ? '' : '页面还没有可用的均线 / BOLL，请先在指标设置里添加。') : support.message;
  $('cond-quick-go').disabled = !support.ok || !usable.length;
}

function paintCondList() {
  paintAllCondLines();
  const panel = $('cond-panel');
  if (!panel) return;
  // The count on the button is painted here, from the same orders as the list, so it stays current while the popover is
  // closed (every list read and every engine event repaints) without a request of its own.
  const active = countActiveCondOrders(condOrders);
  const chrome = condPopoverChrome({ open: condListOpen, loggedIn: Boolean(tokenOf()), active });
  const countEl = $('cond-count');
  countEl.textContent = chrome.countText;
  countEl.hidden = chrome.countHidden;
  panel.hidden = chrome.panelHidden;
  // The panel, the body class and aria-expanded come from the same answer, so a logged-out page cannot leave an open layer
  // behind and the button never claims a list that is not there.
  document.body.classList.toggle('cond-open', chrome.open);
  $('cond-toggle')?.setAttribute('aria-expanded', String(chrome.expanded));
  if (chrome.panelHidden) {
    if (condListOpen) setCondListOpen(false);
    return;
  }
  const price = Number(condEngine?.price);
  const engineNote = condEngineNotice(condEngine, active);
  const phase = condEngine && condEngine.live_allowed === false ? COND_LOCKED_NOTE : '';
  condMessage('cond-engine', engineNote.text || phase, engineNote.text ? engineNote.tone : '');
  paintCondMode();

  const list = $('cond-list');
  list.textContent = '';
  const shown = sortCondOrders(condOrders, price).filter(order => condShowClosed || ['active', 'triggering', 'sent'].includes(order.status));
  if (!shown.length) {
    const empty = document.createElement('div');
    empty.className = 'cond-order-empty';
    empty.textContent = condShowClosed ? '还没有条件单。' : '没有等待中的条件单。点「+ 新建」设一张。';
    list.append(empty);
    return;
  }
  for (const order of shown) {
    const view = condOrderView(order, { now: Date.now(), price });
    const row = document.createElement('div');
    row.className = `cond-order-row ${view.tone}`;
    row.dataset.id = order.id;
    const top = document.createElement('div');
    top.className = 'cond-order-row-top';
    const badge = document.createElement('span');
    badge.className = `cond-order-status ${view.tone}`;
    badge.textContent = view.statusLabel;
    const mode = document.createElement('span');
    mode.className = `trade-badge ${view.live ? 'live' : 'dry'}`;
    mode.textContent = view.modeLabel;
    top.append(badge, mode);
    // 复制 re-places this order: the same kind / direction / offset / action go back into the 新建 form (never submitted here),
    // so a stopped order with a good setup is one edit away instead of a full retype. The popover would cover the dialog.
    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'cond-order-copy';
    copyBtn.textContent = '复制';
    copyBtn.setAttribute('aria-label', '复制为新条件单');
    copyBtn.onclick = () => {
      if (condListOpen) setCondListOpen(false);
      openCondDialog(condPrefillFromOrder(order));
    };
    top.append(copyBtn);
    if (view.active) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'cond-order-cancel';
      const armed = condCancelArm?.id === order.id;
      btn.textContent = armed ? '确认撤销' : '撤销';
      if (armed) btn.classList.add('armed');
      btn.setAttribute('aria-label', armed ? '再点一次确认撤销这张条件单' : '撤销这张条件单');
      btn.onclick = () => cancelCondOrder(order.id);
      top.append(btn);
    }
    const text = document.createElement('div');
    text.className = 'cond-order-text';
    text.textContent = view.summary;
    row.append(top, text);
    if (view.runtime) {
      const runtimeEl = document.createElement('div');
      runtimeEl.className = `cond-order-runtime${view.paused ? ' bad' : ''}`;
      runtimeEl.textContent = view.runtime;
      row.append(runtimeEl);
    }
    const meta = [view.distance, view.remaining, view.note ? `备注：${view.note}` : ''].filter(Boolean).join(' · ');
    if (meta) {
      const metaEl = document.createElement('div');
      metaEl.className = 'cond-order-meta';
      metaEl.textContent = meta;
      row.append(metaEl);
    }
    if (view.detail && !view.active) {
      const detail = document.createElement('div');
      detail.className = `cond-order-detail ${view.tone}`;
      detail.textContent = view.detail;
      row.append(detail);
    }
    if (view.reconcile) {
      // Live orders only (design §6 step 9): yellow when the positions did not match, a small quiet line when they did.
      const rec = document.createElement('div');
      rec.className = `cond-order-reconcile ${view.reconcile.tone}`;
      rec.textContent = view.reconcile.text;
      if (view.reconcile.title) rec.title = view.reconcile.title;
      row.append(rec);
    }
    list.append(row);
  }
}

/** Reload the order list and the engine state. A failure is shown, never swallowed. */
async function loadCondOrders() {
  if (!tokenOf()) { condOrders = []; condEngine = null; paintCondList(); return; }
  if (document.hidden || condLoadBusy) return;
  condLoadBusy = true;
  try {
    const res = await post(COND_ENDPOINTS.list, { include_closed: condShowClosed, limit: 50 });
    if (res?.ok === false) { condMessage('cond-notice', condRefusalText(res), 'bad'); return; }
    condOrders = Array.isArray(res?.orders) ? res.orders : [];
    condEngine = res?.engine ?? null;
    if (!condSeqKnown && Number.isFinite(Number(condEngine?.seq))) { condSeq = Number(condEngine.seq); condSeqKnown = true; }
    paintCondList();
  } catch (error) {
    condMessage('cond-notice', `读取条件单失败：${error.message}`, 'bad');
  } finally {
    condLoadBusy = false;
  }
}

/**
 * Long poll for engine events while the page is visible (it stops when the page hides and starts again from
 * onVisibility, picking up from the last seq it saw). A failed request is shown and retried after a pause.
 */
async function syncCondWaitLoop() {
  if (condWaitRunning || !tokenOf() || document.hidden) return;
  condWaitRunning = true;
  try {
    if (!condSeqKnown) await loadCondOrders();
    while (tokenOf() && !document.hidden) {
      try {
        const res = await post(COND_ENDPOINTS.wait, { since: condSeq, wait: COND_WAIT_SECONDS });
        if (res?.ok === false) throw new Error(condRefusalText(res));
        const merged = mergeCondEvents(condSeq, res);
        condSeq = merged.seq;
        if (res?.engine) condEngine = res.engine;
        if (merged.resynced || merged.events.length) {
          await loadCondOrders();
          for (const event of merged.events) {
            const order = condOrders.find(item => item.id === event.id) ?? null;
            const notice = condEventNotice(event, order);
            condMessage('cond-notice', notice.text, notice.tone);
            if (order?.status === 'done') loadPositions({ fresh: true });
            if (order?.action?.type === 'open' && ['done', 'failed', 'needs_check', 'unknown'].includes(order.status)) resyncPageQty();
          }
        } else {
          paintCondList(); // keeps the remaining time and the engine line fresh
        }
      } catch (error) {
        condMessage('cond-notice', `条件单连接中断：${error.message}（${COND_RETRY_MS / 1000} 秒后重试）`, 'bad');
        await new Promise(resolve => setTimeout(resolve, COND_RETRY_MS));
      }
    }
  } finally {
    condWaitRunning = false;
  }
}

/**
 * Ask the server to cancel one order and say what happened. Shared by the list's 撤销 (which arms a second click first)
 * and the chart's hover × (one click, T-chart-cond-cancel). The list is re-read either way, so a refusal and a cancel
 * both leave the panel and the chart lines telling the truth. Returns true when the cancel went through.
 */
async function sendCancelCondOrder(id) {
  if (!id) return false;
  let ok = false;
  try {
    const res = await post(COND_ENDPOINTS.cancel, { id });
    if (res?.ok === false) condMessage('cond-notice', condRefusalText(res), 'bad');
    else { ok = true; condMessage('cond-notice', '已撤销这张条件单。', 'ok'); }
  } catch (error) {
    condMessage('cond-notice', `撤销失败：${error.message}`, 'bad');
  }
  loadCondOrders();
  return ok;
}

// Two clicks within a few seconds: a mistaken cancel of a stop order costs money, so 撤销 asks once.
async function cancelCondOrder(id) {
  if (condCancelArm?.id !== id) {
    clearTimeout(condCancelArm?.timer);
    condCancelArm = { id, timer: setTimeout(() => { condCancelArm = null; paintCondList(); }, COND_CANCEL_CONFIRM_MS) };
    paintCondList();
    return;
  }
  clearTimeout(condCancelArm.timer);
  condCancelArm = null;
  paintCondList();
  await sendCancelCondOrder(id);
}

// ---- the create dialog ----
function condPositionChoices() {
  return positionRows
    .filter(row => row.symbol === TRADE_SYMBOL)
    .map(row => ({ side: row.side, qty: positionQtyString(row.qty), avgPx: row.avg_px_str || '' }))
    .filter(item => item.qty && item.avgPx);
}

function readCondForm(action = condForm.action) {
  const choices = condPositionChoices();
  return { ...condForm, action, line: $('cond-line').value, timeframe: $('cond-timeframe').value, offsetValue: $('cond-offset').value.trim(),
    dayBoundary, price: $('cond-price').value.trim(), qty: $('cond-qty').value.trim(), hours: $('cond-hours').value.trim(),
    note: $('cond-note').value.trim(), position: action === 'close_position' ? (choices[Number($('cond-position').value)] ?? null) : null };
}

/** The 「实盘 / 演练」 badges of the 条件单 panel and dialog: what an order created now would be (condCreateMode). */
function paintCondMode() {
  const mode = condCreateMode(tradeLiveMode, condEngine);
  for (const id of ['cond-phase-badge', 'cond-dialog-badge']) {
    const badge = $(id);
    if (!badge) continue;
    badge.textContent = mode.label;
    badge.className = `trade-badge ${mode.live ? 'live' : 'dry'}`;
    badge.title = mode.note;
  }
  condMessage('cond-dialog-phase', mode.note, mode.live ? 'warn' : '');
  // The sheet clamps this long note to two lines; hovering it still shows all of it.
  const phase = $('cond-dialog-phase');
  if (phase) phase.title = mode.note;
}

function paintCondDialog() {
  paintCondMode();
  const dlg = $('cond-dialog');
  for (const btn of dlg.querySelectorAll('[data-dir]')) btn.setAttribute('aria-pressed', String(btn.dataset.dir === condForm.direction));
  // The action buttons are confirmations, not a picker: only an armed 平指定持仓 stays pressed (its picker is below).
  for (const btn of dlg.querySelectorAll('[data-act]')) btn.setAttribute('aria-pressed', String(btn.dataset.act === 'close_position' && condForm.action === 'close_position'));
  for (const btn of dlg.querySelectorAll('[data-qm]')) btn.setAttribute('aria-pressed', String(btn.dataset.qm === condForm.qtyMode));
  for (const btn of dlg.querySelectorAll('[data-kind]')) btn.setAttribute('aria-pressed', String(btn.dataset.kind === condForm.kind));
  for (const btn of dlg.querySelectorAll('[data-om]')) btn.setAttribute('aria-pressed', String(btn.dataset.om === condForm.offsetMode));
  for (const btn of dlg.querySelectorAll('[data-ou]')) btn.setAttribute('aria-pressed', String(btn.dataset.ou === condForm.offsetUnit));
  const indicatorMode = condForm.kind === 'indicator';
  $('cond-price-block').hidden = indicatorMode;
  $('cond-indicator-block').hidden = !indicatorMode;
  // 触碰 has nothing to offset: the unit / value boxes give their room back to the 偏移方式 buttons.
  const touch = condForm.offsetMode === 'touch';
  $('cond-offset-unit-field').hidden = touch;
  $('cond-offset-value-field').hidden = touch;
  $('cond-offset-row').classList.toggle('touch', touch);
  const support = indicatorSourceCheck({ source, market, symbol });
  $('cond-kind-indicator').disabled = !support.ok;
  $('cond-kind-hint').textContent = support.ok ? '' : support.message;
  // The sheet hides the small hint lines, so the control itself carries the words as a hover title.
  $('cond-kind-indicator').title = support.ok ? COND_KIND_TITLE : support.message;
  const isOpen = COND_ACTIONS[condForm.action]?.type === 'open';
  $('cond-qty-field').hidden = !isOpen;
  $('cond-qty').hidden = condForm.qtyMode !== 'fixed';
  const qtyHint = condForm.qtyMode === 'fixed' ? `单笔上限 ${tradeMaxQty} BTC。` : '半量 / 全量：触发那一刻按钱包余额算，不在建单时定。';
  $('cond-qty-hint').textContent = qtyHint;
  $('cond-qty').title = qtyHint;
  $('cond-position-field').hidden = condForm.action !== 'close_position';
  // 平指定持仓 is the one action that needs a second, explicit confirmation.
  $('cond-confirm').hidden = condForm.action !== 'close_position';
}

function paintCondPositionOptions(wantPosition = null) {
  const select = $('cond-position');
  const choices = condPositionChoices();
  select.textContent = '';
  if (!choices.length) {
    const none = document.createElement('option');
    none.textContent = '当前没有 BTCUSDT 持仓';
    none.value = '-1';
    select.append(none);
    return;
  }
  choices.forEach((item, index) => {
    const opt = document.createElement('option');
    opt.value = String(index);
    opt.textContent = `${item.side === 'long' ? '多' : '空'} ${item.qty} BTC @ ${item.avgPx}`;
    select.append(opt);
  });
  // A 「条件平」 prefill names one position: select the row it came from, so the confirmation button cannot land on a
  // different one. The strings usually match exactly (both sides come from the same row); the numeric fallback covers a
  // qty the server wrote as 0.050 where positionQtyString gives 0.05.
  if (!wantPosition) return;
  const sameQty = (a, b) => (a === b || (Number(a) > 0 && Number(a) === Number(b)));
  const at = choices.findIndex(item => item.side === wantPosition.side
    && sameQty(String(item.qty), String(wantPosition.qty))
    && String(item.avgPx) === String(wantPosition.avgPx));
  if (at >= 0) select.value = String(at);
}

/** Fill the line and timeframe drop-downs: lines from the page's current indicator settings, timeframes 1m to 1D. */
function paintCondIndicatorOptions(choices, timeframe) {
  const lineSelect = $('cond-line');
  lineSelect.textContent = '';
  if (!choices.length) {
    const none = document.createElement('option');
    none.value = '';
    none.textContent = '页面还没有均线 / BOLL，请先在指标设置里添加';
    lineSelect.append(none);
  }
  for (const item of choices) {
    const opt = document.createElement('option');
    opt.value = item.id;
    opt.textContent = item.disabled ? `${item.label}（${item.disabled}）` : item.label;
    opt.disabled = Boolean(item.disabled);
    lineSelect.append(opt);
  }
  lineSelect.value = condForm.line;
  const tfSelect = $('cond-timeframe');
  tfSelect.textContent = '';
  for (const tf of condIndicatorTimeframes(null)) {
    const opt = document.createElement('option');
    opt.value = tf;
    opt.textContent = tf === '1D' ? `1D（${dayBoundary === 'utc' ? 'UTC' : '北京'}日界）` : tf;
    tfSelect.append(opt);
  }
  tfSelect.value = timeframe;
}

async function refreshCondPreview() {
  const dlg = $('cond-dialog');
  if (!dlg?.open || condPreviewBusy) return;
  const indicatorMode = condForm.kind === 'indicator';
  let condition;
  if (indicatorMode) {
    // The preview only runs once the line, timeframe and offset check out locally; the server then answers with its own line value.
    const form = readCondForm();
    const errors = validateCondForm({ ...form, action: 'close_all' }, { maxQty: tradeMaxQty }).errors;
    if (!form.direction) { condPreviewMessage('先选上穿或下穿，这里再显示线值和触发价。'); return; }
    const problem = errors.line || errors.timeframe || errors.offset;
    if (problem) { condPreviewMessage(problem, 'bad'); return; }
    condition = buildCondCondition(form);
  } else {
    const price = parseCondPrice($('cond-price').value);
    if (price === null || !condForm.direction) { condPreviewMessage('填好方向和触发价后，这里显示现价和距离。'); return; }
    condition = buildCondCondition({ direction: condForm.direction, price });
  }
  condPreviewBusy = true;
  const generation = condForm;
  try {
    const res = await post(COND_ENDPOINTS.preview, { condition });
    if (generation !== condForm) return; // the dialog was reopened meanwhile
    if (dlg.open) {
      const text = condPreviewText(res);
      condPreviewMessage(indicatorMode && res?.ok !== false ? `${text}。${COND_INDICATOR_NOTE}` : text, res?.ok === false || res?.crossed ? 'bad' : '');
    }
  } catch (error) {
    if (dlg.open) condPreviewMessage(`读取现价失败：${error.message}`, 'bad');
  } finally {
    condPreviewBusy = false;
  }
}

function isCondSheetOpen() {
  return Boolean($('cond-dialog')?.open && condDialogMode === 'sheet');
}

function clearCondDragPreview(panel = null) {
  const list = panel ? [panel] : panels;
  for (const p of list) {
    if (!p?.dragPreviewLine) continue;
    try { p.series?.removePriceLine(p.dragPreviewLine); } catch { /* chart rebuilt */ }
    p.dragPreviewLine = null;
  }
}

function findCondLineTarget(panel, lineId) {
  if (!panel || !lineId) return null;
  for (const group of panel.overlayGroups ?? []) {
    const choices = indicatorLineChoices([group.config]);
    if (choices.length !== group.lines.length) continue;
    const at = choices.findIndex(choice => choice.id === lineId);
    if (at >= 0) return { label: choices[at].label, value: lastClosedLineValue(panel, group.lines[at]) };
  }
  return null;
}

function syncCondDragPreview(panel = condSheetPanel ?? condSelectedLine?.panel) {
  if (!panel?.series || !isCondSheetOpen() || !condForm) {
    if (panel) clearCondDragPreview(panel);
    return;
  }
  const form = readCondForm();
  const target = findCondLineTarget(panel, form.line);
  // A dragged indicator line previews its offset; a fixed-price form (「按 C」 on the crosshair) previews its own 触发价.
  const spec = target ? formToDragPreview({ form, lineValue: target.value, lineLabel: target.label }) : formToPricePreview({ form });
  if (!spec) { clearCondDragPreview(panel); return; }
  const options = { price: spec.price, color: spec.color, lineWidth: 1, lineStyle: 2, axisLabelVisible: true, title: spec.title };
  try {
    if (panel.dragPreviewLine) panel.dragPreviewLine.applyOptions(options);
    else panel.dragPreviewLine = panel.series.createPriceLine(options);
  } catch { /* chart rebuilt */ }
}

function ensureChartAboveSheet(panel, dlg) {
  if (!panel?.host || !dlg?.open || typeof window === 'undefined') return;
  const run = () => {
    const dy = sheetScrollDelta({ hostRect: panel.host.getBoundingClientRect(), sheetRect: dlg.getBoundingClientRect() });
    if (dy) window.scrollBy?.({ top: dy, behavior: 'smooth' });
  };
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run);
  else run();
}

/**
 * Where a 按 C sheet may open: beside the mouse. Touch and the phone layout keep the bottom sheet (a fingertip would cover
 * the corner of the panel and there is no C key there anyway), and so does a page where no pointer has been seen yet.
 */
function condQuickPointer() {
  if (!condPointer || condPointer.type === 'touch') return null;
  if (isPhoneCondLayout()) return null;
  return { x: condPointer.x, y: condPointer.y };
}

/**
 * Put the open sheet beside the pointer (condQuickPlacement in market-cond.mjs): inline left/top override the stylesheet's
 * bottom-right corner, `right`/`bottom: auto` release it, and max-height is the room left under the chosen top so a taller
 * form scrolls inside the panel instead of running off screen. The sheet measures itself first — scrollHeight is the height
 * the form needs even when the stylesheet's cap already clipped it.
 */
function placeCondSheetAtPointer(dlg, pointer) {
  if (!dlg?.open || !pointer) return;
  const box = dlg.getBoundingClientRect();
  const size = { w: Math.round(box.width), h: Math.round(Math.max(box.height, dlg.scrollHeight)) };
  const { left, top, maxHeight } = condQuickPlacement({ pointer, size, viewport: { w: window.innerWidth, h: window.innerHeight } });
  dlg.style.left = `${left}px`;
  dlg.style.top = `${top}px`;
  dlg.style.right = 'auto';
  dlg.style.bottom = 'auto';
  dlg.style.maxHeight = `${maxHeight}px`;
}

/** Drop the inline box again, so the next sheet (a line drag, the phone) starts from the stylesheet's own place. */
function clearCondSheetPlacement(dlg = $('cond-dialog')) {
  if (!dlg) return;
  for (const property of ['left', 'top', 'right', 'bottom', 'max-height']) dlg.style.removeProperty(property);
}

function attachCondSheetViewport(dlg) {
  condViewportDetach?.();
  condViewportDetach = null;
  const vv = window.visualViewport;
  if (!vv || !dlg) return;
  const update = () => {
    if (!isCondSheetOpen()) return;
    const kbBottom = Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop));
    // The sheet takes at most ~45% of the screen height (a keyboard leaves less), so the chart above it stays visible.
    const maxH = kbBottom > 0 ? Math.max(180, Math.round(vv.height * 0.65)) : Math.round(vv.height * 0.45);
    dlg.style.setProperty('--cond-sheet-bottom', `${kbBottom}px`);
    dlg.style.setProperty('--cond-sheet-max-h', `${maxH}px`);
  };
  update();
  vv.addEventListener('resize', update);
  vv.addEventListener('scroll', update);
  condViewportDetach = () => {
    vv.removeEventListener('resize', update);
    vv.removeEventListener('scroll', update);
    dlg.style.removeProperty('--cond-sheet-bottom');
    dlg.style.removeProperty('--cond-sheet-max-h');
  };
}

function updateCondDialogFromDrag(payload, { refresh = true } = {}) {
  if (!condForm || !payload) return;
  condForm.kind = 'indicator';
  if (payload.line) { condForm.line = payload.line; $('cond-line').value = payload.line; }
  if (payload.timeframe) $('cond-timeframe').value = payload.timeframe;
  condForm.offsetMode = payload.offsetMode || 'touch';
  condForm.offsetUnit = 'abs';
  if (!condForm.directionPinned && payload.direction) condForm.direction = payload.direction;
  $('cond-offset').value = payload.offsetValue ?? '';
  paintCondDialog();
  if (refresh) refreshCondPreview();
}

function scheduleDragPreviewRefresh() {
  if (condPreviewDragTimer) return;
  condPreviewDragTimer = setTimeout(() => {
    condPreviewDragTimer = null;
    refreshCondPreview();
  }, 250);
}

/**
 * The price box was edited (typing or a ± step button): 上穿 / 下穿 follows the price (above the current price = 上穿) until
 * the owner picks a direction by hand, and the sheet's orange dashed preview line follows the typed price.
 */
function onCondPriceEdited() {
  if (!condForm) return;
  const price = Number(parseCondPrice($('cond-price').value));
  const last = Number(condEngine?.price);
  if (!condForm.directionPinned && Number.isFinite(last) && last > 0) {
    const dir = condDirectionFor(last, price);
    if (dir) { condForm.direction = dir; paintCondDialog(); }
  }
  if (isCondSheetOpen()) syncCondDragPreview();
  refreshCondPreview();
}

/**
 * The price under the pointer when `condHover` is empty: `condHover` is only written by the crosshair subscription while the
 * pointer sits on the chart plot, so a fresh repaint, a zoom or a pointer parked on the hover capsule leaves it null and a C
 * press used to do nothing visible. `condPointer` (the last pointermove on a chart host) still holds where the mouse is, and
 * the series turns that height into the same price the crosshair would have reported (condQuickPointerPrice).
 */
function condHoverFallback() {
  if (condHover?.price) return condHover;
  if (!pointerPanel) return null;
  if (oiPaneHovered(pointerPanel)) return null; // an OI pane has no price under the pointer
  const price = condQuickPointerPrice({ pointer: condPointer, hostRect: pointerPanel.host.getBoundingClientRect(),
    toPrice: y => pointerPanel.series?.coordinateToPrice?.(y) });
  return price === null ? null : { panel: pointerPanel, price };
}

/**
 * 「按 C 在十字线价格设条件单」: a lone C press while the pointer sits on a chart (its crosshair line gives the price) opens
 * the same non-modal sheet the line drag opens, already on 固定价格 with that price — it only pre-fills, the form's own
 * buttons (开多 / 开空 / 全平 …) still create. Nothing happens while a field has the focus or while the 截图 / 放大 annotator
 * is open (an open fixed-price sheet just moves its trigger price to the crosshair).
 * An open 条件单 list is closed first instead of swallowing the press, and a press with no price under it (the mouse on the
 * sidebar, a chart that was just rebuilt) opens the standard 新建条件单 dialog — see condQuickFallbackAction — because a
 * shortcut that only writes a line into the status box reads as 「按了没反应」. The reasons that stay messages (logged out)
 * are still one line in that box.
 */
function condQuickPress(event) {
  if (!condQuickShortcut(event)) return;
  if (!document.hasFocus()) return;
  // 写备注 opens an input box in a chart card (the note itself may still be empty); the press must not stack another panel.
  if (panels.some(panel => panel.noteTime !== null && panel.noteTime !== undefined)) return;
  // The 截图 / 放大 annotator is a full-screen overlay that owns the keyboard while it is open.
  if (document.querySelector('.snapshot-annotator')) return;
  const dlg = $('cond-dialog');
  // The popover used to make the whole press a no-op; closing it here lets the same press go on to open 新建.
  if (condListOpen) setCondListOpen(false);
  const hover = condHover ?? condHoverFallback();
  if (!(Number(hover?.price) > 0)) {
    const fallback = condQuickFallbackAction({ loggedIn: Boolean(tokenOf()), sheetOpen: isCondSheetOpen(),
      dialogOpen: Boolean(dlg?.open) });
    if (fallback.action === 'message') status(fallback.reason, true);
    if (fallback.action === 'dialog') { event.preventDefault(); status(''); openCondDialog(); }
    return;
  }
  // The list was dropped above, so condQuickRoute never sees an open popover here.
  const route = condQuickRoute({ sheetOpen: isCondSheetOpen(), dialogOpen: Boolean(dlg?.open), kind: condForm?.kind ?? null });
  if (route === 'ignore') return;
  const plan = condQuickPlan({ price: hover.price, livePrice, loggedIn: Boolean(tokenOf()),
    support: indicatorSourceCheck({ source, market, symbol }) });
  if (!plan.ok) { status(plan.reason, true); return; }
  event.preventDefault();
  if (route === 'update') {
    $('cond-price').value = plan.price;
    onCondPriceEdited();
    return;
  }
  status('');
  openCondDialog({ sheet: true, panel: hover.panel, kind: 'price', price: plan.price, direction: plan.direction,
    pointer: condQuickPointer() });
}

function bindCondQuickShortcut() {
  document.addEventListener('keydown', condQuickPress);
}

/**
 * Open the dialog. `prefill` may carry {action} (the 持仓 row button pre-selects 平指定持仓) and, from a click on a chart
 * line or the phone's new-order tab, {kind: 'indicator', line, timeframe}: the line's id (see indicatorLineChoices) and
 * the chart timeframe. {kind: 'price', price, direction} pre-fills a fixed-price order instead (「按 C」 on the crosshair:
 * the price is the crosshair line, never created here). When `prefill.sheet` is true (line drag release, or that C press),
 * opens as a non-modal bottom/corner sheet so the chart stays visible and draggable; other callers keep the modal dialog.
 * `prefill.pointer` (only the C press sets it) opens that sheet beside the mouse instead of in the bottom-right corner —
 * nothing scrolls to uncover a chart then, the panel is already next to the point the owner is looking at.
 * A 列表 card's 复制 and a 持仓 row's 条件平 pass a fuller prefill (condPrefillFromOrder / condPrefillFromPosition):
 * {offsetMode, offsetUnit, offsetValue}, {qtyMode, qty}, {hours, note} and {position}. Filling the fields is all it does —
 * the owner still presses the action button, so nothing is ever created (or closed) by opening the dialog.
 */
async function openCondDialog(prefill = {}) {
  if (!tokenOf()) return;
  const dlg = $('cond-dialog');
  if (!dlg) return;
  const wantSheet = Boolean(prefill.sheet);
  if (dlg.open) {
    if (wantSheet && condDialogMode === 'sheet') {
      condSheetPanel = prefill.panel ?? condSheetPanel;
      updateCondDialogFromDrag(prefill, { refresh: true });
      syncCondDragPreview(condSheetPanel);
      // A sheet already standing still where it was opened stays there (a second C only moves the trigger price).
      if (!condSheetPointer) ensureChartAboveSheet(condSheetPanel, dlg);
      return;
    }
    closeCondDialog({ clearSelection: false });
  }
  const choices = indicatorLineChoices(preferences.indicators);
  const shownTfs = condIndicatorTimeframes(panels.filter(panel => !panel.empty).map(panel => panel.tf));
  const wantLine = prefill.kind === 'indicator' && indicatorSourceCheck({ source, market, symbol }).ok
    ? choices.find(item => item.id === prefill.line && !item.disabled) : null;
  // A fixed price from the crosshair: only what the price box itself would keep (never a raw float from the scale).
  const wantPrice = prefill.kind === 'price' ? parseCondPrice(prefill.price) : null;
  const wantQtyMode = ['fixed', 'half', 'full'].includes(prefill.qtyMode) ? prefill.qtyMode : 'fixed';
  condForm = { kind: wantLine ? 'indicator' : 'price', direction: prefill.direction ?? null, directionPinned: Boolean(wantLine && prefill.direction), action: prefill.action ?? 'long', qtyMode: wantQtyMode, clientId: '',
    choices, line: wantLine?.id ?? choices.find(item => !item.disabled)?.id ?? '', offsetMode: 'touch', offsetUnit: 'pct' };
  // A dragged line (and 复制) brings its own offset — an absolute price gap or a percentage of the line value; the fields
  // stay editable in the dialog.
  const wantOffset = wantLine && ['touch', 'above', 'below'].includes(prefill.offsetMode);
  if (wantOffset) { condForm.offsetMode = prefill.offsetMode; condForm.offsetUnit = prefill.offsetUnit === 'abs' ? 'abs' : 'pct'; }
  const wantTf = wantLine && condIndicatorTimeframes(null).includes(prefill.timeframe) ? prefill.timeframe : null;
  paintCondIndicatorOptions(choices, wantTf ?? defaultIndicatorTimeframe((pointerPanel ?? panels.find(panel => !panel.empty))?.tf, shownTfs));
  $('cond-offset').value = wantOffset && condForm.offsetMode !== 'touch' && prefill.offsetValue != null && prefill.offsetValue !== ''
    ? String(prefill.offsetValue) : '';
  $('cond-price').value = wantPrice ?? '';
  // 数量 / 有效期 / 备注 only arrive from 复制; a value the form itself would refuse falls back to the page's defaults.
  $('cond-qty').value = prefill.qty != null && String(prefill.qty) !== '' ? String(prefill.qty) : (tradeQty || TRADE_DEFAULT_QTY);
  const wantHours = Number(prefill.hours);
  $('cond-hours').value = String(Number.isInteger(wantHours) && wantHours >= COND_MIN_HOURS && wantHours <= COND_MAX_HOURS ? wantHours : COND_DEFAULT_HOURS);
  $('cond-note').value = prefill.note != null ? String(prefill.note) : '';
  condMessage('cond-error', '');
  condPreviewMessage('正在读取现价…');
  paintCondMode();
  // 条件平 names the exact position it came from; the picker only selects it, the confirm button still decides.
  paintCondPositionOptions(prefill.position ?? null);
  paintCondDialog();
  condDialogMode = wantSheet ? 'sheet' : 'modal';
  condSheetPanel = wantSheet ? (prefill.panel ?? condSelectedLine?.panel ?? null) : null;
  condSheetPointer = wantSheet && prefill.pointer ? prefill.pointer : null;
  dlg.classList.toggle('sheet', wantSheet);
  clearCondSheetPlacement(dlg);
  if (wantSheet) {
    dlg.show();
    if (condSheetPointer) placeCondSheetAtPointer(dlg, condSheetPointer);
    syncCondDragPreview(condSheetPanel);
    // Beside the mouse the page stays where it is: the sheet no longer hides the chart under a fixed corner.
    if (!condSheetPointer) ensureChartAboveSheet(condSheetPanel, dlg);
    attachCondSheetViewport(dlg);
  } else {
    dlg.showModal();
  }
  clearInterval(condPreviewTimer);
  condPreviewTimer = setInterval(refreshCondPreview, COND_PREVIEW_MS);
  // Start the trigger price at the current price: ask the server for it with a throwaway probe price (preview only reads).
  try {
    const res = await post(COND_ENDPOINTS.preview, { condition: { kind: 'price', direction: 'up', price: '1' } });
    if (res?.ok === false) {
      condPreviewMessage(condRefusalText(res), 'bad');
    } else if (Number.isFinite(Number(res?.price)) && dlg.open) {
      const live = Number(res.price);
      condEngine = { ...(condEngine ?? {}), price: live };
      if (!$('cond-price').value) {
        $('cond-price').value = (Math.round(live * 10) / 10).toFixed(1);
        condForm.direction = condForm.direction ?? 'up';
      } else if (!condForm.direction) {
        // A prefilled crosshair price that sits exactly on the live price has no direction yet; now it can be judged.
        condForm.direction = condDirectionFor(live, parseCondPrice($('cond-price').value)) ?? condForm.direction;
      }
      paintCondDialog();
      syncCondDragPreview(condSheetPanel);
      refreshCondPreview();
    }
  } catch (error) {
    condPreviewMessage(`读取现价失败：${error.message}`, 'bad');
  }
}

function closeCondDialog({ clearSelection = false } = {}) {
  clearInterval(condPreviewTimer);
  condPreviewTimer = null;
  clearTimeout(condPreviewDragTimer);
  condPreviewDragTimer = null;
  condViewportDetach?.();
  condViewportDetach = null;
  clearCondDragPreview(condSheetPanel);
  clearCondDragPreview();
  const wasModal = condDialogMode === 'modal';
  condDialogMode = null;
  condSheetPanel = null;
  condSheetPointer = null;
  const dlg = $('cond-dialog');
  dlg?.classList.remove('sheet');
  clearCondSheetPlacement(dlg);
  if (dlg?.open) dlg.close();
  if (clearSelection || wasModal) clearCondSelectedLine();
}

/**
 * Do what one bottom-bar event means (market-cond.mjs condDialogIntent): switch the action, close, or validate and
 * create. The dialog closes only once the order exists, so a typo or a server refusal keeps it open with the reason.
 */
function condBottomBar(type, action = null) {
  if (!condForm) return;
  const intent = condDialogIntent({ type, action }, { action: condForm.action, busy: condSubmitBusy });
  if (intent.action && intent.action !== condForm.action) { condForm.action = intent.action; paintCondDialog(); }
  if (intent.close) { closeCondDialog(); return; }
  if (!intent.submit) return;
  runCondIntent(intent, {
    read: readCondForm,
    validate: form => validateCondForm(form, { maxQty: tradeMaxQty }),
    create: postCondOrder,
    showError: text => condMessage('cond-error', text, 'bad'),
    close: () => closeCondDialog({ clearSelection: true }),
  }).catch(error => condMessage('cond-error', `创建失败：${error.message}`, 'bad'));
}

/** While a create request is out every confirming button waits, so one click cannot become two orders. */
function setCondActionsBusy(busy) {
  const dlg = $('cond-dialog');
  if (!dlg) return;
  for (const btn of dlg.querySelectorAll('[data-act], #cond-confirm')) btn.disabled = busy;
}

/** POST /cond/create for one validated form. Returns the server's answer ({ok:false} when it refused) and never throws. */
async function postCondOrder(form) {
  if (condSubmitBusy) return { ok: false, message: '正在创建…' };
  condSubmitBusy = true;
  setCondActionsBusy(true);
  condMessage('cond-error', '正在创建…');
  try {
    // One client_id per dialog: a weak-network resend of the same request gets the same order back, not a second one.
    condForm.clientId = condForm.clientId || nextTradeId();
    // Live only when the trade card's 实盘 switch is on now (the dialog badge said so); the server still has the last word.
    const mode = condCreateMode(tradeLiveMode, condEngine);
    const body = buildCondCreateBody(form, { clientId: condForm.clientId, dryRun: !mode.live, maxPositions: parseMaxPositions($('trade-max-pos')?.value).value });
    const res = await post(COND_ENDPOINTS.create, body);
    if (res?.ok === false) {
      condForm.clientId = ''; // the request was refused, so a corrected form is a new order
      condMessage('cond-error', condRefusalText(res), 'bad');
      return res;
    }
    const forced = mode.live && res?.order?.dry_run !== false ? '（后端实盘总闸关着，已按演练创建）' : '';
    condMessage('cond-notice', `已创建${res?.order?.summary ? `：${res.order.summary}` : ''}${res?.warning ? `（${res.warning}）` : ''}${forced}`, res?.warning || forced ? 'warn' : 'ok');
    // Phone only: the layer is the list, so jump to it. On the desktop the popover stays as the owner left it (open ->
    // it repaints from loadCondOrders below; closed -> only the button's count changes).
    if (isPhoneCondLayout()) { setCondTab('list'); setCondListOpen(condPopoverState(condListOpen, 'open')); }
    // The list refresh runs on its own: the caller closes the dialog as soon as the order exists, as before.
    loadCondOrders();
    return res;
  } catch (error) {
    // The client id is kept on purpose: retrying after a dropped connection returns that order instead of a new one.
    const text = `创建失败：${error.message}（再点一次会用同一个编号重发，不会建出两张）`;
    condMessage('cond-error', text, 'bad');
    return { ok: false, message: text };
  } finally {
    condSubmitBusy = false;
    setCondActionsBusy(false);
  }
}

// ---- 条件单: trigger lines on the charts (C12) ---------------------------------------------------------------------
// One dashed price line per waiting order on every chart of the Deepcoin BTC perpetual (rehearsal grey, real orange).
// `panel.condLines` maps order id -> {line, key}; each paint reconciles it with the wanted set (create what is new,
// update what changed, remove what is gone) so nothing is re-created per tick. Other instruments draw none.

/** The line's value on the newest closed bar of `panel`, or `line.latest` when that bar has no value yet.
 *  The backend follows exactly this baseline: inside the forming bar the trigger price must not drift with the price. */
function lastClosedLineValue(panel, line) {
  const bars = panel?.candles ?? [];
  const bar = panel?.forming && bars.at(-1)?.time === panel.forming.time ? bars.at(-2) : bars.at(-1);
  const value = bar ? line?.values?.get(bar.time) : undefined;
  return Number.isFinite(value) ? value : (line?.latest ?? null);
}

/** The on-screen value of the indicator line an order follows, or null (a fixed-price order, or no chart shows that line). */
function condFollowLineValue(order) {
  const condition = order?.condition;
  if (condition?.kind !== 'indicator') return null;
  const id = condIndicatorLineId(condition.indicator);
  for (const panel of panels) {
    if (panel.empty || panel.tf !== condition.timeframe) continue;
    for (const group of panel.overlayGroups ?? []) {
      const choices = indicatorLineChoices([group.config]);
      if (choices.length !== group.lines.length) continue;
      const at = choices.findIndex(choice => choice.id === id);
      if (at < 0) continue;
      const value = lastClosedLineValue(panel, group.lines[at]);
      if (Number.isFinite(value)) return Number(value);
    }
  }
  return null;
}

/** An indicator order's trigger price from the matching line on a chart of its timeframe (the line the owner sees). */
function condFollowPrice(order) {
  const value = condFollowLineValue(order);
  return value === null ? null : condLocalTarget(order, value);
}

// ---- 条件单: hover a trigger line for a × that cancels it (T-chart-cond-cancel) ------------------------------------
// Every chart carries one overlay: a small label with the order's own title and a ×. It appears while the pointer rests
// on a dashed trigger line and cancels that order on one click (the list's 撤销 still asks twice). The hit test and the
// placement are pure (market-cond.mjs); this part owns the element, the pointer and the request.
const COND_HOVER_AXIS_FALLBACK = 58; // px: the right price scale's width before the chart reports one

/** The right price scale's width in px; the charts hide / resize it, so a missing answer falls back to a known value. */
function condHoverAxisWidth(panel) {
  try {
    const width = Number(panel.chart?.priceScale?.('right')?.width?.());
    if (Number.isFinite(width) && width > 0) return width;
  } catch { /* chart rebuilt */ }
  return COND_HOVER_AXIS_FALLBACK;
}

function createCondLineHover(panel) {
  const el = document.createElement('div');
  el.className = 'cond-line-hover';
  el.hidden = true;
  const label = document.createElement('span');
  label.className = 'cond-line-hover-label';
  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.className = 'cond-line-hover-cancel';
  cancel.textContent = '×';
  cancel.setAttribute('aria-label', '快捷取消该条件单');
  cancel.title = '点击取消该条件单';
  el.append(label, cancel);
  const hover = { el, label, cancel, id: null };
  // The overlay sits on top of the chart: a press must not reach it, or it would select the indicator line underneath,
  // arm a line drag or open the create sheet. All three press events stop here instead of bubbling to the host.
  for (const type of ['pointerdown', 'mousedown', 'click']) cancel.addEventListener(type, event => event.stopPropagation());
  cancel.addEventListener('click', async () => {
    const id = hover.id;
    if (!id || cancel.disabled) return;
    cancel.disabled = true; // a double click must not send the cancel twice
    try {
      const ok = await sendCancelCondOrder(id);
      // loadCondOrders repaints every line away on success; hiding here keeps the overlay from outliving its order.
      if (ok && hover.id === id) hideCondLineHover(panel);
    } finally {
      cancel.disabled = false;
    }
  });
  return hover;
}

/** 「this line can be dragged up / down」: the ns-resize cursor over a trigger line and its hover label. */
function setCondLineDraggable(panel, on) {
  if (!panel.host) return;
  panel.host.classList.toggle('cond-line-draggable', Boolean(on));
}

function hideCondLineHover(panel) {
  const hover = panel.condHover;
  if (!hover) return;
  hover.id = null;
  hover.el.hidden = true;
}

/** Show `spec`'s label on the row `y` of this chart, just left of the price axis, in the order's own colour. */
function paintCondLineHover(panel, spec, y) {
  const hover = panel.condHover;
  if (!hover) return;
  const place = condLineHoverPlacement(y, panel.host.clientHeight, condHoverAxisWidth(panel));
  hover.id = spec.id;
  hover.el.style.setProperty('--cond-color', spec.color);
  hover.el.style.top = `${place.top}px`;
  hover.el.style.right = `${place.right}px`;
  if (hover.label.textContent !== spec.title) hover.label.textContent = spec.title;
  hover.el.hidden = false;
}

/**
 * Follow the pointer over one chart's trigger lines (host `mousemove`). Nothing is shown while a line is being dragged
 * or while the chart has no order lines at all. A pointer resting on the overlay itself keeps the order it shows, so
 * moving the mouse onto the × never swaps the label or makes it vanish.
 */
function trackCondLineHover(panel, event) {
  const hover = panel.condHover;
  if (!hover) return;
  // While a 改价 drag is running the overlay shows the drag label; the pointer's own movement must not move it away.
  if (panel.condOrderDrag?.active?.()) return;
  if (panel.lineDrag?.active?.() || !panel.condLines?.size) { hideCondLineHover(panel); setCondLineDraggable(panel, false); return; }
  if (hover.el === event.target || hover.el.contains?.(event.target)) {
    setCondLineDraggable(panel, Boolean(hover.id));
    return;
  }
  const localY = event.clientY - panel.host.getBoundingClientRect().top;
  const hit = pickHoveredCondLine(panel.condSpecs ?? [], price => panel.series?.priceToCoordinate(price), localY,
    { minY: 0, maxY: panel.host.clientHeight });
  if (!hit) { hideCondLineHover(panel); setCondLineDraggable(panel, false); return; }
  paintCondLineHover(panel, hit.spec, hit.y);
  setCondLineDraggable(panel, true);
}

function clearCondLines(panel) {
  for (const entry of panel.condLines?.values() ?? []) { try { panel.series?.removePriceLine(entry.line); } catch { /* chart rebuilt */ } }
  panel.condLines = new Map();
  panel.condSpecs = [];
  hideCondLineHover(panel);
  setCondLineDraggable(panel, false);
}

function paintCondLines(panel, specs = null) {
  if (panel.empty || !panel.series) return;
  // A drag owns this chart's lines and its hover label until the pointer is released: painting from a stale list here
  // would snap the line back under the owner's cursor. The release repaints from loadCondOrders / paintAllCondLines.
  if (panel.condOrderDrag?.active?.()) return;
  panel.condLines ??= new Map();
  const wanted = specs ?? condWantedLines();
  // The hover hit test runs on every mousemove, so it reads the specs of the last paint instead of rebuilding them.
  panel.condSpecs = wanted;
  const ids = new Set(wanted.map(spec => spec.id));
  for (const [id, entry] of panel.condLines) {
    if (ids.has(id)) continue;
    try { panel.series.removePriceLine(entry.line); } catch { /* chart rebuilt */ }
    panel.condLines.delete(id);
  }
  for (const spec of wanted) {
    const key = `${spec.price}|${spec.title}|${spec.color}`;
    const have = panel.condLines.get(spec.id);
    if (have?.key === key) continue;
    const options = { price: spec.price, color: spec.color, lineWidth: 1, lineStyle: 2, axisLabelVisible: true, title: spec.title };
    try {
      if (have) have.line.applyOptions(options);
      else panel.condLines.set(spec.id, { line: panel.series.createPriceLine(options), key });
      if (have) have.key = key;
    } catch { /* chart rebuilt */ }
  }
  // The order under the pointer may be gone (cancelled / triggered) or its line may have moved with the price: follow
  // the new spec, and drop the overlay as soon as its order is no longer drawn (or its row left the visible pane).
  const hover = panel.condHover;
  if (!hover?.id) return;
  const spec = wanted.find(item => item.id === hover.id);
  if (!spec) { hideCondLineHover(panel); return; }
  let y;
  try { y = panel.series.priceToCoordinate(spec.price); } catch { y = null; }
  if (typeof y === 'number' && Number.isFinite(y) && y >= 0 && y <= panel.host.clientHeight) paintCondLineHover(panel, spec, y);
  else hideCondLineHover(panel);
}

function condWantedLines() {
  if (!tokenOf() || !indicatorSourceCheck({ source, market, symbol }).ok) return [];
  return condLineSpecs(condOrders, { now: Date.now(), priceOf: condFollowPrice });
}

function paintAllCondLines() {
  const specs = condWantedLines();
  for (const panel of panels) paintCondLines(panel, specs);
}

// ---- 条件单: drag a trigger line to change its price (T-cond-drag-price-fe) ----------------------------------------
// A left press on the hover label or within the hit radius of a dashed trigger line starts a possible 改价 drag. Once the
// pointer has moved COND_ORDER_DRAG_MIN_PX vertically the chart's scroll / scale and priceZoom are suspended (the same
// guard createLineDrag uses, so the gesture never pans the chart instead) and the dashed line follows the pointer at
// lineWidth 2 with the hover label promising 「松手改到 <价>」. A release posts the snapped price to /cond/update;
// Escape, a right press or pointercancel puts everything back and sends nothing. Only `active` orders can be dragged:
// the server would refuse a finished one anyway, and a line that is about to trigger must not look editable.
function createCondOrderDrag(panel, host, { onDragEnd = null } = {}) {
  let st = null;
  const rowY = event => event.clientY - host.getBoundingClientRect().top;
  const orderOf = id => condOrders.find(order => order.id === id && order.status === 'active') ?? null;

  /** The order a press would drag: the hover label's own order, else the trigger line nearest the pointer. */
  function targetOrder(event) {
    if (event.target?.closest?.('.cond-line-hover-label')) return orderOf(panel.condHover?.id);
    const hit = pickHoveredCondLine(panel.condSpecs ?? [], price => panel.series?.priceToCoordinate(price), rowY(event),
      { minY: 0, maxY: host.clientHeight });
    return hit ? orderOf(hit.spec.id) : null;
  }

  /** Stop the chart from panning / scaling and the price scale from stretching under the drag; `finish` restores both. */
  function lockChart(s) {
    try {
      const current = panel.chart.options();
      // A COPY: options() hands out the library's live object and applyOptions rewrites it in place (see createLineDrag),
      // so a shared reference would come back as `false` and the chart would never scroll again.
      s.saved = structuredClone({ handleScroll: current.handleScroll, handleScale: current.handleScale });
      // Already switched off by an earlier press that never finished: start from the page's own defaults instead.
      if (allSwitchesOff(s.saved.handleScroll) || allSwitchesOff(s.saved.handleScale)) s.saved = structuredClone(CHART_INTERACTION);
      panel.chart.applyOptions({ handleScroll: false, handleScale: false });
      panel.priceZoom?.suspend?.();
      host.style.touchAction = 'none'; // a vertical touch drag must not scroll the page instead
    } catch { /* chart rebuilt */ }
  }

  function unlockChart(s) {
    try { if (s.saved) panel.chart.applyOptions(s.saved); } catch { /* chart rebuilt */ }
    host.style.touchAction = s.savedTouchAction;
    panel.priceZoom?.resume?.();
  }

  function paintDragLabel(plan, y) {
    const hover = panel.condHover;
    if (!hover) return;
    const place = condLineHoverPlacement(y, host.clientHeight, condHoverAxisWidth(panel));
    hover.el.style.top = `${place.top}px`;
    hover.el.style.right = `${place.right}px`;
    hover.label.textContent = plan.label;
    hover.el.classList.add('dragging'); // CSS hides the × so a wobble at the end cannot cancel the order instead
    hover.el.hidden = false;
  }

  /** Put the overlay back on the order's own line (its old price: the list is only reloaded after a successful update). */
  function repaintHover() {
    const hover = panel.condHover;
    if (!hover) return;
    hover.el.classList.remove('dragging');
    const spec = (panel.condSpecs ?? []).find(item => item.id === hover.id);
    let y = null;
    try { y = spec ? panel.series?.priceToCoordinate(spec.price) : null; } catch { y = null; }
    if (spec && typeof y === 'number' && Number.isFinite(y) && y >= 0 && y <= host.clientHeight) paintCondLineHover(panel, spec, y);
    else hideCondLineHover(panel);
  }

  /** Send the drag as an update, or put the order's line back exactly as it was and say why. */
  async function submit(plan) {
    let res;
    try {
      res = await post(COND_ENDPOINTS.update, plan.body);
    } catch (error) {
      condMessage('cond-notice', `改价失败：${error.message}`, 'bad');
      paintAllCondLines();
      return;
    }
    if (res?.ok === false) {
      // already_crossed / not_active and friends: the backend's Chinese reason, and the line goes back to its old price.
      condMessage('cond-notice', condRefusalText(res), 'bad');
      paintAllCondLines();
      return;
    }
    condMessage('cond-notice', `已改价：${res?.order?.summary ?? ''}${res?.warning ? `（${res.warning}）` : ''}`, 'ok');
    await loadCondOrders();
  }

  function finish(commit) {
    const s = st;
    if (!s) return;
    st = null;
    try {
      for (const [type, fn, opts] of s.listeners) window.removeEventListener(type, fn, opts);
      host.removeEventListener('touchmove', preventTouchScroll);
      try { host.releasePointerCapture?.(s.pointerId); } catch { /* not captured */ }
    } finally {
      try { s.line?.applyOptions({ price: s.origPrice, lineWidth: 1 }); } catch { /* chart rebuilt */ }
      if (s.dragging) unlockChart(s); // nothing was locked for a press that never became a drag
    }
    if (s.dragging) onDragEnd?.();
    repaintHover();
    // A press that never moved, or a line dropped back onto its own price (0.1-snapped), is a look, not a change.
    if (!commit || !s.dragging || !s.plan || s.plan.targetPrice === s.origSnapped) return;
    submit(s.plan);
  }

  const preventTouchScroll = event => { if (event.cancelable) event.preventDefault(); };

  function onMove(event) {
    const s = st;
    if (!s || event.pointerId !== s.pointerId) return;
    if (event.buttons === 0) { finish(false); return; } // released outside the window: nothing to commit
    const y = rowY(event);
    if (!s.dragging) {
      if (Math.abs(y - s.startY) < COND_ORDER_DRAG_MIN_PX) return;
      s.dragging = true;
      // The pointer stays with the host even outside the chart, so a release anywhere still ends the drag.
      try { host.setPointerCapture?.(s.pointerId); } catch { /* not captureable */ }
      lockChart(s);
      host.addEventListener('touchmove', preventTouchScroll, { passive: false });
    }
    if (event.cancelable) event.preventDefault();
    let plan = null;
    try {
      plan = buildCondDragUpdate(s.order, panel.series.coordinateToPrice(y), { livePrice, lineValue: condFollowLineValue(s.order) });
    } catch { plan = null; }
    if (!plan) return;
    s.plan = plan;
    try { s.line?.applyOptions({ price: plan.targetPrice, lineWidth: 2 }); } catch { /* chart rebuilt */ }
    paintDragLabel(plan, y);
  }

  const onUp = event => { if (st && event.pointerId === st.pointerId) finish(true); };
  const onCancel = event => { if (st && event.pointerId === st.pointerId) finish(false); };
  const onKey = event => { if (event.key === 'Escape' && st) { event.preventDefault?.(); event.stopPropagation?.(); finish(false); } };
  const onContext = event => { if (!st) return; event.preventDefault?.(); finish(false); };
  const onBlur = () => finish(false);

  return {
    active: () => Boolean(st),
    cancel: () => finish(false),
    tryStart(event) {
      if (st || event.button !== 0 || event.isPrimary === false) return false;
      if (event.target?.closest?.('.cond-line-hover-cancel, .cond-line-menu')) return false;
      // The bold indicator line's own drag keeps priority: pressing it while it is selected drags the offset instead.
      if (panel.lineDrag?.active?.()) return false;
      const order = targetOrder(event);
      if (!order) return false;
      const spec = (panel.condSpecs ?? []).find(item => item.id === order.id)
        ?? condLineSpecs([order], { priceOf: condFollowPrice })[0] ?? null;
      const origPrice = Number(spec?.price);
      if (!Number.isFinite(origPrice) || origPrice <= 0) return false;
      const line = panel.condLines?.get(order.id)?.line ?? null;
      st = { pointerId: event.pointerId, startY: rowY(event), order, line, origPrice,
        origSnapped: Math.round(origPrice * 10) / 10, dragging: false, saved: null, savedTouchAction: host.style.touchAction,
        plan: null, listeners: [] };
      const listeners = [['pointermove', onMove, { capture: true, passive: false }], ['pointerup', onUp, { capture: true }],
        ['pointercancel', onCancel, { capture: true }], ['keydown', onKey, { capture: true }],
        ['contextmenu', onContext, { capture: true }], ['blur', onBlur, {}]];
      for (const [type, fn, opts] of listeners) window.addEventListener(type, fn, opts);
      st.listeners = listeners;
      return true;
    },
  };
}

// ---- 条件单: click a chart line (C11) -------------------------------------------------------------------------------
let condLineMenu = null; // the small 「在 <线> 设条件单」 menu on screen, if any
let condSelectedLine = null; // {panel, series}: the clicked line, drawn thick until the menu / dialog is dismissed
const LINE_WIDTH = 1.5, LINE_WIDTH_SELECTED = 4;

function setCondSelectedLine(panel, series, point = null) {
  clearCondSelectedLine();
  if (!series) return;
  try {
    series.applyOptions({ lineWidth: LINE_WIDTH_SELECTED });
    condSelectedLine = { panel, series };
    panel.selectedDotPrimitive?.setPoint(point);
  } catch { /* chart rebuilt */ }
}

function clearCondSelectedLine() {
  if (condSelectedLine) {
    try { condSelectedLine.series.applyOptions({ lineWidth: LINE_WIDTH }); } catch { /* chart rebuilt */ }
    condSelectedLine.panel?.selectedDotPrimitive?.setPoint(null);
  }
  condSelectedLine = null;
}

function closeCondLineMenu(keepSelection = false) {
  condLineMenu?.remove();
  condLineMenu = null;
  if (!keepSelection) clearCondSelectedLine();
}

/** The overlaid lines of a chart as hit-test targets: {key, label, y, choice}; only ones an order can follow. */
function condLineTargets(panel) {
  const targets = [];
  if (!panel.series || !condIndicatorTimeframes(null).includes(panel.tf)) return targets;
  for (const group of panel.overlayGroups ?? []) {
    const choices = indicatorLineChoices([group.config]);
    if (choices.length !== group.lines.length) continue; // a setting that does not validate: the lines cannot be named
    group.lines.forEach((line, i) => {
      if (choices[i].disabled || !Number.isFinite(line.latest)) return;
      const y = panel.series.priceToCoordinate(line.latest);
      if (typeof y === 'number' && Number.isFinite(y)) targets.push({ key: choices[i].id, label: choices[i].label, y, choice: choices[i], series: group.series[i], value: line.latest, time: line.latestTime });
    });
  }
  return targets;
}

function showCondLineMenu(panel, host, point, target) {
  closeCondLineMenu();
  const menu = document.createElement('div');
  menu.className = 'cond-line-menu';
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'cond-line-menu-btn';
  btn.textContent = `在 ${target.label} 设条件单`;
  btn.onclick = () => {
    closeCondLineMenu(true); // the line stays thick while the dialog is open
    // Price below the line → it can only be touched from underneath → 上穿; above the line → 下穿.
    const price = Number.isFinite(livePrice) ? livePrice : null;
    const direction = price === null ? null : price < target.value ? 'up' : price > target.value ? 'down' : null;
    openCondDialog({ kind: 'indicator', line: target.key, timeframe: panel.tf, direction });
  };
  menu.append(btn);
  host.append(menu);
  setCondSelectedLine(panel, target.series, { time: target.time, price: target.value });
  condLineMenu = menu;
  // Beside the finger / cursor rather than under it, and kept inside the chart box.
  const box = host.getBoundingClientRect();
  const width = menu.offsetWidth || 190;
  const height = menu.offsetHeight || 36;
  menu.style.left = `${Math.max(4, Math.min(point.x + 10, box.width - width - 4))}px`;
  menu.style.top = `${Math.max(4, Math.min(point.y + 10, box.height - height - 4))}px`;
}

// A click on a chart (lightweight-charts' own subscribeClick, so dragging, the crosshair and 双击写备注 are untouched):
// when it lands on an indicator line of the Deepcoin BTC perpetual, offer to set an order on that line; anywhere else it
// does nothing. A touch must be a real tap (see isTap) so a drag or pinch never opens the menu.
function bindCondLineClick(panel, host) {
  const gesture = { type: 'mouse', downMs: 0, x: 0, y: 0, dx: 0, dy: 0, pointers: 0, maxPointers: 0 };
  let suppressClickUntil = 0; // the chart's own click that follows a finished drag must not re-open the menu
  const drag = createLineDrag({
    panel,
    host,
    canArm: () => Boolean(condSelectedLine?.panel === panel && tokenOf() && indicatorSourceCheck({ source, market, symbol }).ok),
    getTarget: () => condLineTargets(panel).find(item => item.series === condSelectedLine?.series),
    getLivePrice: () => livePrice,
    keepPreviewLine: (openDialog, s) => Boolean(s.dragging && (openDialog || isCondSheetOpen())),
    onDragMove: payload => {
      if (condLineMenu) closeCondLineMenu(true);
      if (isCondSheetOpen()) {
        updateCondDialogFromDrag(payload, { refresh: false });
        scheduleDragPreviewRefresh();
      }
    },
    onDragEnd: () => { suppressClickUntil = performance.now() + 400; },
    onOpenDialog: payload => {
      closeCondLineMenu(true); // the line stays bold while the sheet is open or after it closes
      openCondDialog({ ...payload, sheet: true, panel });
    },
  });
  panel.lineDrag = drag;
  // 改价 (T-cond-drag-price-fe): pressing a dashed trigger line or its hover label drags that order's price. Its release
  // also suppresses the chart's follow-up click, which would otherwise offer the 「设条件单」 menu on the line underneath.
  const condDrag = createCondOrderDrag(panel, host, { onDragEnd: () => { suppressClickUntil = performance.now() + 400; } });
  panel.condOrderDrag = condDrag;
  const recordPress = event => Object.assign(gesture,
    { type: event.pointerType, downMs: performance.now(), x: event.clientX, y: event.clientY, dx: 0, dy: 0, maxPointers: 1, pointers: 1 });
  host.addEventListener('pointerdown', event => {
    // The menu and the hover × are not part of the chart: a press on either must not arm a drag or close them.
    if (event.target.closest?.('.cond-line-menu, .cond-line-hover-cancel')) return;
    if (condDrag.active()) { condDrag.cancel(); return; } // a second finger / button while dragging: abandon the drag
    if (event.target.closest?.('.cond-line-hover')) { // the label: a possible 改价 drag, never a chart gesture
      if (condDrag.tryStart(event)) recordPress(event);
      return;
    }
    if (drag.active()) { drag.cancel(); return; } // a second finger / button while dragging: abandon the drag
    if (gesture.pointers === 0 && drag.tryArm(event)) { // pressed on the selected, bold line: a possible drag, the menu stays
      recordPress(event);
      return;
    }
    // A press on a trigger line: the bold indicator line above has already had its chance, so the order line wins here.
    if (gesture.pointers === 0 && condDrag.tryStart(event)) { recordPress(event); return; }
    if (gesture.pointers === 0)Object.assign(gesture, { type: event.pointerType, downMs: performance.now(), x: event.clientX, y: event.clientY, dx: 0, dy: 0, maxPointers: 0 });
    gesture.pointers += 1;
    gesture.maxPointers = Math.max(gesture.maxPointers, gesture.pointers);
    if (condLineMenu) closeCondLineMenu();
  }, { capture: true, passive: true });
  host.addEventListener('pointermove', event => {
    gesture.dx = Math.max(Math.abs(gesture.dx), Math.abs(event.clientX - gesture.x));
    gesture.dy = Math.max(Math.abs(gesture.dy), Math.abs(event.clientY - gesture.y));
  }, { passive: true });
  const release = () => { gesture.pointers = Math.max(0, gesture.pointers - 1); };
  host.addEventListener('pointerup', release, { capture: true, passive: true });
  host.addEventListener('pointercancel', release, { capture: true, passive: true });
  panel.chart.subscribeClick(param => {
    if (!param?.point || !tokenOf() || !indicatorSourceCheck({ source, market, symbol }).ok) return;
    if (performance.now() < suppressClickUntil) return;
    const touch = gesture.type === 'touch';
    if (touch && !isTap({ downMs: gesture.downMs, upMs: performance.now(), dx: gesture.dx, dy: gesture.dy, pointers: gesture.maxPointers })) return;
    const hit = hitTestLine(param.point.y, condLineTargets(panel), { radiusPx: touch ? COND_HIT_RADIUS_TOUCH : COND_HIT_RADIUS_DESKTOP });
    if (hit) showCondLineMenu(panel, host, param.point, hit);
    else closeCondLineMenu();
  });
}

function bindCondPanel() {
  const dlg = $('cond-dialog');
  if (!dlg) return;
  const isAnyLineDragActive = () => panels.some(panel => panel.lineDrag?.active?.());
  document.addEventListener('pointerdown', event => {
    if (isCondSheetOpen()) {
      if (!event.target.closest?.('#cond-dialog, .cond-line-menu') && !isAnyLineDragActive()) closeCondDialog();
      return;
    }
    // A press outside the panel closes the 条件单 popover; a press inside it, in the create dialog or on its own button does not.
    applyCondPopoverEvent({
      insidePanel: Boolean(event.target.closest?.('#cond-panel')),
      insideDialog: Boolean(event.target.closest?.('#cond-dialog')),
      insideToggle: Boolean(event.target.closest?.('#cond-toggle')),
    });
    if (!event.target.closest?.('.cond-line-menu, .chart-host')) closeCondLineMenu();
  }, { passive: true });
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    if (isCondSheetOpen()) { closeCondDialog(); return; }
    applyCondPopoverEvent({ source: 'escape' });
    closeCondLineMenu();
  });
  // The 条件单 button opens / closes the popover on both layouts (desktop: the floating list, phone: the bottom layer).
  paintCondMode();
  $('cond-toggle').onclick = () => setCondListOpen(condPopoverState(condListOpen, 'toggle'));
  $('cond-close').onclick = () => setCondListOpen(condPopoverState(condListOpen, 'close'));
  // The popover is fixed to the viewport, so it is re-placed when the window moves and when the column scrolls under it.
  window.addEventListener('resize', placeCondPanel);
  // The panel lives in .trade-stack on a desktop and in .side-col (or nowhere) elsewhere, so listen on both scrollers.
  for (const scroller of new Set([$('cond-panel')?.closest('.trade-stack'), $('cond-panel')?.closest('.side-col')].filter(Boolean))) {
    scroller.addEventListener('scroll', () => { if (condListOpen) placeCondPanel(); }, { passive: true });
  }
  for (const btn of document.querySelectorAll('.cond-order-tab')) btn.onclick = () => setCondTab(btn.dataset.tab);
  $('cond-quick-go').onclick = () => openCondDialog({ kind: 'indicator', line: $('cond-quick-line').value, timeframe: $('cond-quick-tf').value });
  $('cond-quick-price').onclick = () => openCondDialog();
  $('cond-new').onclick = () => openCondDialog();
  $('cond-new-2').onclick = () => openCondDialog();
  $('cond-show-closed').onchange = event => { condShowClosed = event.target.checked; loadCondOrders(); };
  $('cond-cancel-dlg').onclick = () => condBottomBar('cancel');
  $('cond-confirm').onclick = () => condBottomBar('confirm');
  $('cond-close-dlg')?.addEventListener('click', () => closeCondDialog());
  // The sheet hides the small hint lines: the control keeps their words as a hover title instead.
  $('cond-offset').title = $('cond-offset-hint').textContent.trim();
  // Enter in a field used to submit the whole form, which made a mis-typed price create an order; it now only confirms an
  // armed 平指定持仓 (the same as [确认创建]). Enter on a button or a select keeps its own meaning.
  $('cond-form').addEventListener('keydown', event => {
    if (event.key !== 'Enter') return;
    const tag = event.target?.tagName;
    if (tag === 'BUTTON' || tag === 'SELECT') return;
    event.preventDefault();
    condBottomBar('enter');
  });
  dlg.addEventListener('close', () => {
    clearInterval(condPreviewTimer);
    condPreviewTimer = null;
    clearTimeout(condPreviewDragTimer);
    condPreviewDragTimer = null;
    condViewportDetach?.();
    condViewportDetach = null;
    clearCondDragPreview();
    const wasModal = condDialogMode === 'modal';
    condDialogMode = null;
    condSheetPanel = null;
    condSheetPointer = null;
    dlg.classList.remove('sheet');
    clearCondSheetPlacement(dlg);
    if (wasModal) clearCondSelectedLine();
  });
  const steps = $('cond-steps');
  for (const step of COND_PRICE_STEPS) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'cond-order-step';
    btn.textContent = Number(step) > 0 ? `+${step}` : step;
    btn.onclick = () => {
      const next = stepCondPrice($('cond-price').value, step, condEngine?.price);
      if (!next) return;
      $('cond-price').value = next;
      onCondPriceEdited();
    };
    steps.append(btn);
  }
  $('cond-price').addEventListener('input', onCondPriceEdited);
  for (const id of ['cond-line', 'cond-timeframe']) $(id).addEventListener('change', () => {
    if (isCondSheetOpen()) syncCondDragPreview();
    refreshCondPreview();
  });
  $('cond-offset').addEventListener('input', () => {
    if (isCondSheetOpen()) syncCondDragPreview();
    refreshCondPreview();
  });
  dlg.addEventListener('click', event => {
    // 开多 / 开空 / 全平 create at once; 平指定持仓 only arms its picker and waits for [确认创建].
    const act = event.target.closest('[data-act]');
    if (act) { if (!act.disabled) condBottomBar('action', act.dataset.act); return; }
    const target = event.target.closest('[data-dir],[data-qm],[data-kind],[data-om],[data-ou]');
    if (!target) return;
    if (target.dataset.kind) { condForm.kind = target.dataset.kind; refreshCondPreview(); }
    if (target.dataset.om) { condForm.offsetMode = target.dataset.om; refreshCondPreview(); }
    if (target.dataset.ou) { condForm.offsetUnit = target.dataset.ou; refreshCondPreview(); }
    if (target.dataset.dir) { condForm.direction = target.dataset.dir; condForm.directionPinned = true; refreshCondPreview(); }
    if (target.dataset.qm) condForm.qtyMode = target.dataset.qm;
    paintCondDialog();
    if (isCondSheetOpen() && (target.dataset.kind || target.dataset.om || target.dataset.ou)) syncCondDragPreview();
  });
  // No submit button any more (the bottom bar creates), but a stray implicit submit must never reload the page.
  $('cond-form').addEventListener('submit', event => event.preventDefault());
}

// ---- Trade panel (T-73) -----------------------------------------------------
let tradeConfigured = null; // null = unknown yet, false = unconfigured, true = configured
let tradeHealth = null;
let tradeRttMs = null;
let tradeConsecutiveFailures = 0;
let tradeClockOffsetMs = 0;
let tradeLastClockSyncAt = 0;
let tradeHealthTimer = null;
let tradeHealthBusy = false;
let tradeSeq = 0;
let tradeLiveMode = false; // Always false on page load; NEVER persisted.
let tradeQty = read(TRADE_KEYS.qty) || TRADE_DEFAULT_QTY;
let tradeMaxQty = read(TRADE_KEYS.maxQty) || TRADE_DEFAULT_MAX_QTY;
// After sending `set_limit` the receiver needs a moment to apply it; a health read inside this window must not snap the
// 单笔上限 box back to the receiver's old value.
const TRADE_LIMIT_SYNC_GRACE_MS = 5000;
let tradeMaxQtyPendingUntil = 0;
let tradeMaxPos = parseMaxPositions(read(TRADE_KEYS.maxPos)).value; // 同币种最多持仓数, null = no limit
let tradePanelMode = restoreTradePanel(typeof localStorage === 'undefined' ? null : localStorage);
// Phone: whether the bottom 下单 bar is folded to its one-line strip (`'1'`), read by bindTradePanel.
const TRADE_COLLAPSED_KEY = 'jesse.market.tradeCollapsed.v1';
let tradeBalance = null; // {bal, unrealized, equity, ...} strings from /market/balance; `bal` excludes floating P&L
// A ratio click joins the background poll's request instead of being turned away while it is in flight.
const fetchTradeBalance = createBalanceLoader(() => post(TRADE_BALANCE_ENDPOINT, {}));
let tradeBalanceTimer = null;
let updateTradeQty = () => {}; // set by bindTradePanel
const tradeLocks = {};
let tradeLastEid = 0;
let tradeEventsRunning = false;
let tradeActiveSignalId = '';
const tradeUnknownPollers = new Map();

function nextTradeId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `sig-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function setTradeStatus(text, tone = '') {
  const el = $('trade-status');
  if (!el) return;
  el.textContent = text || '';
  el.className = `trade-status${tone ? ` ${tone}` : ''}`;
}

function currentRefPrice() {
  for (const panel of panels) {
    if (!panel.empty && Number.isFinite(panel.lastPrice) && panel.lastPrice > 0) {
      return panel.lastPrice;
    }
  }
  return null;
}

function paintTradePanel() {
  const panel = $('trade-panel');
  if (!panel) return;
  const loggedIn = Boolean(tokenOf());
  if (!loggedIn) {
    panel.hidden = true;
    return;
  }
  panel.hidden = false;

  const unconfEl = $('trade-unconfigured');
  const bodyEl = $('trade-body');
  if (tradeConfigured === false) {
    unconfEl.hidden = false;
    bodyEl.hidden = true;
    $('trade-mode-badge').hidden = true;
    $('trade-health-dot').className = 'trade-dot offline';
    $('trade-health-text').textContent = '未配置';
    $('trade-rtt').textContent = '';
    return;
  }

  unconfEl.hidden = true;
  bodyEl.hidden = false;
  const badge = $('trade-mode-badge');
  badge.hidden = false;
  badge.textContent = tradeLiveMode ? '实盘' : '演练';
  badge.className = `trade-badge ${tradeLiveMode ? 'live' : 'dry'}`;

  const healthDesc = describeHealthState({
    health: tradeHealth,
    rttMs: tradeRttMs,
    consecutiveFailures: tradeConsecutiveFailures,
  });
  $('trade-health-dot').className = `trade-dot ${healthDesc.state}`;
  $('trade-health-text').textContent = healthDesc.label;
  const rttEl = $('trade-rtt');
  rttEl.textContent = healthDesc.rttText;
  rttEl.className = `trade-rtt${healthDesc.rttWarn ? ' warn' : ''}`;

  const qtyInput = $('trade-qty');
  if (qtyInput && document.activeElement !== qtyInput) qtyInput.value = tradeQty;
  const maxInput = $('trade-max-qty');
  if (maxInput && document.activeElement !== maxInput) maxInput.value = tradeMaxQty;
  const maxPosInput = $('trade-max-pos');
  if (maxPosInput && document.activeElement !== maxPosInput) maxPosInput.value = tradeMaxPos ?? '';

  const validation = validateTradeQty(tradeQty, tradeMaxQty);
  if (qtyInput) qtyInput.classList.toggle('invalid', !validation.valid);
  paintTradePanelMode();

  const btnStates = computeTradeButtonStates({
    configured: tradeConfigured === true,
    loggedIn,
    health: tradeHealth,
    rttMs: tradeRttMs,
    consecutiveFailures: tradeConsecutiveFailures,
    qtyValidation: validation,
    uiQty: tradeQty,
    locks: tradeLocks,
    now: Date.now(),
    positionCount: sameSymbolPositionCount(),
    maxPositions: tradeMaxPos,
  });
  paintTradeGate(btnStates);
  positionCloseDisabled = btnStates.closePositionDisabled;
  paintPositionCloseButtons();
  $('trade-long').disabled = btnStates.longDisabled;
  $('trade-short').disabled = btnStates.shortDisabled;
  $('trade-close-all').disabled = btnStates.closeAllDisabled;
}

// Deepcoin position rows of the traded symbol (split-position mode: each open is its own row). null when the list has
// never loaded or is older than POSITIONS_STALE_MS (plain poll every 20 s, so stale means two missed polls plus a margin),
// so a stale count can never wave an open through.
function sameSymbolPositionCount() {
  if (!positionsConfigured || !positionUpdatedAt || Date.now() - positionUpdatedAt > POSITIONS_STALE_MS) return null;
  return positionRows.filter(row => row.symbol === TRADE_SYMBOL).length;
}

// ---- 平指定持仓 (contract v1.3) -------------------------------------------
// Same gate as 全平 (see closePositionDisabled); the signal carries what the Deepcoin page's card shows so the receiver
// can find that one card. Dry-run mode (实盘下单 off) only asks the receiver to locate the card.
let positionCloseDisabled = true;
const positionLockKey = row => `pos|${row.side}|${row.avg_px_str || row.avg_px}|${row.qty}`;

function paintPositionCloseButtons() {
  for (const btn of document.querySelectorAll('#positions-list .pos-close')) {
    btn.disabled = positionCloseDisabled || Number(tradeLocks[btn.dataset.lockKey] || 0) > Date.now();
  }
  paintCloseNewestButton();
}

// 平最新仓: the newest BTCUSDT position (only that symbol can be closed here), closed through closeOnePosition, the very
// same path as the row's own 平仓 button. Sent only by a click / Shift+A, never by itself.
function paintCloseNewestButton() {
  const btn = $('close-newest');
  if (!btn) return;
  const newest = newestPosition(positionRows.filter(row => row.symbol === TRADE_SYMBOL));
  const locked = newest && Number(tradeLocks[positionLockKey(newest)] || 0) > Date.now();
  const reason = closeNewestReason(newest, positionCloseDisabled, locked);
  btn.disabled = Boolean(reason);
  btn.title = reason || '平掉最近开出来的那一笔持仓（快捷键 Shift+A，直接平，不再确认）';
  btn.textContent = '平最新仓 (Shift+A)';
  const note = $('close-newest-note');
  if (note) { note.textContent = reason; note.hidden = !reason; }
}

// Owner's rule (2026-11-23): no confirm dialog, the click / Shift+A closes the newest position at once. The only guards
// left are the button's own gates (no position, 「实盘下单」 off, a close just sent) and the receiver's own checks.
function closeNewestPosition() {
  const row = newestPosition(positionRows.filter(r => r.symbol === TRADE_SYMBOL));
  if (!row || positionCloseDisabled) return;
  closeOnePosition(row);
}

function closeOnePosition(row) {
  const qty = positionQtyString(row.qty);
  const avgPx = row.avg_px_str || '';
  if (positionCloseDisabled || !qty || !avgPx) return;
  if (row.symbol !== TRADE_SYMBOL) { setTradeStatus('只支持平 BTCUSDT 的持仓', 'warn'); return; }
  lockTradeButton(positionLockKey(row));
  sendTradeSignal('close_position', { side: row.side, qty, avgPx }); // liq_px not sent: it floats in cross margin and makes the receiver miss the card (receiver advice, v1.3)
}

function paintTradePanelMode() {
  $('trade-body').dataset.panel = tradePanelMode;
  for (const btn of document.querySelectorAll('#trade-panel .trade-panel-tab')) {
    btn.classList.toggle('active', btn.dataset.panel === tradePanelMode);
  }
  const line = $('trade-balance-line');
  const full = tradeBalance ? ratioQty(tradeBalance.bal, 'full') : '';
  const half = tradeBalance ? ratioQty(tradeBalance.bal, 'half') : '';
  const third = tradeBalance ? ratioQty(tradeBalance.bal, 'third') : '';
  const fifth = tradeBalance ? ratioQty(tradeBalance.bal, 'fifth') : '';
  $('trade-fifth').textContent = fifth ? `1/5 ${fifth}` : '1/5';
  $('trade-third').textContent = third ? `1/3 ${third}` : '1/3';
  $('trade-full').textContent = full ? `全量 ${full}` : '全量';
  $('trade-half').textContent = half ? `半量 ${half}` : '半量';
  if (!tradeBalance || tradeBalance.bal == null) {
    const waiting = '总资金读取中…';
    line.title = waiting;
    line.setAttribute('aria-label', waiting);
    line.textContent = 'i';
    line.className = 'trade-balance-tip ratio-only';
    return;
  }
  const over = full && validateTradeQty(full, tradeMaxQty).reason === 'qty_over_limit';
  // Owner's call (2026-11-24): the 3-line balance note ate the trade panel's height, so it lives in the tooltip only;
  // the icon itself stays a fixed 16 px and turns into a ！ when 全量 exceeds the single-order cap.
  const tip = `总资金 ${tradeBalance.bal} U（不含浮动盈亏）每 100U = 0.01 BTC，向下取整${over ? `；全量 ${full} 超过单笔上限 ${tradeMaxQty}，需先调高上限` : ''}`;
  line.title = tip;
  line.setAttribute('aria-label', tip);
  line.textContent = over ? '!' : 'i';
  line.className = `trade-balance-tip ratio-only${over ? ' bad' : ''}`;
}

/** Resolves to `{ balance, error }`; a failed read keeps the last balance (the ratio buttons never use a stale one). */
async function loadTradeBalance() {
  if (!tokenOf()) return { balance: null, error: '还没登录 Jesse' };
  if (tradeConfigured !== true) return { balance: null, error: '下单接口还没连上' };
  const result = await fetchTradeBalance();
  if (result.balance) tradeBalance = result.balance;
  paintTradePanel();
  return result;
}

async function applyRatio(mode) {
  tradeBalance = null; // never size an order from a balance older than this click
  paintTradePanel();
  const result = await loadTradeBalance();
  const qty = result.balance ? ratioQty(result.balance.bal, mode) : '';
  if (!qty) {
    setTradeStatus(ratioFailureText(result, mode), 'error');
    return;
  }
  $('trade-qty').value = qty;
  updateTradeQty(qty);
}

function syncTradeBalancePolling() {
  if (tradeBalanceTimer) clearInterval(tradeBalanceTimer);
  tradeBalanceTimer = setInterval(() => { if (tradePanelMode === 'ratio' && !document.hidden) loadTradeBalance(); }, TRADE_BALANCE_POLL_MS);
}

/** Contract v1.2: why 做多/做空 (or 全平) is dimmed, plus a ✓/✗ row per Deepcoin-page setting (receiver's data only). */
function paintTradeGate(btnStates) {
  const gateEl = $('trade-gate');
  const listEl = $('trade-checks');
  if (!gateEl || !listEl) return;
  const parts = [];
  if (btnStates.openReasons.length) parts.push(`做多/做空不可点：${btnStates.openReasons.join('；')}`);
  if (btnStates.closeReasons.length) parts.push(`全平不可点：${btnStates.closeReasons.join('；')}`);
  gateEl.textContent = parts.join('　');
  const gate = evaluateTradeGate({ health: tradeHealth, uiQty: tradeQty });
  listEl.textContent = '';
  if (!tradeHealth?.page_state) return;
  for (const row of gate.checks) {
    const li = document.createElement('li');
    li.className = row.ok ? 'ok' : 'bad';
    const mk = document.createElement('span');
    mk.className = 'mk';
    mk.textContent = row.ok ? '✓' : '✗';
    const tx = document.createElement('span');
    tx.className = 'tx';
    tx.textContent = row.ok ? `${row.label} ${row.actual}` : `${row.label} ${row.actual}（应为 ${row.expect}）`;
    li.append(mk, tx);
    listEl.append(li);
  }
}

// A conditional open writes its own quantity into the Deepcoin page's quantity box (the receiver fills it before
// clicking), so afterwards that box differs from this page's and 做多/做空 go dim ("页面数量 ≠ 看盘页"). Once the
// order has finished, send this page's quantity again; the receiver keeps only the newest set_qty.
function resyncPageQty() {
  const v = validateTradeQty(tradeQty, tradeMaxQty);
  if (v.valid) sendQtyDebounced.call(v.qtyStr);
}

const sendQtyDebounced = createDebouncer(qtyStr => {
  sendTradeSignal('set_qty', { qty: qtyStr });
}, TRADE_DEBOUNCE_MS);

function lockTradeButton(key) {
  tradeLocks[key] = Date.now() + TRADE_LOCK_MS;
  paintTradePanel();
  setTimeout(() => {
    delete tradeLocks[key];
    paintTradePanel();
  }, TRADE_LOCK_MS + 20);
}

function startUnknownStatusPolling(signalId, dryRun) {
  if (!signalId || tradeUnknownPollers.has(signalId)) return;
  let attempts = 0;
  const timer = setInterval(async () => {
    attempts += 1;
    if (attempts > 30 || !tokenOf()) {
      clearInterval(timer);
      tradeUnknownPollers.delete(signalId);
      return;
    }
    try {
      const res = await post(TRADE_ENDPOINTS.status, { id: signalId });
      if (res?.configured === false) {
        clearInterval(timer);
        tradeUnknownPollers.delete(signalId);
        return;
      }
      const st = res?.status;
      if (st && st !== 'unknown') {
        settleSignalBanner(signalId, st, res?.detail || res?.reason || '');
        if (tradeActiveSignalId === signalId) {
          const tone = st === 'done' ? 'ok' : (st === 'failed' || st === 'rejected' || st === 'expired' ? 'error' : '');
          setTradeStatus(formatTradeStatusText(st, res?.detail || res?.reason || '', { dryRun }), tone);
        }
        if (st === 'done' || st === 'failed' || st === 'expired' || st === 'cancelled' || st === 'rejected') {
          removePendingSignal(sessionStorage, signalId);
          clearInterval(timer);
          tradeUnknownPollers.delete(signalId);
          if (st === 'done') loadPositions({ fresh: true });
        }
      }
    } catch { /* keep polling until resolved or max attempts */ }
  }, 2000);
  tradeUnknownPollers.set(signalId, timer);
}

async function reconcilePendingSignals() {
  if (!tokenOf() || tradeConfigured !== true) return;
  const pending = loadPendingSignals(sessionStorage);
  for (const item of pending) {
    try {
      const res = await post(TRADE_ENDPOINTS.status, { id: item.id });
      const st = res?.status;
      if (st === 'done' || st === 'failed' || st === 'expired' || st === 'cancelled' || st === 'rejected') {
        removePendingSignal(sessionStorage, item.id);
        settleSignalBanner(item.id, st, res?.detail || res?.reason || '');
        if (tradeActiveSignalId === item.id) {
          setTradeStatus(formatTradeStatusText(st, res?.detail || res?.reason || ''), st === 'done' ? 'ok' : 'error');
        }
        if (st === 'done') loadPositions({ fresh: true });
      } else if (st === 'unknown' || st === 'queued' || st === 'running') {
        startUnknownStatusPolling(item.id, !tradeLiveMode);
      }
    } catch { /* retry on next health/reconnect */ }
  }
}

async function sendTradeSignal(type, { side, qty, maxQty, avgPx, liqPx } = {}) {
  if (!tokenOf() || tradeConfigured !== true) return;
  const id = nextTradeId();
  const seq = ++tradeSeq;
  const dryRun = !tradeLiveMode;
  const clickedMs = Date.now() + tradeClockOffsetMs;
  const ttlMs = TRADE_TTL_MS[type] ?? 3000;
  const body = buildIntentBody({
    type,
    id,
    seq,
    clickedMs,
    symbol: TRADE_SYMBOL,
    side,
    qty,
    maxQty,
    refPrice: type === 'open' ? currentRefPrice() : undefined,
    maxPositions: type === 'open' ? tradeMaxPos : undefined,
    avgPx,
    liqPx,
    dryRun,
  });

  const trackStatus = type === 'open' || type === 'close_all' || type === 'close_position';
  if (trackStatus) {
    tradeActiveSignalId = id;
    savePendingSignal(sessionStorage, { id, type, ts: clickedMs, ttl_ms: ttlMs });
    setTradeStatus(formatTradeStatusText('sent', '', { dryRun }));
  }

  let res = null;
  while (true) {
    try {
      res = await post(TRADE_ENDPOINTS.intent, body);
      break;
    } catch {
      const elapsed = (Date.now() + tradeClockOffsetMs) - clickedMs;
      if (elapsed < ttlMs) {
        await new Promise(r => setTimeout(r, 250));
        continue;
      }
      if (trackStatus) {
        setTradeStatus('状态未知，正在查询', 'warn');
        startUnknownStatusPolling(id, dryRun);
      }
      return;
    }
  }

  if (res?.configured === false) {
    tradeConfigured = false;
    paintTradePanel();
    return;
  }

  if (type === 'set_limit' && !res?.ok) {
    tradeMaxQtyPendingUntil = 0;
    const serverMax = res?.limits?.max_qty ?? res?.limits?.hard_max_qty;
    if (serverMax) {
      tradeMaxQty = String(serverMax);
      write(TRADE_KEYS.maxQty, tradeMaxQty);
      paintTradePanel();
    }
    setTradeStatus(formatTradeStatusText(res?.status || 'rejected', res?.reason || ''), 'error');
    return;
  }

  if (res?.status === 'unknown') {
    if (trackStatus) {
      setTradeStatus(formatTradeStatusText('unknown'), 'warn');
      startUnknownStatusPolling(id, dryRun);
    }
    return;
  }

  const receipt = effectiveReceiptState(res);
  if (!res?.ok || receipt.status === 'rejected') {
    if (trackStatus) removePendingSignal(sessionStorage, id);
    if (trackStatus || res?.reason) {
      if (String(receipt.reason || '').replace(/^rejected:/, '') === 'qty_over_limit') {
        // Stop guessing: take whatever cap the receiver reports (intent answer first, else the last health read).
        const serverMax = extractServerMaxQty(res) || extractServerMaxQty(tradeHealth);
        if (serverMax) {
          tradeMaxQtyPendingUntil = 0;
          tradeMaxQty = serverMax;
          write(TRADE_KEYS.maxQty, tradeMaxQty);
          paintTradePanel();
        }
        setTradeStatus(formatTradeStatusText(receipt.status || 'rejected', receipt.reason, { dryRun, maxQty: serverMax || tradeMaxQty }), 'error');
      } else {
        setTradeStatus(formatTradeStatusText(receipt.status || 'rejected', receipt.reason, { dryRun }), 'error');
      }
    }
    return;
  }

  if (trackStatus) {
    setTradeStatus(formatTradeStatusText(receipt.status || 'queued', '', { dryRun }));
    showSignalBanner(id, signalActionLabel(type, { side, qty }));
    positionsBurst.start();
  }
}

async function syncTradeEventsLoop() {
  if (tradeEventsRunning || !tokenOf() || tradeConfigured !== true || document.hidden) return;
  tradeEventsRunning = true;
  try {
    while (tokenOf() && tradeConfigured === true && !document.hidden) {
      try {
        const res = await post(TRADE_ENDPOINTS.events, { since: tradeLastEid, wait: 20 });
        if (res?.configured === false) {
          tradeConfigured = false;
          paintTradePanel();
          break;
        }
        if (Number.isFinite(Number(res?.last_eid)) && Number(res.last_eid) > tradeLastEid) {
          tradeLastEid = Number(res.last_eid);
        }
        const events = Array.isArray(res?.events) ? res.events : [];
        for (const ev of events) {
          if (Number.isFinite(Number(ev?.eid)) && Number(ev.eid) > tradeLastEid) {
            tradeLastEid = Number(ev.eid);
          }
          const st = ev?.status;
          settleSignalBanner(ev?.id, st, ev?.detail);
          if (ev?.id === tradeActiveSignalId) {
            const tone = st === 'done' ? 'ok' : (st === 'failed' || st === 'expired' || st === 'cancelled' ? 'error' : '');
            setTradeStatus(formatTradeStatusText(st, ev?.detail || '', { dryRun: !tradeLiveMode }), tone);
          }
          if (st === 'done' || st === 'failed' || st === 'expired' || st === 'cancelled') {
            removePendingSignal(sessionStorage, ev?.id);
            if (st === 'done') loadPositions({ fresh: true });
          }
        }
        if (res?.offline) await new Promise(r => setTimeout(r, 2000));
      } catch {
        await new Promise(r => setTimeout(r, 2000));
      }
    }
  } finally {
    tradeEventsRunning = false;
  }
}

async function loadTradeHealth() {
  if (!tokenOf()) {
    tradeConfigured = null;
    paintTradePanel();
    return;
  }
  if (document.hidden || tradeHealthBusy) return;
  tradeHealthBusy = true;
  const sendMs = Date.now();
  try {
    const res = await post(TRADE_ENDPOINTS.health, {});
    const recvMs = Date.now();
    const clientRtt = recvMs - sendMs;
    if (res?.configured === false) {
      tradeConfigured = false;
      tradeHealth = null;
      tradeRttMs = null;
      tradeConsecutiveFailures = 0;
      paintTradePanel();
      return;
    }
    const wasConfigured = tradeConfigured === true;
    tradeConfigured = true;
    tradeHealth = res;
    tradeRttMs = clientRtt;
    if (res?.ok === false && res?.reason === 'offline') {
      tradeConsecutiveFailures += 1;
    } else {
      tradeConsecutiveFailures = 0;
    }
    if (Number.isFinite(Number(res?.server_ms)) && (tradeLastClockSyncAt === 0 || recvMs - tradeLastClockSyncAt >= TRADE_CLOCK_SYNC_MS)) {
      tradeClockOffsetMs = calcClockOffset({ serverMs: res.server_ms, clientRecvMs: recvMs, rttMs: clientRtt });
      tradeLastClockSyncAt = recvMs;
    }
    // The receiver resets its cap to the default on restart, so the box follows the receiver unless the owner is typing
    // or a `set_limit` just went out.
    const synced = syncServerMaxQty({
      currentMaxQty: tradeMaxQty,
      health: res,
      now: recvMs,
      pendingUntil: tradeMaxQtyPendingUntil,
      isEditing: document.activeElement === $('trade-max-qty'),
    });
    if (synced.clearPending) tradeMaxQtyPendingUntil = 0;
    if (synced.changed) {
      tradeMaxQty = synced.maxQty;
      write(TRADE_KEYS.maxQty, tradeMaxQty);
    }
    paintTradePanel();
    if (!wasConfigured) {
      reconcilePendingSignals();
      syncTradeEventsLoop();
    }
  } catch {
    tradeConsecutiveFailures += 1;
    tradeRttMs = Date.now() - sendMs;
    paintTradePanel();
  } finally {
    tradeHealthBusy = false;
  }
}

function syncTradeHealthPolling() {
  if (tradeHealthTimer) clearInterval(tradeHealthTimer);
  tradeHealthTimer = setInterval(() => loadTradeHealth(), TRADE_HEALTH_POLL_MS);
  syncTradeBalancePolling();
}

function bindTradePanel() {
  const barPanel = $('trade-panel');
  const expandBtn = $('trade-expand');
  const handle = $('trade-handle');
  const setExpanded = open => {
    barPanel.classList.toggle('expanded', open);
    expandBtn.textContent = open ? '收起 ▾' : '详情 ▴';
    expandBtn.setAttribute('aria-expanded', String(open));
    handle?.setAttribute('aria-expanded', String(open));
  };
  expandBtn.onclick = () => setExpanded(!barPanel.classList.contains('expanded'));
  // The bar's height is the chart's bottom edge: hidden or not fixed (desktop) it takes no room at all.
  const measureBarHeight = () => (barPanel.hidden || getComputedStyle(barPanel).position !== 'fixed'
    ? 0
    : Math.ceil(barPanel.getBoundingClientRect().height));
  const resizeCharts = () => {
    for (const panel of panels) panel.chart?.resize(panel.host.clientWidth, mainChartHeight(panel));
  };
  // Phone (T-mobile-trade-collapse): 收起 ▾ folds the bar to a ~36 px strip (mode badge, 汇总, health dot, 下单 ▴), and the
  // ~150 px it gives back go straight into the K-line chart. The choice survives a reload in its own localStorage key.
  const collapseBtn = $('trade-collapse');
  let tradeBarCollapsed = read(TRADE_COLLAPSED_KEY) === '1';
  const setTradeCollapsed = collapsed => {
    tradeBarCollapsed = Boolean(collapsed);
    barPanel.classList.toggle('collapsed', tradeBarCollapsed);
    // The details only make sense inside the open bar, so folding the bar folds them too.
    if (tradeBarCollapsed && barPanel.classList.contains('expanded')) setExpanded(false);
    if (collapseBtn) {
      collapseBtn.textContent = tradeBarCollapsed ? '下单 ▴' : '收起 ▾';
      collapseBtn.setAttribute('aria-expanded', String(!tradeBarCollapsed));
      collapseBtn.setAttribute('aria-label', tradeBarCollapsed ? '展开下单面板' : '收起下单面板');
    }
    write(TRADE_COLLAPSED_KEY, tradeBarCollapsed ? '1' : '0');
    // The new class is styled, not laid out, until the next frame: measure then, and let the charts redraw at that size
    // (the ResizeObserver cannot be relied on for the chart hosts — the phone chart height is a calc() of --trade-bar-h).
    requestAnimationFrame(() => {
      document.documentElement.style.setProperty('--trade-bar-h', `${measureBarHeight()}px`);
      requestAnimationFrame(resizeCharts);
    });
  };
  if (collapseBtn) {
    collapseBtn.onclick = () => setTradeCollapsed(!tradeBarCollapsed);
    setTradeCollapsed(tradeBarCollapsed);
  }
  // Phone: drag the little bar above the quantity up (down) to open (close) the quantity settings; a plain tap toggles too.
  if (handle) {
    let startY = null;
    handle.addEventListener('pointerdown', event => { startY = event.clientY; handle.setPointerCapture?.(event.pointerId); });
    handle.addEventListener('pointermove', event => {
      if (startY === null) return;
      const dy = event.clientY - startY;
      if (Math.abs(dy) < 18) return; // below this it is still a tap
      setExpanded(dy < 0);
      startY = null;
    });
    handle.addEventListener('pointerup', () => {
      if (startY !== null) setExpanded(!barPanel.classList.contains('expanded'));
      startY = null;
    });
    handle.addEventListener('pointercancel', () => { startY = null; });
  }
  const modeBtn = $('pnl-mode');
  if (modeBtn) {
    modeBtn.onclick = () => {
      pnlMode = pnlMode === 'diff' ? 'usdt' : 'diff';
      write(PNL_MODE_KEY, pnlMode);
      paintPositions();
    };
  }
  // Phone: the 汇总 row shows / hides the position details (the positions card floats above the bar).
  const summaryBtn = $('trade-summary');
  if (summaryBtn) {
    summaryBtn.onclick = () => {
      const open = document.body.classList.toggle('pos-open');
      if (open) { closeMobileDrawers(); setCondListOpen(false); }
      summaryBtn.setAttribute('aria-expanded', String(open));
    };
  }
  // Phone bottom bar: tell the page how tall it is so the last chart is not hidden behind it.
  if (typeof ResizeObserver === 'function') {
    let lastBarHeight = null;
    new ResizeObserver(() => {
      const h = measureBarHeight();
      document.documentElement.style.setProperty('--trade-bar-h', `${h}px`);
      // Only a real height change (fold / unfold, wrapping) needs the charts redrawn; a repaint does not.
      if (h === lastBarHeight) return;
      lastBarHeight = h;
      requestAnimationFrame(resizeCharts);
    }).observe(barPanel);
  }
  const liveSwitch = $('trade-live-switch');
  if (liveSwitch) {
    liveSwitch.checked = false; // Always OFF on page load
    liveSwitch.onchange = () => {
      tradeLiveMode = Boolean(liveSwitch.checked);
      paintTradePanel();
      paintCondMode();
    };
  }
  const updateQty = updateTradeQty = nextVal => {
    tradeQty = String(nextVal);
    const v = validateTradeQty(tradeQty, tradeMaxQty);
    if (v.valid) {
      write(TRADE_KEYS.qty, v.qtyStr);
      sendQtyDebounced.call(v.qtyStr);
      // A previous over-limit complaint is about a quantity that just became valid; clear it instead of leaving a stale
      // red line under a now-accepted quantity.
      if (String($('trade-status')?.textContent || '').includes('超过当前单笔上限')) setTradeStatus('');
    } else {
      sendQtyDebounced.cancel();
      if (v.reason === 'qty_over_limit') {
        setTradeStatus(`数量 ${v.qtyStr} 超过当前单笔上限 ${tradeMaxQty} BTC，未同步到下单器，请先调高单笔上限`, 'error');
      }
    }
    paintTradePanel();
  };
  for (const tab of document.querySelectorAll('#trade-panel .trade-panel-tab')) {
    tab.onclick = () => {
      tradePanelMode = tab.dataset.panel === 'ratio' ? 'ratio' : 'standard';
      try { localStorage.setItem(TRADE_PANEL_KEY, tradePanelMode); } catch { /* per-viewer convenience only */ }
      paintTradePanel();
      if (tradePanelMode === 'ratio') loadTradeBalance();
    };
  }
  $('trade-fifth').onclick = () => applyRatio('fifth');
  $('trade-third').onclick = () => applyRatio('third');
  $('trade-half').onclick = () => applyRatio('half');
  $('trade-full').onclick = () => applyRatio('full');
  // MT5-style quick steps: −0.1 −0.01 [qty] +0.01 +0.1
  document.querySelectorAll('#trade-panel .trade-step-btn[data-step]').forEach(btn => {
    btn.onclick = () => {
      const delta = Number(btn.dataset.step);
      const next = stepQty(tradeQty, delta > 0 ? 1 : -1, { step: String(Math.abs(delta)) });
      $('trade-qty').value = next;
      updateQty(next);
    };
  });
  $('trade-qty').oninput = () => updateQty($('trade-qty').value);
  $('trade-max-qty').onchange = () => {
    const raw = $('trade-max-qty').value.trim();
    const v = validateTradeQty(raw, raw);
    if (!v.valid || !v.maxQtyStr) {
      $('trade-max-qty').classList.add('invalid');
      setTradeStatus('单笔上限格式无效', 'error');
      return;
    }
    $('trade-max-qty').classList.remove('invalid');
    tradeMaxQty = v.maxQtyStr;
    write(TRADE_KEYS.maxQty, tradeMaxQty);
    paintTradePanel();
    // Give the receiver this long to apply the new cap before health polling is allowed to overwrite the box again.
    tradeMaxQtyPendingUntil = Date.now() + TRADE_LIMIT_SYNC_GRACE_MS;
    sendTradeSignal('set_limit', { maxQty: tradeMaxQty });
  };
  $('trade-max-pos').onchange = () => {
    const v = parseMaxPositions($('trade-max-pos').value);
    $('trade-max-pos').classList.toggle('invalid', !v.valid);
    if (!v.valid) { setTradeStatus('同币种最多持仓数要填 1–99 的整数，留空表示不限', 'error'); return; }
    tradeMaxPos = v.value;
    write(TRADE_KEYS.maxPos, tradeMaxPos === null ? '' : String(tradeMaxPos));
    paintTradePanel();
  };
  $('trade-long').onclick = () => {
    const v = validateTradeQty(tradeQty, tradeMaxQty);
    if (!v.valid) return;
    lockTradeButton('long');
    sendTradeSignal('open', { side: 'long', qty: v.qtyStr });
  };
  $('trade-short').onclick = () => {
    const v = validateTradeQty(tradeQty, tradeMaxQty);
    if (!v.valid) return;
    lockTradeButton('short');
    sendTradeSignal('open', { side: 'short', qty: v.qtyStr });
  };
  $('trade-close-all').onclick = () => {
    lockTradeButton('close_all');
    sendTradeSignal('close_all');
  };
  // 平最新仓 (also Shift+A): closes straight away, no confirm.
  $('close-newest').onclick = closeNewestPosition;
  // Shift+Q / W / E = the 全平 / 做多 / 做空 buttons, with exactly the button's own gates (a dimmed or locked button
  // ignores the key), plus the owner's rule: only while this page is the focused, visible window AND 「实盘下单」 is on.
  const SHORTCUT_BUTTONS = { close_all: 'trade-close-all', long: 'trade-long', short: 'trade-short', fifth: 'trade-fifth', third: 'trade-third', half: 'trade-half', full: 'trade-full' };
  document.addEventListener('keydown', event => {
    const action = tradeShortcutAction(event);
    if (!action) return;
    if (action === 'close_newest') {
      // Presses the button (no confirm dialog by the owner's rule).
      const newestBtn = $('close-newest');
      if (!newestBtn || !document.hasFocus() || document.visibilityState !== 'visible') return;
      event.preventDefault();
      if (newestBtn.disabled) { setTradeStatus(newestBtn.title || '平最新仓暂不可用', 'warn'); return; }
      newestBtn.click();
      return;
    }
    const button = $(SHORTCUT_BUTTONS[action]);
    if (!button || button.disabled || $('trade-panel').hidden) return;
    if (!document.hasFocus() || document.visibilityState !== 'visible') return;
    event.preventDefault();
    // 1/5量 / 1/3量 / 半量 / 全量 only fill in the quantity, they place nothing, so they work with 「实盘下单」 off too.
    if (action === 'fifth' || action === 'third' || action === 'half' || action === 'full') { button.click(); return; }
    if (!tradeLiveMode) {
      setTradeStatus('快捷键只在「实盘下单」打开时有效', 'warn');
      return;
    }
    button.click();
  });
}

function applyTheme() {
  const resolved = resolvedTheme();
  document.documentElement.dataset.theme = resolved;
  const btn = $('m-theme');
  if (btn) {
    const meta = THEME_META[themeMode] ?? THEME_META.light;
    btn.textContent = `${meta.icon} ${meta.label}`;
    btn.title = `主题：${meta.label}（点击切换：浅色 → 深色 → 跟随系统）`;
    btn.setAttribute('aria-label', `主题：${meta.label}`);
  }
  const chartOpts = chartThemeOptions(resolved);
  const priceColor = livePriceColor(resolved);
  for (const panel of panels) {
    if (panel.empty || !panel.chart) continue;
    panel.chart.applyOptions(chartOpts);
    for (const item of panel.oi?.values() ?? []) { try { item.chart.applyOptions(chartOpts); } catch { /* chart rebuilt */ } }
    if (panel.livePriceLine) panel.livePriceLine.applyOptions({ color: priceColor });
    if (panel.countdownPrimitive) {
      panel.countdownPrimitive.color = priceColor;
      panel.countdownPrimitive.tick();
    }
  }
}

function bindThemeToggle() {
  const btn = $('m-theme');
  if (btn) {
    btn.onclick = () => {
      themeMode = nextTheme(themeMode);
      write(MARKET_KEYS.theme, themeMode);
      applyTheme();
    };
  }
  const onSystemChange = () => { if (themeMode === 'system') applyTheme(); };
  systemDarkQuery?.addEventListener?.('change', onSystemChange);
}

function start() {
  applyTheme();
  bindThemeToggle();
  paintClock();
  setInterval(paintClock, 1000);
  setInterval(() => { if (!document.hidden) for (const panel of panels) panel.countdownPrimitive?.tick(); }, 1000);
  paintSource(); paintTimeframes(); paintDayBoundary(); paintHeight(); paintWatchlist(); paintAside(); paintAsideCollapsed(); paintFillsToggle();
  // Crossing the 700 px breakpoint (a rotated phone, a resized window) rebuilds what the screen draws: the strip turns
  // from pills into the desktop checkboxes (or back) and the charts follow the matching timeframe list.
  mobileQuery?.addEventListener?.('change', () => { paintTimeframes(); render(); });
  // Main-chart types plus the two open-interest indicators (sub-charts under the candles; see syncOi).
  const mainTypes = Object.keys(INDICATORS).filter(type => INDICATORS[type].pane === 'main' || INDICATORS[type].external);
  mountIndicatorEditor(preferences, { storageKey: MARKET_STORAGE_KEY, types: mainTypes, changed: refreshIndicators });
  $('open-settings').onclick = () => {
    const open = !$('display-settings').open;
    $('display-settings').open = open;
    if (open) closeMobileDrawers();
  };
  // The drawer closes from inside too (✕ 关闭), on a tap outside it and on Escape: on a phone the 说明 button folds away
  // with the ⚙ toolbar as soon as the drawer opens, and the open state survives a reload, so it would otherwise stick.
  $('notice-close').onclick = () => setNoticeOpen(false);
  document.addEventListener('click', event => {
    if ($('market-notice').hidden) return;
    if (event.target.closest?.('#market-notice, #notice-toggle')) return;
    setNoticeOpen(false);
  });
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || $('market-notice').hidden) return;
    event.preventDefault();
    setNoticeOpen(false);
  });
  $('display-settings').ontoggle = () => $('open-settings').setAttribute('aria-expanded', String($('display-settings').open));
  paintNotice();
  $('nav-toggle').onclick = () => setNavMenuOpen($('nav-menu').hidden);
  $('page-shot').onclick = pageSnapshot;
  // A click on the toggle itself is handled above; any other click closes an open menu. The links inside keep this
  // listener too (the navigation happens anyway).
  document.addEventListener('click', event => {
    if (event.target.closest?.('#nav-toggle')) return;
    if ($('nav-menu').hidden) return;
    setNavMenuOpen(false);
  });
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    if ($('nav-menu').hidden) return;
    event.preventDefault();
    setNavMenuOpen(false);
  });
  $('notice-toggle').onclick = () => {
    const open = $('market-notice').hidden;
    setNoticeOpen(open);
    if (open) closeMobileDrawers();
  };
  // 手机端 (T-mobile-layout): the pill opens 自选, ⚙ opens the toolbar; both close on a tap on the charts or on Escape.
  $('m-mobile-sym').onclick = () => toggleMobileDrawer('watch');
  $('m-mobile-tools').onclick = () => toggleMobileDrawer('controls');
  document.addEventListener('click', event => {
    if (!mobileDrawerOpen()) return;
    if (event.target.closest?.('#m-mobile-sym, #m-mobile-tools, #market-aside, #m-form')) return;
    // Only a tap on the page body (the charts / the review column) counts as "outside"; a button in the bottom bar keeps
    // the drawer open so the owner can pick an instrument and then trade it.
    if (event.target.closest?.('main, .review')) closeMobileDrawers();
  });
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || !mobileDrawerOpen()) return;
    closeMobileDrawers();
  });
  watchTopbarHeight();
  buildBookPicker();
  loadBooks();
  $('aside-toggle').onclick = () => setAsideCollapsed(!asideCollapsed);
  for (const button of document.querySelectorAll('.aside-tab')) {
    button.onclick = () => setAsideTab(button.dataset.tab);
  }
  $('product-search').oninput = () => {
    productQuery = $('product-search').value;
    productShown = PRODUCT_PAGE;
    paintProducts();
  };
  $('product-more').onclick = () => { productShown += PRODUCT_PAGE; paintProducts(); };
  $('note-search').oninput = () => { noteSearch = $('note-search').value; paintNoteList(); };
  // Esc closes an open note box even when the focus moved off its input (to a chart, or a button).
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    // The chart whose note box is open (noteTime is set while it is), if any.
    const panel = panels.find(item => item.noteTime !== null && item.noteTime !== undefined);
    if (!panel) return;
    event.preventDefault();
    closeBarNote(panel);
  });
  $('m-form').onsubmit = event => {
    event.preventDefault();
    openSelection(browseSource, browseMarket(), browseSource === YIELD_SOURCE ? $('m-yield').value : $('m-symbol').value);
  };
  $('m-add').onclick = () => {
    const nextSource = browseSource, nextMarket = browseMarket();
    const input = nextSource === YIELD_SOURCE ? $('m-yield').value : $('m-symbol').value;
    if (isYieldSource(nextSource) && !normalizeYieldSymbol(input)) {
      status('请先选一个美债品种。', true);
      return;
    }
    if (!isYieldSource(nextSource) && !symbolOf(nextSource, nextMarket, input)) {
      status(isUsEquitySource(nextSource)
        ? '请输入美股代码，例如 QQQ、NQ、NVDA、@ND.1。'
        : '请输入币种，例如 btc、BTC-USDT、BTC-USDT-SWAP。', true);
      return;
    }
    status('');
    addWatch(nextSource, nextMarket, input);
  };
  document.addEventListener('visibilitychange', onVisibility);
  window.addEventListener('pagehide', stopSignalFeedback);
  window.addEventListener('pagehide', () => { for (const stream of Object.values(oiStreams)) stream.stop?.(); });
  loadNotes();
  render();
  syncPolling(); syncTickerPolling(); syncBreakoutPolling();
  loadPositions(); syncPositionsPolling();
  bindTradePanel(); loadTradeHealth(); syncTradeHealthPolling();
  bindCondPanel(); bindCondQuickShortcut(); loadCondOrders(); syncCondWaitLoop();
}
start();
