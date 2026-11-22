"""
Indicator lines for conditional orders (C7): a line-by-line port of the review page's `indicators.mjs`.

A conditional order that fires on "price crosses the 20-period EMA" must see the same line value the trader sees on the
chart, so every operation below copies the page's arithmetic, including the order of floating-point operations.
`tests/fixtures/cond_parity/` holds the page's own answers; `tests/test_cond_indicators.py` compares against them at a
relative error of 1e-9 and `tests/review-cond-parity.test.mjs` turns red when the page code changes.

Things that must stay as they are (each one changes the last digits or the whole line if "improved"):
- EMA is seeded with the first close and updated as `prev + 2/(n+1) * (v - prev)`. Not talib / `jesse.indicators.ema`.
- A rolling mean adds the window left to right starting from 0 and then divides by the length, like JS `reduce`.
  It is a plain loop on purpose: `sum()` and numpy use compensated or pairwise sums that differ in the last bit.
- BOLL uses the population standard deviation (divide by n, not n-1) of the same window; bands are `mid +/- k * sd`.
- Bars are split into segments wherever the time step differs from the interval; each segment is calculated alone, so
  warm-up restarts after a gap.
- The newest point is not read from the whole history. The page re-draws only the last `3 * longest period + 50`
  closed bars plus the forming bar (`paintIndicatorTail`); `forming_tail` does the same. Windowed lines (SMA, BOLL) are
  identical to a full calculation, EMA differs slightly because it re-seeds at the start of that window, and the
  condition engine must use the windowed value because that is what the page shows.

Pure functions, no I/O. Only MA group / SMA / EMA / BOLL exist here; the page's RSI, ATR, MACD and volume are not
usable as order lines.
"""
import math
from typing import Optional

# Candles are dicts with at least `time` (epoch seconds, bar open) and `close`.
Candle = dict
Config = dict

# Same margin as TAIL_MARGIN in indicators.mjs.
TAIL_MARGIN = 50
# The page accepts periods 1-5000 (settings.mjs); the order engine narrows this further (design doc section 4.4).
MAX_PERIOD = 5000
SUPPORTED_TYPES = ('MAGROUP', 'SMA', 'EMA', 'BOLL')


def _mean(values: list) -> float:
    """JS `xs.reduce((a, b) => a + b, 0) / xs.length`: strict left-to-right addition."""
    total = 0.0
    for value in values:
        total += value
    return total / len(values)


def _ema(values: list, period: int) -> list:
    """First value is the first close; then `previous + 2 / (period + 1) * (v - previous)`."""
    out = []
    previous = values[0]
    factor = 2 / (period + 1)
    for i, value in enumerate(values):
        previous = previous + factor * (value - previous) if i else value
        out.append(previous)
    return out


def _rolling(values: list, period: int, fn) -> list:
    """None for the first period-1 positions, then `fn(window)` (window = the last `period` values)."""
    return [None if i + 1 < period else fn(values[i + 1 - period:i + 1]) for i in range(len(values))]


def _population_sd(window: list) -> float:
    average = _mean(window)
    # `d * d` equals JS `(x - average) ** 2` (exact square rounded once).
    return math.sqrt(_mean([(x - average) * (x - average) for x in window]))


def _check_period(value) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or value < 1 or value > MAX_PERIOD:
        raise ValueError(f'period must be an integer in 1..{MAX_PERIOD}')
    return value


def _normalize(config: Config) -> Config:
    """Validate the fields this module reads (the page validates the same ones in `validateIndicator`)."""
    kind = config.get('type') if isinstance(config, dict) else None
    if kind not in SUPPORTED_TYPES:
        raise ValueError(f'unsupported indicator type: {kind!r}')
    if kind == 'MAGROUP':
        mode = config.get('mode', 'SMA')
        if mode not in ('SMA', 'EMA'):
            raise ValueError('MA group mode must be SMA or EMA')
        lines = config.get('lines')
        if not isinstance(lines, list) or not lines:
            raise ValueError('MA group needs a lines list')
        enabled = [_check_period(line['period']) for line in lines if line.get('enabled')]
        if not enabled:
            raise ValueError('MA group needs at least one enabled line')
        return {'type': kind, 'mode': mode, 'periods': enabled}
    out = {'type': kind, 'period': _check_period(config.get('period', 20 if kind != 'SMA' else 5))}
    if kind == 'BOLL':
        deviation = config.get('deviation', 2)
        if isinstance(deviation, bool) or not isinstance(deviation, (int, float)) \
                or not math.isfinite(deviation) or deviation <= 0 or deviation > 10:
            raise ValueError('BOLL deviation must be > 0 and <= 10')
        out['deviation'] = deviation
    return out


def _segment_values(closes: list, config: Config) -> list:
    """The page's `segmentValues` for one gap-free run of closes: one list per line, None while warming up."""
    kind = config['type']
    if kind == 'MAGROUP':
        if config['mode'] == 'EMA':
            return [_ema(closes, p) for p in config['periods']]
        return [_rolling(closes, p, _mean) for p in config['periods']]
    if kind == 'SMA':
        return [_rolling(closes, config['period'], _mean)]
    if kind == 'EMA':
        return [_ema(closes, config['period'])]
    mid = _rolling(closes, config['period'], _mean)
    deviations = _rolling(closes, config['period'], _population_sd)
    k = config['deviation']
    return [[None if v is None else v + k * deviations[i] for i, v in enumerate(mid)], mid,
            [None if v is None else v - k * deviations[i] for i, v in enumerate(mid)]]


def calculate_lines(candles: list, config: Config, interval: int) -> list:
    """The page's `calculateIndicator(...).series` values: one list per line, aligned with `candles`.

    `interval` is the bar length in minutes. Line order: MA group = enabled lines in order; BOLL = upper, middle, lower.
    A position without a value is None (warm-up, or a non-finite result).
    """
    return _calculate(candles, _normalize(config), interval)


def _calculate(candles: list, config: Config, interval: int) -> list:
    """`calculate_lines` for an already normalized config."""
    step = interval * 60
    segments, segment = [], []
    for candle in candles:
        if segment and candle['time'] != segment[-1]['time'] + step:
            segments.append(segment)
            segment = []
        segment.append(candle)
    if segment:
        segments.append(segment)
    lines = None
    for run in segments:
        values = _segment_values([c['close'] for c in run], config)
        if lines is None:
            lines = [[] for _ in values]
        for line, part in zip(lines, values):
            line.extend(None if v is None or not math.isfinite(v) else v for v in part)
    if lines is None:  # no candles: still one (empty) list per line, as the page returns empty series
        lines = [[] for _ in _segment_values([0.0], config)]
    return lines


def _tail_bars(config: Config) -> int:
    """`config` is already normalized."""
    periods = config['periods'] if config['type'] == 'MAGROUP' else [config['period']]
    return max([1, *periods]) * 3 + TAIL_MARGIN


def tail_bars(config: Config) -> int:
    """How many closed bars the page's real-time tail reads: slowest period * 3 + 50."""
    return _tail_bars(_normalize(config))


def forming_tail(candles: list, forming: Optional[Candle], config: Config, interval: int,
                 bars: Optional[int] = None) -> list:
    """Page `formingTail`: the newest value of every line, from the last `bars` closed candles plus the forming bar.

    `candles` are the closed bars before `forming` (the page passes the bars without the one being drawn). When
    `forming` does not directly follow the last closed bar it starts a segment of its own, so its values come from that
    single bar (EMA = its close, windowed lines None) - the caller is expected to pass contiguous bars. Returns one value
    per line (None when that line has no value yet); an empty list when `forming` has no usable time.
    """
    config = _normalize(config)
    time = None if forming is None else forming.get('time')
    if isinstance(time, bool) or not isinstance(time, (int, float)) or not math.isfinite(time):
        return []
    count = _tail_bars(config) if bars is None else bars
    window = list(candles[max(0, len(candles) - count):]) + [forming]
    return [line[-1] if line else None for line in _calculate(window, config, interval)]


# --- one line, every price (C8) -----------------------------------------------------------------------------------
# The condition engine needs one line's newest value on every accepted price, for up to 20 orders. `forming_tail`
# recomputes every line over the whole window (an SMA200 window of 650 bars is ~90k additions in pure Python), which
# would hold the engine thread for a good part of a second. `forming_line_value` returns the same number with only the
# arithmetic of the last point: only the trailing gap-free run decides it (`_calculate` restarts a segment at a gap),
# a rolling line's last point is the mean of the last `period` values of that run, and an EMA's last point is one step
# from the EMA of the closed part, which is memoized. Each expression is the same as in the full calculation, so the
# result is identical bit for bit, not merely close; tests/test_cond_candles.py checks this against `forming_tail` on
# the parity fixture with `==`.
_MEMO_MAX = 256
BOLL_BANDS = ('upper', 'mid', 'lower')  # the order of `calculate_lines` for BOLL


def _line_spec(config: Config, line: int) -> tuple:
    """`(kind, period)` of line `line` of an already normalized config; kind is 'SMA', 'EMA' or a BOLL band."""
    kind = config['type']
    if kind == 'MAGROUP':
        if not 0 <= line < len(config['periods']):
            raise ValueError('MA group line index out of range')
        return config['mode'], config['periods'][line]
    if kind == 'BOLL':
        if not 0 <= line < len(BOLL_BANDS):
            raise ValueError('BOLL line index out of range')
        return BOLL_BANDS[line], config['period']
    if line != 0:
        raise ValueError('SMA / EMA have a single line')
    return kind, config['period']


def forming_line_value(candles: list, forming: Optional[Candle], config: Config, interval: int, line: int,
                       bars: Optional[int] = None, memo: Optional[dict] = None) -> Optional[float]:
    """`forming_tail(candles, forming, config, interval, bars)[line]`, computed for that one line only.

    `memo` (optional, owned by the caller) keeps the EMA of the closed part between calls. It is keyed by the times of
    the bars it covers, so the caller must clear it whenever the closes of already seen times may change (a reload).
    """
    config = _normalize(config)
    kind, period = _line_spec(config, line)
    time = None if forming is None else forming.get('time')
    if isinstance(time, bool) or not isinstance(time, (int, float)) or not math.isfinite(time):
        return None
    count = _tail_bars(config) if bars is None else bars
    window = candles[max(0, len(candles) - count):]
    step = interval * 60
    # The trailing run: walk back while each bar is exactly one interval before the next (the `_calculate` split rule).
    start, expected = len(window), time
    while start > 0 and window[start - 1]['time'] + step == expected:
        start -= 1
        expected = window[start]['time']
    closes = [c['close'] for c in window[start:]]
    price = forming['close']

    if kind == 'EMA':
        if not closes:
            value = price  # the seed: the first value of an EMA is that bar's close
        else:
            key = ('ema', period, window[start]['time'], window[-1]['time'], len(closes))
            previous = memo.get(key) if memo is not None else None
            if previous is None:
                previous = _ema(closes, period)[-1]
                if memo is not None:
                    if len(memo) >= _MEMO_MAX:
                        memo.clear()
                    memo[key] = previous
            value = previous + 2 / (period + 1) * (price - previous)
    else:
        values = closes + [price]
        if len(values) < period:
            return None
        windowed = values[len(values) - period:]
        mid = _mean(windowed)
        if kind in ('SMA', 'mid'):
            value = mid
        else:
            deviation = _population_sd(windowed)
            k = config['deviation']
            value = mid + k * deviation if kind == 'upper' else mid - k * deviation
    return value if math.isfinite(value) else None
