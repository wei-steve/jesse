import test from 'node:test';
import assert from 'node:assert/strict';
import { OI_SOURCES, OI_MAX_PAGES, oiInstrument, oiBaseOf, oiPeriodFor, oiPeriodParam, oiHistoryUrl, parseOiHistory,
  parseOiLive, alignOiToBars, fetchOiHistory, openOkxOiStream, startBinanceOiPoll } from '../jesse/static/review/market-oi.mjs';

// Shapes copied from real responses (2026-11-28).
const binanceRows = [{ symbol: 'BTCUSDT', sumOpenInterest: '98773.375', sumOpenInterestValue: '1', timestamp: 1795881600000 },
  { symbol: 'BTCUSDT', sumOpenInterest: '98800.5', sumOpenInterestValue: '1', timestamp: 1795881900000 }];
const okxPayload = { code: '0', msg: '', data: [['1795881900000', '9880050', '98800.5', '9'], ['1795881600000', '9877337', '98773.375', '9']] };

test('sources list both venues with labels and periods', () => {
  assert.equal(OI_SOURCES.binance.label, 'Binance 持仓量');
  assert.equal(OI_SOURCES.okx.label, 'OKX 持仓量');
  assert.deepEqual(OI_SOURCES.okx.periods, [5, 15, 30, 60, 120, 240, 360, 720, 1440]);
});

test('instrument names and base coin', () => {
  assert.equal(oiInstrument('binance', 'BTC'), 'BTCUSDT');
  assert.equal(oiInstrument('okx', 'BTC'), 'BTC-USDT-SWAP');
  assert.equal(oiInstrument('okx', 'btc'), null);
  assert.equal(oiInstrument('okx', 'B'), null);
  assert.equal(oiBaseOf('binance', 'BTCUSDT'), 'BTC');
  assert.equal(oiBaseOf('okx', 'BTC-USDT'), 'BTC');
  assert.equal(oiBaseOf('deepcoin', 'BTC-USDT-SWAP'), 'BTC');
  assert.equal(oiBaseOf('us-yields', 'US10Y'), null);
  assert.equal(oiBaseOf('us-equities', 'AAPL'), null);
});

test('period choice divides the interval', () => {
  const cases = { 1: 5, 3: 5, 5: 5, 45: 15, 180: 60, 480: 240, 1440: 1440, 10080: 1440, 43200: 1440 };
  for (const [interval, period] of Object.entries(cases)) assert.equal(oiPeriodFor(Number(interval)), period, interval);
  assert.equal(oiPeriodParam('binance', 60), '1h');
  assert.equal(oiPeriodParam('okx', 60), '1H');
  assert.equal(oiPeriodParam('okx', 1440), '1D');
  assert.equal(oiPeriodParam('binance', 1440), '1d');
  assert.equal(oiPeriodParam('okx', 5), '5m');
  assert.equal(oiPeriodParam('okx', 720), '12H');
});

test('history urls', () => {
  assert.equal(oiHistoryUrl('binance', 'BTCUSDT', 5, {}),
    'https://fapi.binance.com/futures/data/openInterestHist?symbol=BTCUSDT&period=5m&limit=500');
  assert.match(oiHistoryUrl('binance', 'BTCUSDT', 60, { endMs: 9, startMs: 1 }), /period=1h&limit=500&startTime=1&endTime=9$/);
  assert.equal(oiHistoryUrl('okx', 'BTC-USDT-SWAP', 60, { endMs: 9 }),
    'https://www.okx.com/api/v5/rubik/stat/contracts/open-interest-history?instId=BTC-USDT-SWAP&period=1H&limit=100&end=9');
  assert.match(oiHistoryUrl('okx', 'BTC-USDT-SWAP', 5, { startMs: 1 }), /&begin=1$/);
});

test('history parsing: ascending, deduped, bad rows dropped, errors in Chinese', () => {
  assert.deepEqual(parseOiHistory('binance', [...binanceRows].reverse().concat([binanceRows[0], { timestamp: 1, sumOpenInterest: 'x' }])),
    [{ time: 1795881600, value: 98773.375 }, { time: 1795881900, value: 98800.5 }]);
  assert.deepEqual(parseOiHistory('okx', okxPayload),
    [{ time: 1795881600, value: 98773.375 }, { time: 1795881900, value: 98800.5 }]);
  assert.throws(() => parseOiHistory('okx', { code: '51000', msg: 'Parameter period error', data: [] }), /OKX 持仓量/);
  assert.throws(() => parseOiHistory('binance', { code: -1121, msg: 'Invalid symbol.' }), /Binance 持仓量/);
});

test('live parsing', () => {
  assert.deepEqual(parseOiLive('binance', { symbol: 'BTCUSDT', openInterest: '98762.337', time: 1795881601000 }),
    { time: 1795881601, value: 98762.337 });
  assert.equal(parseOiLive('binance', { code: -1 }), null);
  const push = { arg: { channel: 'open-interest', instId: 'BTC-USDT-SWAP' },
    data: [{ instId: 'BTC-USDT-SWAP', oi: '1', oiCcy: '98770.1', oiUsd: '1', ts: '1795881602000' }] };
  assert.deepEqual(parseOiLive('okx', push), { time: 1795881602, value: 98770.1 });
  assert.equal(parseOiLive('okx', { event: 'subscribe', arg: { channel: 'open-interest' } }), null);
});

test('alignment takes the snapshot at the bar close', () => {
  const bars = [{ time: 0 }, { time: 3600 }, { time: 7200 }, { time: 36000 }];
  const samples = [{ time: 3600, value: 1 }, { time: 7000, value: 2 }, { time: 7200, value: 3 }];
  // 1h bars, 1h period: bar 0 closes at 3600 (exact), bar 3600 at 7200 (exact), bar 7200 at 10800 -> last in (7200, 10800]
  // is none, so the newest earlier sample (7200) is within one period.
  assert.deepEqual(alignOiToBars(samples, bars, 60), [{ time: 0, value: 1 }, { time: 3600, value: 3 }, { time: 7200, value: 3 }, { time: 36000 }]);
  // Last sample inside the interval wins over the exact-less earlier one.
  assert.deepEqual(alignOiToBars([{ time: 100, value: 5 }, { time: 200, value: 6 }], [{ time: 0 }], 60), [{ time: 0, value: 6 }]);
  assert.deepEqual(alignOiToBars([], [{ time: 0 }], 5), [{ time: 0 }]);
});

test('history paging', async () => {
  // Binance pages ascend; each page is 3 rows older than the last.
  const urls = [];
  const pages = [[300, 400, 500], [100, 200, 250], []];
  const getJson = async url => {
    urls.push(url);
    return (pages.shift() ?? []).map(sec => ({ timestamp: sec * 1000, sumOpenInterest: String(sec) }));
  };
  const got = await fetchOiHistory('binance', 'BTCUSDT', 5, { fromMs: 0, toMs: 600000, getJson });
  assert.deepEqual(got.map(s => s.time), [100, 200, 250, 300, 400, 500]);
  assert.equal(urls.length, 3); // stopped on the empty page
  assert.match(urls[1], /endTime=299999$/);

  // Stops as soon as fromMs is covered.
  const covered = await fetchOiHistory('binance', 'BTCUSDT', 5, { fromMs: 350000, toMs: 600000,
    getJson: async () => [{ timestamp: 300000, sumOpenInterest: '1' }, { timestamp: 400000, sumOpenInterest: '2' }] });
  assert.equal(covered.length, 2);
});

test('OKX history pages descend with end cursor, duplicates merged, 20 page cap', async () => {
  let calls = 0, end = 10_000_000;
  const urls = [];
  const getJson = async url => {
    urls.push(url); calls++;
    const rows = [[String(end), '1', String(end), '1'], [String(end - 1000), '1', String(end - 1000), '1']];
    end -= 1000; // the next page repeats one row (overlap) to prove de-duplication
    return { code: '0', data: rows };
  };
  const got = await fetchOiHistory('okx', 'BTC-USDT-SWAP', 5, { fromMs: 0, toMs: 10_000_000, getJson });
  assert.equal(calls, OI_MAX_PAGES);
  assert.equal(new Set(got.map(s => s.time)).size, got.length);
  assert.ok(got.every((s, i) => i === 0 || got[i - 1].time < s.time));
  assert.match(urls[0], /end=10000000$/);
});

class FakeSocket {
  static all = [];
  constructor(url) { this.url = url; this.sent = []; this.closed = false; FakeSocket.all.push(this); }
  send(text) { this.sent.push(text); }
  close() { this.closed = true; this.onclose?.(); }
}

test('OKX stream subscribes, forwards values and stops', () => {
  FakeSocket.all = [];
  const values = [], states = [];
  const stop = openOkxOiStream('BTC-USDT-SWAP', { WebSocketImpl: FakeSocket, onValue: v => values.push(v), onState: s => states.push(s) });
  const socket = FakeSocket.all[0];
  assert.equal(socket.url, 'wss://ws.okx.com/ws/v5/public');
  socket.onopen();
  assert.deepEqual(JSON.parse(socket.sent[0]), { op: 'subscribe', args: [{ channel: 'open-interest', instId: 'BTC-USDT-SWAP' }] });
  socket.onmessage({ data: 'pong' });
  socket.onmessage({ data: JSON.stringify({ event: 'subscribe' }) });
  socket.onmessage({ data: JSON.stringify({ arg: { channel: 'open-interest', instId: 'BTC-USDT-SWAP' },
    data: [{ instId: 'BTC-USDT-SWAP', oiCcy: '98770.1', ts: '1795881602000' }] }) });
  assert.deepEqual(values, [{ time: 1795881602, value: 98770.1 }]);
  stop();
  assert.ok(socket.closed);
  assert.equal(FakeSocket.all.length, 1); // stop() must not reconnect
  assert.deepEqual(states, ['connected']);
});

test('Binance poll fetches, skips while hidden and stops', async () => {
  const urls = [], values = [];
  let hidden = false;
  const stop = startBinanceOiPoll('BTCUSDT', { everyMs: 10, isHidden: () => hidden, onValue: v => values.push(v),
    getJson: async url => { urls.push(url); return { openInterest: '5', time: 1000 }; } });
  await new Promise(resolve => setTimeout(resolve, 45));
  const visibleCalls = urls.length;
  assert.ok(visibleCalls >= 2);
  assert.match(urls[0], /fapi\/v1\/openInterest\?symbol=BTCUSDT$/);
  hidden = true;
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.ok(urls.length <= visibleCalls + 1);
  hidden = false;
  stop();
  const after = urls.length;
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(urls.length, after);
  assert.deepEqual(values[0], { time: 1, value: 5 });
});

// OKX's rubik history answers `429 / 50011 Too Many Requests` beyond about 5 requests per 2 s (2026-11-29): pages are
// paced, a rate-limited page is retried, and pages already read survive a later failure.
test('fetchOiHistory retries a rate-limited OKX page and keeps earlier pages when a later one fails', async () => {
  const { fetchOiHistory } = await import('../jesse/static/review/market-oi.mjs');
  const page = (startMs, n) => ({ code: '0', msg: '', data: Array.from({ length: n }, (_, i) =>
    [String(startMs - i * 300000), '1', String(100 + i), '1']) });
  const now = 1795900000000;
  let calls = 0;
  const sleeps = [];
  const getJson = async () => {
    calls++;
    if (calls === 1) throw new Error('HTTP 429');
    if (calls === 2) return page(now, 3);
    throw new Error('OKX 持仓量历史返回错误：boom');
  };
  const rows = await fetchOiHistory('okx', 'BTC-USDT-SWAP', 5, { fromMs: now - 86400000, toMs: now, getJson,
    sleep: async ms => { sleeps.push(ms); }, pace: task => task() });
  assert.equal(rows.length, 3);
  assert.deepEqual(sleeps, [2000]);
});

test('fetchOiHistory throws when the first page fails for good', async () => {
  const { fetchOiHistory } = await import('../jesse/static/review/market-oi.mjs');
  await assert.rejects(fetchOiHistory('okx', 'BTC-USDT-SWAP', 5, { fromMs: 0, toMs: 1795900000000,
    getJson: async () => { throw new Error('HTTP 429'); }, sleep: async () => {}, pace: task => task() }), /429/);
});

test('paceOkx runs OKX requests one at a time, OKX_HISTORY_GAP_MS apart', async () => {
  const { paceOkx } = await import('../jesse/static/review/market-oi.mjs');
  let clock = Date.now() + 60000; // past any real request an earlier test made through the shared queue
  const sleeps = [];
  const options = { now: () => clock, sleep: async ms => { sleeps.push(ms); clock += ms; }, gapMs: 500 };
  const order = [];
  await Promise.all([1, 2, 3].map(n => paceOkx(async () => { order.push(n); }, options)));
  assert.deepEqual(order, [1, 2, 3]);
  assert.equal(sleeps.length >= 2, true);
  assert.equal(sleeps.every(ms => ms <= 500), true);
});
