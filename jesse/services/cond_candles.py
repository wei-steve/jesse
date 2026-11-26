"""
Closed Deepcoin BTC perpetual candles for indicator conditional orders (C8, design §4.2-§4.5).

The engine judges an indicator order on every accepted price, so the line has to be computed from candles already in
memory. This module keeps, per chart series (timeframe x day boundary), the newest closed bars - enough for the page's
tail window (`tail_bars`, design §4.4) - and keeps them current:

- **History**: on first use a series is paged backwards (1000 bars a request, like the page) until it holds the
  window the orders need, or Deepcoin has no older bars.
- **Close fill**: after each bar closes (+ CLOSE_DELAY_SECONDS) the newest page is read and the new closed bar
  appended. If the newest closed bar is more than one bar after the cache (a fill was missed), the whole history is
  read again instead of leaving a hole: a hole would split the line into segments, like the page's `pollDeepcoin`.
- **Failure**: a failed read is retried every RETRY_SECONDS; while the cache is behind the clock the series answers
  "paused" with the reason, and the engine does not judge its orders on old data (design §4.4).

Series are drawn exactly as the page draws them (`market-sources.mjs` `candleRequest`, `aggregateCandles`):
Deepcoin has no 3m bar and no UTC day bar, so 3m is bucketed from 1m and the UTC day from six 4H bars; the Beijing
(UTC+8) day is Deepcoin's own `1D`. Only closes matter for MA / SMA / EMA / BOLL, and a bucket's close is the close of
its last base bar either way.

The forming bar is not stored, and it does not enter an indicator order's line either: the line is the indicator value of
the newest closed bar (`closed[-1]`), so the trigger price stays fixed for the whole forming bar and jumps only once that
bar closes (the owner's rule - a line dragged down by the live price inside the bar would walk away from the price it is
supposed to be crossed by). Only the forming bar's open time comes from the clock; it is how the engine knows a bar has
rolled and the line has moved. Every network read goes through an injected `fetch` (default:
`market_sources.read_deepcoin_candles`, which shares its 2-second cache with the page's polls), so the tests run on fake
candles and a fake clock.
"""
import math
import threading
from typing import Callable, Optional

import jesse.helpers as jh
from jesse.services import cond_indicators, market_sources

MARKET = 'swap'
INST_ID = 'BTC-USDT-SWAP'
# Deepcoin's page size (market_sources.DEEPCOIN_MAX_LIMIT); the page asks for the same.
PAGE_LIMIT = 1000
# The page keeps at most 5000 bars per chart (market-data.mjs MAX_BARS); a series here never holds more.
MAX_BARS = 5000
# Upper bound of history pages per load: the longest allowed window (3050 + margin) of UTC days is ~18.4k 4H bars, 19
# pages. The bound only stops a misbehaving upstream from being paged forever.
MAX_PAGES = 40
# Bars kept beyond the longest window the orders ask for (design §4.4 "max(tail_bars) + 10").
NEED_MARGIN = 10
# Deepcoin publishes a closed bar a moment after its end; the page polls every 3 seconds. Asking 2 seconds after the
# close usually gets the final bar in one read.
CLOSE_DELAY_SECONDS = 2
# Failed or not-yet-published reads are retried this often (the page's own poll interval).
RETRY_SECONDS = 3
# Right after a close, until the fill lands, the page keeps drawing the bar that just ended as the forming bar (its
# 3-second poll has not run yet) and moves its close with the live price. For this long the cache does the same
# instead of pausing; past it, an unfilled close pauses judging (the read is failing or Deepcoin is late).
STALE_GRACE_SECONDS = 10
# A series no order wants any more is dropped after this long without a preview/create using it.
IDLE_DROP_SECONDS = 120
BEIJING_OFFSET_SECONDS = 28800

# key -> how the page gets that chart from Deepcoin. `interval` = the Deepcoin bar asked for; `minutes` = the chart's
# bar; `scale` = base bars per chart bar (the page's `request.scale ?? request.aggregate`); `offset` = seconds the bar
# grid is shifted from UTC (the Beijing day opens at 16:00 UTC).
SERIES = {
    '1m': {'interval': '1m', 'minutes': 1, 'scale': 1, 'offset': 0},
    '3m': {'interval': '1m', 'minutes': 3, 'scale': 3, 'offset': 0},
    '5m': {'interval': '5m', 'minutes': 5, 'scale': 1, 'offset': 0},
    '15m': {'interval': '15m', 'minutes': 15, 'scale': 1, 'offset': 0},
    '30m': {'interval': '30m', 'minutes': 30, 'scale': 1, 'offset': 0},
    '1h': {'interval': '1H', 'minutes': 60, 'scale': 1, 'offset': 0},
    '4h': {'interval': '4H', 'minutes': 240, 'scale': 1, 'offset': 0},
    '1D:utc8': {'interval': '1D', 'minutes': 1440, 'scale': 1, 'offset': BEIJING_OFFSET_SECONDS},
    '1D:utc': {'interval': '4H', 'minutes': 1440, 'scale': 6, 'offset': 0},
}


def series_key(timeframe: str, day_boundary: str = 'utc8') -> str:
    """`15m`, or `1D:utc8` / `1D:utc` (only the day bar depends on the day boundary)."""
    if timeframe == '1D':
        return '1D:utc' if day_boundary == 'utc' else '1D:utc8'
    if timeframe not in SERIES:
        raise ValueError(f'unsupported timeframe: {timeframe!r}')
    return timeframe


def bar_open(seconds: float, key: str) -> int:
    """Open time (UTC seconds) of the bar containing `seconds` (market-sources.mjs `barOpen`)."""
    spec = SERIES[key]
    step = spec['minutes'] * 60
    return int(math.floor((seconds + spec['offset']) / step) * step - spec['offset'])


def aggregate_candles(source: list, minutes: int) -> list:
    """Port of market-sources.mjs `aggregateCandles`: UTC-aligned `minutes` buckets of a base series. A bucket keeps
    whatever bars it has (the page does not demand a full bucket); open = first, close = last, high/low = extremes."""
    if minutes == 1:
        return list(source)
    width = minutes * 60
    buckets = {}
    for candle in source:
        start = int(math.floor(candle['time'] / width) * width)
        bucket = buckets.get(start)
        if bucket is None:
            buckets[start] = {'time': start, 'open': candle['open'], 'high': candle['high'], 'low': candle['low'],
                              'close': candle['close'], 'volume': candle.get('volume') or 0.0, 'bars': 1}
            continue
        bucket['high'] = max(bucket['high'], candle['high'])
        bucket['low'] = min(bucket['low'], candle['low'])
        bucket['close'] = candle['close']
        bucket['volume'] += candle.get('volume') or 0.0
        bucket['bars'] += 1
    return [buckets[key] for key in sorted(buckets)]


def default_fetch(interval: str, limit: int, before: Optional[int] = None) -> dict:
    """One Deepcoin page through the page's own proxy reader (`{candles: closed oldest first, forming}`)."""
    return market_sources.read_deepcoin_candles(MARKET, INST_ID, interval, limit, before)


def _clean(rows) -> list:
    """Candles with an int time and a finite close, oldest first, one per time (market_sources already filters; this
    keeps a malformed fake or a changed upstream from reaching the arithmetic)."""
    by_time = {}
    for row in rows if isinstance(rows, list) else []:
        if not isinstance(row, dict):
            continue
        stamp, close = row.get('time'), row.get('close')
        if isinstance(stamp, bool) or not isinstance(stamp, (int, float)) or not math.isfinite(stamp):
            continue
        if isinstance(close, bool) or not isinstance(close, (int, float)) or not math.isfinite(close):
            continue
        candle = {'time': int(stamp), 'open': float(row.get('open', close)), 'high': float(row.get('high', close)),
                  'low': float(row.get('low', close)), 'close': float(close), 'volume': float(row.get('volume') or 0)}
        by_time[candle['time']] = candle
    return [by_time[key] for key in sorted(by_time)]


class CandleReadError(Exception):
    pass


class _Series:
    def __init__(self, key: str):
        self.key = key
        self.spec = SERIES[key]
        self.step = self.spec['minutes'] * 60
        self.closed: list = []
        self.need = 0  # closed bars wanted (longest tail of the orders + NEED_MARGIN)
        self.loaded = False
        self.loaded_need = 0  # `need` of the last full load: a larger need (a longer window) reads the history again
        self.error: Optional[str] = None
        self.error_ms: Optional[int] = None
        self.next_try_ms = 0
        self.last_used_ms = 0
        self.loaded_ms: Optional[int] = None
        # EMA of the closed part, for cond_indicators.forming_line_value; cleared on every change of `closed`.
        self.memo: dict = {}


class CondCandles:
    """The engine's candle cache. Thread-safe: the candle worker refreshes while the engine thread and the routes read."""

    def __init__(self, fetch: Callable = default_fetch):
        self._fetch = fetch
        self._series: dict = {}
        # `_lock` guards the series dict and each series' fields; `_refresh_lock` serializes network refreshes so the
        # candle worker and a preview never page the same history twice at once. A refresh builds the new bars outside
        # `_lock` and swaps them in, so `evaluate` (engine thread, every price) never waits for the network.
        self._lock = threading.Lock()
        self._refresh_lock = threading.Lock()

    # --- what to keep ------------------------------------------------------------------------------------------
    def want(self, needs: dict, now_ms: int) -> None:
        """`needs`: series key -> longest `tail_bars` of the active orders on it. Series nobody wants are dropped
        after IDLE_DROP_SECONDS (a preview keeps its series alive by using it)."""
        with self._lock:
            for key, tail in needs.items():
                series = self._series.get(key) or self._series.setdefault(key, _Series(key))
                # Never shrinks while the series is kept: a cancelled long-window order would otherwise trim the bars
                # a preview needs, and the next preview would read the whole history again.
                series.need = max(series.need, min(MAX_BARS, tail + NEED_MARGIN))
                series.last_used_ms = now_ms
            for key in list(self._series):
                series = self._series[key]
                if key not in needs and now_ms - series.last_used_ms > IDLE_DROP_SECONDS * 1000:
                    del self._series[key]

    def _touch(self, key: str, tail: int, now_ms: int) -> _Series:
        with self._lock:
            series = self._series.get(key)
            if series is None:
                series = self._series[key] = _Series(key)
            series.need = max(series.need, min(MAX_BARS, tail + NEED_MARGIN))
            series.last_used_ms = now_ms
            return series

    # --- refresh -----------------------------------------------------------------------------------------------
    def refresh(self, now_ms: int) -> None:
        """Bring every kept series up to date when it is due (candle worker, every second)."""
        with self._lock:
            keys = list(self._series)
        for key in keys:
            self._refresh(key, now_ms)

    def ensure(self, key: str, tail: int, now_ms: int) -> None:
        """Make `key` hold at least `tail` closed bars and be current, reading now if it is due (create / preview)."""
        self._touch(key, tail, now_ms)
        self._refresh(key, now_ms)

    def _due(self, series: _Series, now_ms: int) -> Optional[str]:
        """'full', 'fill' or None."""
        if now_ms < series.next_try_ms:
            return None
        if not series.loaded or series.need > series.loaded_need:
            return 'full'
        if not series.closed:
            return 'fill'
        now_s = now_ms / 1000
        current = bar_open(now_s, series.key)
        last = series.closed[-1]['time']
        if last >= current - series.step:
            return None  # the newest closed bar is the one right before the forming bar
        if last == current - 2 * series.step and now_s < current + CLOSE_DELAY_SECONDS:
            return None  # one bar just closed: give Deepcoin a moment to publish it
        return 'fill'

    def _refresh(self, key: str, now_ms: int) -> None:
        with self._refresh_lock:
            with self._lock:
                series = self._series.get(key)
                if series is None:
                    return
                due = self._due(series, now_ms)
                need = series.need
                closed = list(series.closed)
            if due is None:
                return
            try:
                if due == 'fill':
                    result = self._fill(series, closed, need, now_ms)
                    if result is None:  # a hole between the cache and the newest page: read the history again
                        jh.debug(f'条件单 K 线 {key}：发现缺口，整页重拉')
                        due = 'full'
                if due == 'full':
                    result = self._load(series, need, now_ms)
            except Exception as error:  # any failure only pauses this series; the reason is shown to the owner
                message = str(error) or type(error).__name__
                with self._lock:
                    first = series.error is None
                    series.error = message
                    series.error_ms = series.error_ms if not first else now_ms
                    series.next_try_ms = now_ms + RETRY_SECONDS * 1000
                if first:
                    jh.debug(f'条件单 K 线 {key} 读取失败：{message}')
                return
            bars, waiting = result
            with self._lock:
                recovered = series.error is not None
                if bars is not None:
                    series.closed = bars
                    series.memo = {}
                if due == 'full':
                    series.loaded = True
                    series.loaded_need = need
                series.loaded_ms = now_ms
                series.error = None
                series.error_ms = None
                # Deepcoin has not published the bar that just closed yet: ask again shortly.
                series.next_try_ms = now_ms + RETRY_SECONDS * 1000 if waiting else 0
            if recovered:
                jh.debug(f'条件单 K 线 {key}：读取恢复')

    def _closed_bars(self, series: _Series, base: list, now_ms: int) -> list:
        """The chart's closed bars from Deepcoin base bars: bucketed when the page buckets, only bars whose window has
        ended by `now_ms`, and grid-checked (a bar off the expected grid means the venue changed its bars; judging on
        them would be judging another chart)."""
        spec = series.spec
        if spec['scale'] > 1:
            bars = aggregate_candles(base, spec['minutes'])
            # The oldest bucket may be cut by the page boundary (fewer base bars than a full bucket): its close is
            # still right but open/high/low are not, and it is the oldest bar anyway, so it is dropped.
            if bars and bars[0]['bars'] < spec['scale']:
                bars = bars[1:]
            bars = [{k: v for k, v in bar.items() if k != 'bars'} for bar in bars]
        else:
            bars = base
        now_s = now_ms / 1000
        bars = [bar for bar in bars if bar['time'] + series.step <= now_s]
        for bar in bars[-3:]:
            if bar_open(bar['time'], series.key) != bar['time']:
                raise CandleReadError(f'Deepcoin {spec["interval"]} K 线时间对不上周期网格（{bar["time"]}），暂停判定')
        return bars

    def _load(self, series: _Series, need: int, now_ms: int) -> tuple:
        """Page the history backwards until `need` closed chart bars (+ one bucket for the cut) are there."""
        spec = series.spec
        base_needed = (need + 1) * spec['scale']
        rows, before = {}, None
        for _ in range(MAX_PAGES):
            answer = self._fetch(spec['interval'], PAGE_LIMIT, before)
            if not isinstance(answer, dict):
                raise CandleReadError('Deepcoin K 线返回格式不对')
            page = _clean(answer.get('candles'))
            forming = answer.get('forming')
            for candle in page:
                rows.setdefault(candle['time'], candle)
            # The page's own end-of-history test: fewer rows (closed + forming) than asked for.
            if len(page) + (1 if forming else 0) < PAGE_LIMIT or not page:
                break
            oldest = page[0]['time']
            if before is not None and oldest >= before:
                raise CandleReadError('Deepcoin 历史 K 线翻页没有前进，暂停判定')
            before = oldest
            if len(rows) >= base_needed:
                break
        base = [rows[key] for key in sorted(rows)]
        bars = self._closed_bars(series, base, now_ms)
        current = bar_open(now_ms / 1000, series.key)
        waiting = not bars or bars[-1]['time'] < current - series.step
        return bars[-max(need, 1):][-MAX_BARS:], waiting

    def _fill(self, series: _Series, closed: list, need: int, now_ms: int) -> Optional[tuple]:
        """Read the newest page (2 chart bars, as the page's 3-second poll does) and append what closed since.

        `(bars or None when unchanged, waiting)`; None when the newest closed bar does not follow the cache (a hole),
        and the caller reloads the history."""
        spec = series.spec
        answer = self._fetch(spec['interval'], 2 * spec['scale'], None)
        if not isinstance(answer, dict):
            raise CandleReadError('Deepcoin K 线返回格式不对')
        fresh = self._closed_bars(series, _clean(answer.get('candles')), now_ms)
        last = closed[-1]['time'] if closed else None
        new = [bar for bar in fresh if last is None or bar['time'] > last]
        if not new:
            # Nothing newer yet. "Waiting" only when a bar is actually due; otherwise the cache is simply current.
            current = bar_open(now_ms / 1000, series.key)
            waiting = last is None or last < current - series.step
            return None, waiting
        if last is not None and new[0]['time'] != last + series.step:
            return None
        merged = (closed + new)[-max(need, 1):][-MAX_BARS:]
        current = bar_open(now_ms / 1000, series.key)
        waiting = merged[-1]['time'] < current - series.step
        return merged, waiting

    # --- reading -----------------------------------------------------------------------------------------------
    def evaluate(self, key: str, tail: int, config: dict, line: int, price: float, now_ms: int) -> dict:
        """The followed line's value on the newest closed bar when the bar forming at `now_ms` is judged, or why it
        cannot be judged now.

        The line never includes the forming bar or `price`, so inside one bar it does not move with the price; it takes
        the new closed bar's value once that bar closes and its fill lands. `price` is kept in the signature because the
        caller judges exactly that price against the returned target; it no longer enters the arithmetic.

        `{'ok': True, 'line_value', 'forming_time', 'closed_time', 'bars_used'}`, or
        `{'ok': False, 'reason', 'message'}` with reason `candles_loading` / `candles_failed` / `candles_stale` /
        `candles_short`. No I/O.
        """
        with self._lock:
            series = self._series.get(key)
            if series is not None:
                series.last_used_ms = max(series.last_used_ms, now_ms)
            if series is None or not series.loaded:
                if series is not None and series.error:
                    return self._paused('candles_failed', f'K 线读取失败，暂停判定：{series.error}')
                return self._paused('candles_loading', 'K 线还在加载，暂不判定')
            closed, memo, error = series.closed, series.memo, series.error
            step = series.step
        now_s = now_ms / 1000
        current = bar_open(now_s, key)
        last = closed[-1]['time'] if closed else None
        if last is not None and last == current - step:
            forming_time = current
        elif last is not None and last == current - 2 * step and now_s - current < STALE_GRACE_SECONDS:
            forming_time = current - step  # the page still draws the bar that just ended as forming (see constant)
        elif error:
            return self._paused('candles_failed', f'K 线读取失败，暂停判定：{error}')
        else:
            return self._paused('candles_stale', 'K 线没有跟上（刚收盘的 K 线 Deepcoin 还没给出），暂停判定')
        if len(closed) < tail:
            return self._paused('candles_short', f'K 线不足：这条线需要 {tail} 根已收盘 K 线，Deepcoin 只有 {len(closed)} 根')
        # `closed[-1]` is passed as the line's last bar (not as a forming bar): the line is the indicator of the last
        # closed bar, and the earlier bars are only its history. `len(closed) >= tail` was checked above, so it exists.
        value = cond_indicators.forming_line_value(
            closed[:-1], closed[-1], config, SERIES[key]['minutes'], line, bars=tail, memo=memo
        )
        if value is None:
            return self._paused('candles_short', '指标线暂时算不出值（K 线不足或中间有缺口）')
        return {'ok': True, 'line_value': value, 'forming_time': forming_time, 'closed_time': closed[-1]['time'],
                'bars_used': min(len(closed), tail)}

    @staticmethod
    def _paused(reason: str, message: str) -> dict:
        return {'ok': False, 'reason': reason, 'message': message}

    def closed(self, key: str) -> list:
        """A copy of the cached closed bars (tests and diagnostics)."""
        with self._lock:
            series = self._series.get(key)
            return list(series.closed) if series is not None else []

    def snapshot(self) -> dict:
        """Per series: bars held, the newest closed bar and the read error, for `/cond/list`'s engine status."""
        with self._lock:
            return {key: {'bars': len(s.closed), 'need': s.need,
                          'last_closed': s.closed[-1]['time'] if s.closed else None,
                          'loaded': s.loaded, 'error': s.error} for key, s in self._series.items()}
