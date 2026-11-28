export const STORAGE_KEY = 'jesse.review.display.v1';
export const MARKET_STORAGE_KEY = 'jesse.market.display.v1';
export const TIMEFRAMES = [1, 3, 5, 15, 30, 45, 60, 120, 180, 240, 360, 480, 720, 1440];
export const MA_LINE_COUNT = 12;
export const MA_DEFAULT_PERIODS = [5, 7, 10, 14, 20, 30, 50, 60, 100, 120, 150, 200];
export const MA_DEFAULT_ENABLED = [5, 7, 10, 20, 30];
// Twelve clearly different colours that stay readable on a white background.
export const MA_DEFAULT_COLORS = ['#e6194b', '#f58231', '#c9a000', '#3cb44b', '#0f9d9a', '#4363d8',
  '#7b2cbf', '#e91e8c', '#8c5a2b', '#6b7a00', '#00a6d6', '#555555'];
export const MA_MODES = ['SMA', 'EMA'];
const HEX_COLOR = /^#[a-f\d]{6}$/i;
export function defaultMaLines() {
  return MA_DEFAULT_PERIODS.map((period, i) => ({ enabled: MA_DEFAULT_ENABLED.includes(period),
    period, color: MA_DEFAULT_COLORS[i] }));
}

export const INDICATORS = {
  MAGROUP: { label: 'MA 均线组（12 条）', pane: 'main', defaults: {}, color: '#dd9a23' },
  SMA: { label: 'SMA 简单均线', pane: 'main', defaults: { period: 5 }, color: '#dd9a23' },
  EMA: { label: 'EMA 指数均线', pane: 'main', defaults: { period: 20 }, color: '#8b5dc8' },
  BOLL: { label: 'BOLL 布林带', pane: 'main', defaults: { period: 20, deviation: 2 }, color: '#5488c9' },
  RSI: { label: 'RSI 相对强弱', pane: 'extra', defaults: { period: 14 }, color: '#8b5dc8' },
  MACD: { label: 'MACD', pane: 'extra', defaults: { fast: 12, slow: 26, signal: 9 }, color: '#377cc6' },
  ATR: { label: 'ATR 平均真实波幅', pane: 'extra', defaults: { period: 14 }, color: '#da9441' },
  VOLUME: { label: '成交量', pane: 'extra', defaults: {}, color: '#16a082' },
  // Open interest is fetched live by the market page only (market-oi.mjs). `external` types have no calculation over
  // candles: the review page and the finder must never list them or call calculateIndicator on them.
  OI_BINANCE: { label: 'Binance 持仓量', pane: 'extra', external: true, defaults: {}, color: '#f0b90b' },
  OI_OKX: { label: 'OKX 持仓量', pane: 'extra', external: true, defaults: {}, color: '#5b8def' },
};

export function timeframeLabel(minutes) {
  return minutes === 1440 ? '1D' : minutes % 60 === 0 ? `${minutes / 60}h` : `${minutes}m`;
}

export function timeframeMinutes(value) {
  const match = /^(\d+)(m|h|D)$/.exec(value ?? '');
  if (!match) return null;
  const n = Number(match[1]) * ({ m: 1, h: 60, D: 1440 })[match[2]];
  return TIMEFRAMES.includes(n) ? n : null;
}

export function configuredIntervals(form, route) {
  return [...new Set([...(form.routes ?? []), ...(form.data_routes ?? [])]
    .filter(r => r.exchange === route.exchange && r.symbol === route.symbol)
    .map(r => timeframeMinutes(r.timeframe)).filter(n => n !== null))].sort((a, b) => a - b);
}

export function chooseIntervals(configured) {
  // Smallest timeframe first.
  return [...new Set(configured)].sort((a, b) => a - b);
}

function validateMaGroup(input) {
  const mode = input.mode ?? 'SMA';
  if (!MA_MODES.includes(mode)) throw new Error('均线算法必须是 SMA 或 EMA');
  const source = input.lines ?? defaultMaLines();
  if (!Array.isArray(source) || source.length !== MA_LINE_COUNT) throw new Error(`均线组必须正好有 ${MA_LINE_COUNT} 条线`);
  const lines = source.map(line => {
    if (typeof line?.enabled !== 'boolean') throw new Error('均线组每条线的勾选状态无效');
    if (!Number.isInteger(line.period) || line.period < 1 || line.period > 5000) throw new Error('周期必须为 1–5000 的整数');
    if (typeof line.color !== 'string' || !HEX_COLOR.test(line.color)) throw new Error('颜色必须是有效的十六进制颜色');
    return { enabled: line.enabled, period: line.period, color: line.color };
  });
  if (!lines.some(line => line.enabled)) throw new Error('均线组至少需要勾选 1 条线');
  return { type: 'MAGROUP', mode, lines };
}

export function validateIndicator(input) {
  const definition = Object.hasOwn(INDICATORS, input?.type ?? '') ? INDICATORS[input.type] : null;
  if (!definition) throw new Error('不支持的指标类型');
  if (input.type === 'MAGROUP') return validateMaGroup(input);
  const color = input.color ?? definition.color;
  if (typeof color !== 'string' || !HEX_COLOR.test(color)) throw new Error('颜色必须是有效的十六进制颜色');
  const output = { type: input.type };
  for (const [key, fallback] of Object.entries(definition.defaults)) {
    const value = input[key] ?? fallback;
    if (!Number.isFinite(value) || value <= 0 || value > (key === 'deviation' ? 10 : 5000)
      || (key !== 'deviation' && !Number.isInteger(value))) throw new Error('周期必须为 1–5000 的整数；标准差倍数需大于 0 且不超过 10');
    output[key] = value;
  }
  if (output.type === 'MACD' && output.fast >= output.slow) throw new Error('MACD 快线周期必须小于慢线周期');
  output.color = color;
  return output;
}

export function restorePreferences(serialized) {
  const defaults = () => ({ version: 1, intervals: null, showPanes: true, showValues: false, showConditions: true, indicators: [validateIndicator({ type: 'MAGROUP' })] });
  try {
    const value = JSON.parse(serialized);
    if (value?.version !== 1) return defaults();
    const intervals = Array.isArray(value.intervals) && value.intervals.length > 0
      && value.intervals.every(n => TIMEFRAMES.includes(n))
      ? [...new Set(value.intervals)].sort((a, b) => a - b) : null;
    // Bound saved configurations to keep accidental huge storage values from
    // creating hundreds of expensive charts. The UI uses the same limit.
    const indicators = Array.isArray(value.indicators) && value.indicators.length <= 10
      ? value.indicators.map(validateIndicator) : defaults().indicators;
    // Sub-charts are shown unless the user switched them off.
    return { version: 1, intervals, showPanes: value.showPanes !== false,
      // Indicator values above the charts are hidden unless the user switched them on.
      showValues: value.showValues === true,
      // Entry/exit conditions are expanded unless the user collapsed them.
      showConditions: value.showConditions !== false, indicators };
  } catch { return defaults(); }
}

function hasValidPreferences(serialized) {
  if (typeof serialized !== 'string' || !serialized) return false;
  try {
    return JSON.parse(serialized)?.version === 1;
  } catch {
    return false;
  }
}

export function marketPreferences(marketRaw, reviewRaw) {
  if (hasValidPreferences(marketRaw)) {
    return { preferences: restorePreferences(marketRaw), seeded: false };
  }
  return { preferences: restorePreferences(reviewRaw), seeded: true };
}
