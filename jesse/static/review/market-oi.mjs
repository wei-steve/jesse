// Open interest (持仓量) of Binance and OKX perpetuals for the market page's optional sub-panes. Pure functions plus
// fetchers that never touch the DOM: `fetch`, `WebSocket` and the clock are injected so node tests can drive them.
import { BINANCE_SOURCE, OKX_SOURCE, DEEPCOIN_SOURCE, normalizeSymbol, instrumentName } from './market-sources.mjs?v=20261129c';

// Period lengths (minutes) both venues' history endpoints accept. Binance rejects 3m (returns []), OKX rejects 1m, so
// 5 minutes is the finest sample either venue keeps.
const PERIODS = [5, 15, 30, 60, 120, 240, 360, 720, 1440];

export const OI_SOURCES = {
  binance: { label: 'Binance 持仓量', periods: PERIODS },
  okx: { label: 'OKX 持仓量', periods: PERIODS },
};

// How many history pages one load may fetch. Binance pages hold 500 rows and OKX 100; 20 pages bound the work of a
// single request (OKX 5m reaches back only 3-4 days anyway) so a fast pan cannot hammer the exchange or the relay.
export const OI_MAX_PAGES = 20;
// Binance has no OI websocket, and its REST value changes every 2-5 s, so a 3 s poll tracks it closely at 1 call / 3 s.
export const BINANCE_POLL_MS = 3000;
// OKX closes a public connection that sent nothing for 30 s; a text `ping` every 25 s stays safely inside that.
export const OKX_PING_MS = 25000;
// Reconnect delays after consecutive drops: quick at first, then settling at 30 s so an outage is not a retry storm.
export const OKX_BACKOFF_MS = [1000, 2000, 5000, 10000, 30000];
// OKX public websocket on 443 (the 8443 endpoint is being retired by OKX).
export const OKX_WS_URL = 'wss://ws.okx.com/ws/v5/public';

const BASE_PATTERN = /^[A-Z0-9]{2,15}$/;

/** The venue's own contract name for a base coin (`BTC` -> `BTCUSDT` / `BTC-USDT-SWAP`), or null for a bad base. */
export function oiInstrument(venue, base) {
  if (!BASE_PATTERN.test(String(base ?? ''))) return null;
  if (venue === 'binance') return `${base}USDT`;
  if (venue === 'okx') return `${base}-USDT-SWAP`;
  return null;
}

/** The base coin of the page's current source + symbol, or null for sources with no crypto contract (CNBC...). */
export function oiBaseOf(source, symbol) {
  if (source !== BINANCE_SOURCE && source !== OKX_SOURCE && source !== DEEPCOIN_SOURCE) return null;
  const text = String(symbol ?? '').toUpperCase();
  const base = source === BINANCE_SOURCE ? instrumentName(source, normalizeSymbol(text) || text) : instrumentName(source, text);
  return BASE_PATTERN.test(base) ? base : null;
}

/** The largest supported period that is <= the chart interval and divides it (so one bar holds whole periods). */
export function oiPeriodFor(intervalMinutes) {
  const interval = Number(intervalMinutes);
  if (!(interval >= PERIODS[0])) return PERIODS[0];
  let best = PERIODS[0];
  for (const period of PERIODS) if (period <= interval && interval % period === 0) best = period;
  return best;
}

/** The `period` query value: Binance writes 5m..1h..1d, OKX 5m..1H..1D (upper case from the hour up). */
export function oiPeriodParam(venue, minutes) {
  if (minutes < 60) return `${minutes}m`;
  const unit = minutes >= 1440 ? 'd' : 'h';
  const count = minutes >= 1440 ? minutes / 1440 : minutes / 60;
  return `${count}${venue === 'okx' ? unit.toUpperCase() : unit}`;
}

/** Full URL of one history page: ending at endMs (and starting at startMs when given). */
export function oiHistoryUrl(venue, inst, minutes, { endMs = null, startMs = null } = {}) {
  const period = oiPeriodParam(venue, minutes);
  if (venue === 'binance') {
    let url = `https://fapi.binance.com/futures/data/openInterestHist?symbol=${inst}&period=${period}&limit=500`;
    if (startMs != null) url += `&startTime=${Math.floor(startMs)}`;
    if (endMs != null) url += `&endTime=${Math.floor(endMs)}`;
    return url;
  }
  let url = `https://www.okx.com/api/v5/rubik/stat/contracts/open-interest-history?instId=${inst}&period=${period}&limit=100`;
  if (endMs != null) url += `&end=${Math.floor(endMs)}`;
  if (startMs != null) url += `&begin=${Math.floor(startMs)}`;
  return url;
}

const sampleOf = (ms, value) => {
  const time = Math.floor(Number(ms) / 1000);
  const amount = Number(value);
  return Number.isFinite(time) && time > 0 && Number.isFinite(amount) && amount >= 0 && value !== '' && value != null
    ? { time, value: amount } : null;
};

/** Sorted by time ascending, one sample per time (the last one wins). */
function tidy(samples) {
  const byTime = new Map();
  for (const sample of samples) byTime.set(sample.time, sample);
  return [...byTime.values()].sort((a, b) => a.time - b.time);
}

/** One history page -> [{time (s), value (coins)}] ascending. Throws a Chinese Error when the payload is not OI data. */
export function parseOiHistory(venue, payload) {
  if (venue === 'binance') {
    if (!Array.isArray(payload)) throw new Error(`Binance 持仓量历史返回格式不对${payload?.msg ? `：${payload.msg}` : ''}`);
    return tidy(payload.map(row => sampleOf(row?.timestamp, row?.sumOpenInterest)).filter(Boolean));
  }
  if (payload?.code !== '0' || !Array.isArray(payload.data)) {
    throw new Error(`OKX 持仓量历史返回错误${payload?.msg ? `：${payload.msg}` : ''}`);
  }
  // Column 3 (index 2) is oiCcy, the open interest in coins; column 2 is contracts and would not match Binance.
  return tidy(payload.data.map(row => (Array.isArray(row) ? sampleOf(row[0], row[2]) : null)).filter(Boolean));
}

/** One live value: Binance's /fapi/v1/openInterest body or one OKX websocket push; null when it is not OI data. */
export function parseOiLive(venue, payload) {
  if (venue === 'binance') return sampleOf(payload?.time, payload?.openInterest);
  if (payload?.arg?.channel !== 'open-interest') return null;
  const row = payload.data?.[0];
  return sampleOf(row?.ts, row?.oiCcy);
}

/**
 * One point per bar. A bar opening at t takes the snapshot of its close, t + interval: the exact sample, else the
 * last one inside (t, t+interval], else the newest earlier one that is no more than one OI period old. Empty `{time}`
 * points keep the series aligned with the candles.
 */
export function alignOiToBars(samples, bars, intervalMinutes) {
  const span = intervalMinutes * 60;
  const reach = oiPeriodFor(intervalMinutes) * 60;
  const sorted = samples ?? [];
  let index = -1; // last sample with time <= bar end, advanced as bars ascend
  return (bars ?? []).map(bar => {
    const t = bar.time, end = t + span;
    while (index + 1 < sorted.length && sorted[index + 1].time <= end) index++;
    // Bars are normally ascending; step back if a caller passes them out of order.
    while (index >= 0 && sorted[index].time > end) index--;
    const sample = index >= 0 ? sorted[index] : null;
    return sample && (sample.time > t || end - sample.time <= reach) ? { time: t, value: sample.value } : { time: t };
  });
}

// OKX's open-interest history (rubik) allows about 5 requests per 2 seconds per IP (measured 2026-11-29: four panels
// paging at once got `429 / code 50011 Too Many Requests` and every band showed a failed history). Its requests
// therefore go one at a time, at least this far apart: 2 per second leaves room under the limit. Binance's history
// limit (about 1000 per 5 minutes) is never near, so it is not paced.
export const OKX_HISTORY_GAP_MS = 500;
// After a rate-limit answer: wait this long before the same page again, at most this many times, then give up for now
// (the page retries the whole history later, see OI_RETRY_MS in market.mjs).
export const OI_RATE_LIMIT_WAITS_MS = [2000, 4000];

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
let okxQueue = Promise.resolve();
let okxLastAt = 0;

/** Runs `task` after every earlier OKX history request, OKX_HISTORY_GAP_MS after the previous one started. */
export function paceOkx(task, { sleep = wait, now = () => Date.now(), gapMs = OKX_HISTORY_GAP_MS } = {}) {
  const run = okxQueue.then(async () => {
    const due = okxLastAt + gapMs - now();
    if (due > 0) await sleep(due);
    okxLastAt = now();
    return task();
  });
  okxQueue = run.catch(() => {}); // one failed request must not block the queue
  return run;
}

const isRateLimited = error => /Too Many Requests|50011|HTTP 429/i.test(String(error?.message ?? error));

/**
 * Samples from `toMs` back to `fromMs`, paging backwards (Binance `endTime`, OKX `end`) until the range is covered,
 * a page comes back empty, or OI_MAX_PAGES pages were read. `getJson(url)` is supplied by the caller.
 * OKX pages are paced (paceOkx) and a rate-limited page is retried after OI_RATE_LIMIT_WAITS_MS. When a later page
 * still fails, the pages already read are returned instead of thrown away (the caller pages on from their oldest
 * sample next time); only a failure of the very first page is thrown.
 */
export async function fetchOiHistory(venue, inst, minutes, { fromMs, toMs, getJson, sleep = wait, pace = null }) {
  const request = pace ?? (venue === 'okx' ? task => paceOkx(task, { sleep }) : task => task());
  const readPage = async url => {
    for (let attempt = 0; ; attempt++) {
      try {
        return parseOiHistory(venue, await request(() => getJson(url)));
      } catch (error) {
        if (!isRateLimited(error) || attempt >= OI_RATE_LIMIT_WAITS_MS.length) throw error;
        await sleep(OI_RATE_LIMIT_WAITS_MS[attempt]);
      }
    }
  };
  let all = [];
  let endMs = toMs ?? Date.now();
  for (let page = 0; page < OI_MAX_PAGES; page++) {
    let rows;
    try {
      rows = await readPage(oiHistoryUrl(venue, inst, minutes, { endMs }));
    } catch (error) {
      if (!all.length) throw error;
      break; // keep what was read; the next call continues from the oldest of it
    }
    if (!rows.length) break;
    all = all.concat(rows);
    const oldestMs = rows[0].time * 1000;
    if (fromMs != null && oldestMs <= fromMs) break;
    if (oldestMs >= endMs) break; // the venue ignored the cursor; stop instead of looping on the same page
    endMs = oldestMs - 1; // both venues treat the cursor as inclusive, so step one ms past the oldest row
  }
  return tidy(all);
}

/** Subscribes to OKX's open-interest channel; reconnects with OKX_BACKOFF_MS and pings every OKX_PING_MS. */
export function openOkxOiStream(inst, { onValue, onState, WebSocketImpl = globalThis.WebSocket } = {}) {
  let socket = null, stopped = false, attempt = 0, retry = null, heartbeat = null;
  const connect = () => {
    socket = new WebSocketImpl(OKX_WS_URL);
    socket.onopen = () => {
      onState?.('connected');
      socket.send(JSON.stringify({ op: 'subscribe', args: [{ channel: 'open-interest', instId: inst }] }));
      clearInterval(heartbeat);
      heartbeat = setInterval(() => { try { socket.send('ping'); } catch { /* closed; onclose reconnects */ } }, OKX_PING_MS);
    };
    socket.onmessage = event => {
      attempt = 0;
      if (event.data === 'pong') return;
      let message;
      try { message = JSON.parse(event.data); } catch { return; }
      const value = parseOiLive('okx', message);
      if (value && message.data[0].instId === inst) onValue?.(value);
    };
    socket.onclose = () => {
      clearInterval(heartbeat);
      if (stopped) return;
      onState?.('reconnecting');
      retry = setTimeout(connect, OKX_BACKOFF_MS[Math.min(attempt++, OKX_BACKOFF_MS.length - 1)]);
    };
    socket.onerror = () => { try { socket.close(); } catch { /* closing anyway */ } };
  };
  connect();
  return () => {
    stopped = true; clearTimeout(retry); clearInterval(heartbeat);
    try { socket?.close(); } catch { /* already closed */ }
  };
}

/** Polls Binance's openInterest every `everyMs` (skipping while the page is hidden). Returns stop(). */
export function startBinanceOiPoll(symbol, { onValue, onError, getJson, everyMs = BINANCE_POLL_MS, isHidden = () => false }) {
  let stopped = false, busy = false;
  const tick = async () => {
    if (stopped || busy || isHidden()) return;
    busy = true; // never overlap requests when one is slower than the interval
    try {
      const value = parseOiLive('binance', await getJson(`https://fapi.binance.com/fapi/v1/openInterest?symbol=${symbol}`));
      if (value && !stopped) onValue?.(value);
    } catch (error) {
      if (!stopped) onError?.(error);
    } finally { busy = false; }
  };
  const timer = setInterval(tick, everyMs);
  tick();
  return () => { stopped = true; clearInterval(timer); };
}

// How far back the legend's change figure looks: 1 hour, the span the owner reads the trend over.
export const OI_CHANGE_SECONDS = 3600;

/** `98,770` for big figures, two decimals below 1,000 (small coins), '' for a missing value. */
export function formatOiValue(value) {
  if (!Number.isFinite(value)) return '';
  return value.toLocaleString('en-US', { maximumFractionDigits: value >= 1000 ? 0 : 2 });
}

/**
 * Compact axis / crosshair text of a sub-chart: `98.77K`, `1.23M`, `2.10B`, two decimals below 1,000, '' for a missing
 * value. Magnitudes of one thousand and up are scaled so the fixed-width right axis never needs a long label.
 */
export function formatOiCompact(value) {
  if (!Number.isFinite(value)) return '';
  const abs = Math.abs(value);
  for (const [limit, suffix] of [[1e9, 'B'], [1e6, 'M'], [1e3, 'K']]) {
    if (abs >= limit) return `${(value / limit).toFixed(2)}${suffix}`;
  }
  return value.toFixed(2);
}

/**
 * Percent change of `value` (at `time`) against the newest sample at or before one hour earlier, or null when there
 * is none close enough. Samples are one OI period apart, so "close enough" is one period, but never more than the
 * hour itself: a 1D-period history has no sample that can honestly stand for "an hour ago".
 */
export function oiChangeSince(samples, time, value, periodMinutes, seconds = OI_CHANGE_SECONDS) {
  const reference = time - seconds;
  const tolerance = Math.min(periodMinutes * 60, seconds);
  let found = null;
  for (let i = (samples?.length ?? 0) - 1; i >= 0; i--) {
    if (samples[i].time <= reference) { found = samples[i]; break; }
  }
  if (!found || reference - found.time > tolerance || !(found.value > 0) || !Number.isFinite(value)) return null;
  return (value - found.value) / found.value * 100;
}
