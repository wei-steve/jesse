"""A fake Deepcoin candle endpoint for the conditional-order tests (C8). No network.

`FakeDeepcoin.fetch(interval, limit, before)` answers like `market_sources.read_deepcoin_candles`: `{candles: closed
bars oldest first, forming}`, newest `limit` rows (forming included) older than `before`, where "forming" is the bar
whose window has not ended at the fake clock's time. Closes are 90000 unless set per bar time in `closes`.
"""
import math

BASE_SECONDS = {'1m': 60, '5m': 300, '15m': 900, '30m': 1800, '1H': 3600, '4H': 14400, '1D': 86400}
# Deepcoin's day bar opens at 00:00 UTC+8 (16:00 UTC).
DAY_OFFSET = 28800


class FakeDeepcoin:
    def __init__(self, now_s, history_bars: int = 20000, default_close: float = 90000.0):
        self.now_s = now_s  # callable -> current fake time in seconds
        self.history_bars = history_bars  # how many bars exist before "now" for each interval
        self.default_close = default_close
        self.closes = {}  # (interval, open time) -> close
        self.close_fn = None  # optional (interval, open time) -> close
        self.calls = []  # (interval, limit, before)
        self.fail = None  # an Exception instance to raise, or None
        # The newest N bars (the forming one counts) are not published: 2 = the bar that just closed is missing too.
        self.lag_bars = 0
        self.day_offset = DAY_OFFSET  # set to 0 to simulate a venue whose day bar moved to UTC midnight

    def _align(self, interval, seconds):
        step = BASE_SECONDS[interval]
        offset = self.day_offset if interval == '1D' else 0
        return int(math.floor((seconds + offset) / step) * step - offset)

    def close_of(self, interval, time):
        if (interval, time) in self.closes:
            return self.closes[(interval, time)]
        if self.close_fn is not None:
            return self.close_fn(interval, time)
        return self.default_close

    def fetch(self, interval, limit, before=None):
        self.calls.append((interval, limit, before))
        if self.fail is not None:
            raise self.fail
        step = BASE_SECONDS[interval]
        now = self.now_s()
        newest = self._align(interval, now)  # the forming bar
        oldest = newest - self.history_bars * step
        top = newest - self.lag_bars * step if self.lag_bars else newest
        times = []
        t = top
        if before is not None:
            t = min(t, self._align(interval, before - 1))
            while t >= before:
                t -= step
        while t >= oldest and len(times) < limit:
            times.append(t)
            t -= step
        closed, forming = [], None
        for stamp in times:
            close = self.close_of(interval, stamp)
            candle = {'time': stamp, 'open': close, 'high': close, 'low': close, 'close': close, 'volume': 1.0}
            if stamp + step > now:
                forming = candle
            else:
                closed.append(candle)
        closed.sort(key=lambda c: c['time'])
        return {'candles': closed, 'forming': forming}
