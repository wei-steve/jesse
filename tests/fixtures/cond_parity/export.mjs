// Builds the "standard answers" for the Python port of the page's indicators (jesse/services/cond_indicators.py).
//
// Run `node tests/fixtures/cond_parity/export.mjs` after changing jesse/static/review/indicators.mjs: it rewrites
// inputs.json (deterministic pseudo-random candles) and expected.json (what the page's calculateIndicator / formingTail
// return for them). tests/review-cond-parity.test.mjs rebuilds both in memory and compares them with the committed
// files, so editing indicators.mjs without refreshing the fixtures (and the Python port) turns the node tests red.
//
// JSON.stringify writes every double with the shortest text that parses back to the same bits, so the files carry
// exact values and the Python side can compare them at full precision.
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { calculateIndicator, formingTail, tailBars } from '../../../jesse/static/review/indicators.mjs';
import { defaultMaLines } from '../../../jesse/static/review/settings.mjs';

const START = 1_700_000_000;

// mulberry32: a tiny seeded generator, so the inputs are identical on every machine and every run.
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// A log-price random walk. `gaps` lists bar indexes after which `skip` bars are missing (the page cuts a segment
// there); `flatBars` keeps the first N closes exactly equal so that BOLL's standard deviation is exactly 0.
function makeCandles({ seed, interval, count, start, drift, vol, gaps = [], skip = 3, flatBars = 0 }) {
  const next = rng(seed);
  const step = interval * 60;
  let price = start, time = Math.floor(START / step) * step;
  const out = [];
  for (let i = 0; i < count; i++) {
    const open = price;
    const close = i < flatBars ? start : open * Math.exp(drift + vol * (next() + next() + next() - 1.5) * 2);
    const high = Math.max(open, close) * (1 + next() * vol);
    const low = Math.min(open, close) * (1 - next() * vol);
    out.push([time, open, high, low, close, Math.round(next() * 5000) / 10]);
    price = close;
    time += step * (gaps.includes(i) ? 1 + skip : 1);
  }
  return out;
}

// `full: true` keeps every point of every line; the long set only keeps the last points (file size).
const DATASETS = [
  { name: 'flat-then-noise', interval: 15, full: true,
    spec: { seed: 11, interval: 15, count: 300, start: 100, drift: 0, vol: 0.0004, flatBars: 120 } },
  { name: 'steady-uptrend', interval: 5, full: true,
    spec: { seed: 22, interval: 5, count: 300, start: 60000, drift: 0.0006, vol: 0.0008 } },
  { name: 'wild-swings', interval: 1, full: true,
    spec: { seed: 33, interval: 1, count: 400, start: 93500.5, drift: -0.0001, vol: 0.006 } },
  { name: 'with-time-gaps', interval: 15, full: true,
    spec: { seed: 44, interval: 15, count: 300, start: 3200.25, drift: 0.0001, vol: 0.002, gaps: [60, 61, 150, 229], skip: 4 } },
  { name: 'shorter-than-a-period', interval: 15, full: true,
    spec: { seed: 55, interval: 15, count: 15, start: 2500, drift: 0, vol: 0.003 } },
  { name: 'long-4h', interval: 240, full: false,
    spec: { seed: 66, interval: 240, count: 1200, start: 28000, drift: 0.0002, vol: 0.012 } },
];

const maLines = enabled => defaultMaLines().map(line => ({ ...line, enabled: enabled(line.period) }));
const CONFIGS = [
  { name: 'MA group SMA default', config: { type: 'MAGROUP', mode: 'SMA', lines: defaultMaLines() } },
  { name: 'MA group SMA all 12 (with 200)', config: { type: 'MAGROUP', mode: 'SMA', lines: maLines(() => true) } },
  { name: 'MA group EMA default', config: { type: 'MAGROUP', mode: 'EMA', lines: defaultMaLines() } },
  { name: 'MA group EMA all 12 (with 200)', config: { type: 'MAGROUP', mode: 'EMA', lines: maLines(() => true) } },
  { name: 'SMA 20', config: { type: 'SMA', period: 20 } },
  { name: 'EMA 20', config: { type: 'EMA', period: 20 } },
  { name: 'EMA 200', config: { type: 'EMA', period: 200 } },
  { name: 'BOLL 20 x2', config: { type: 'BOLL', period: 20, deviation: 2 } },
  { name: 'BOLL 50 x2.5', config: { type: 'BOLL', period: 50, deviation: 2.5 } },
];

// Window size passed explicitly to formingTail in addition to the default tailBars(config).
const CUSTOM_WINDOW = 25;

const values = line => line.data.map(point => point.value ?? null);

// Bar indexes where the "last point while the bar forms" is recorded: the warm-up, every 17th bar, both sides of each
// time gap, and the last bars.
function tailPositions(candles, interval) {
  const picks = new Set([0, 1, 2, 3, candles.length - 1, candles.length - 2]);
  for (let i = 0; i < candles.length; i += 17) picks.add(i);
  for (let i = 1; i < candles.length; i++) {
    if (candles[i][0] !== candles[i - 1][0] + interval * 60) { picks.add(i - 1); picks.add(i); picks.add(i + 1); }
  }
  return [...picks].filter(i => i >= 0 && i < candles.length).sort((a, b) => a - b);
}

export function buildFixtures() {
  const inputs = { version: 1, datasets: [] };
  const expected = { version: 1, custom_window: CUSTOM_WINDOW, datasets: [] };
  for (const dataset of DATASETS) {
    const rows = makeCandles(dataset.spec);
    inputs.datasets.push({ name: dataset.name, interval: dataset.interval, candles: rows });
    const candles = rows.map(([time, open, high, low, close, volume]) => ({ time, open, high, low, close, volume }));
    const positions = tailPositions(rows, dataset.interval);
    const cases = CONFIGS.map(({ name, config }) => {
      const series = calculateIndicator(candles, config, dataset.interval).series.map(values);
      const tails = [];
      for (const bars of [null, CUSTOM_WINDOW]) {
        for (const index of (dataset.full ? positions : positions.slice(-6))) {
          const tail = formingTail(candles.slice(0, index), candles[index], config, dataset.interval, bars);
          tails.push({ index, bars, values: tail.map(({ point }) => point?.value ?? null) });
        }
      }
      return { name, config, tail_bars: tailBars(config),
        series: dataset.full ? series : null,
        series_last: series.map(line => line.slice(-5)), tails };
    });
    expected.datasets.push({ name: dataset.name, interval: dataset.interval, count: rows.length, cases });
  }
  return { inputs, expected };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const { inputs, expected } = buildFixtures();
  writeFileSync(new URL('inputs.json', import.meta.url), JSON.stringify(inputs));
  writeFileSync(new URL('expected.json', import.meta.url), JSON.stringify(expected));
  console.log('wrote inputs.json and expected.json');
}
