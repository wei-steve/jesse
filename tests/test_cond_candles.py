"""Candle cache of indicator conditional orders (C8): history, close fill, gap reload, pause on failure, aggregation.

A fake Deepcoin (tests/cond_fakes.py) and a fake clock; nothing touches the network.
"""
import json
import math
import random
import shutil
import subprocess
from pathlib import Path

import pytest

from jesse.services import cond_candles as cc
from jesse.services import cond_indicators as ci
from tests.cond_fakes import FakeDeepcoin

# 2025-11-22 08:26:40 UTC: 700 s into a 15m bar, 1240 s into a 4H bar.
T0_S = 1_763_800_000
REPO = Path(__file__).resolve().parent.parent
FIXTURES = REPO / 'tests' / 'fixtures' / 'cond_parity'


class Clock:
    def __init__(self, seconds=T0_S):
        self.s = float(seconds)

    def now_s(self):
        return self.s

    @property
    def ms(self):
        return int(self.s * 1000)


def wavy(interval, time):
    """Distinct closes per bar, so a wrong bar or a shifted bucket changes the line."""
    return 90000 + 400 * math.sin(time / 7919) + (time % 977) / 10


@pytest.fixture
def clock():
    return Clock()


@pytest.fixture
def venue(clock):
    fake = FakeDeepcoin(clock.now_s)
    fake.close_fn = wavy
    return fake


@pytest.fixture
def cache(venue):
    return cc.CondCandles(fetch=venue.fetch)


SMA20 = {'type': 'SMA', 'period': 20}
EMA200 = {'type': 'EMA', 'period': 200}


# --- history ------------------------------------------------------------------------------------------------------
def test_history_is_paged_until_the_window_is_full(cache, venue, clock):
    tail = ci.tail_bars(EMA200)  # 650
    cache.ensure('1m', 3050, clock.ms)  # longest window allowed: 3060 bars, four pages of 1000
    bars = cache.closed('1m')
    assert len(bars) == 3050 + cc.NEED_MARGIN
    assert [call[1] for call in venue.calls] == [1000] * 4
    assert all(b['time'] - a['time'] == 60 for a, b in zip(bars, bars[1:]))
    assert bars[-1]['time'] == cc.bar_open(clock.s, '1m') - 60  # the bar right before the forming one
    # Every page asks for the bars before the oldest one already read.
    befores = [call[2] for call in venue.calls]
    assert befores[0] is None and befores[1:] == sorted(befores[1:], reverse=True)
    assert befores[1] == cc.bar_open(clock.s, '1m') - 999 * 60  # the first page: forming + 999 closed
    answer = cache.evaluate('1m', tail, EMA200, 0, 91000.0, clock.ms)
    assert answer['ok'] and answer['bars_used'] == tail


def test_a_longer_window_reads_the_history_again(cache, venue, clock):
    cache.ensure('15m', 140, clock.ms)
    assert len(cache.closed('15m')) == 150
    cache.ensure('15m', 650, clock.ms)
    assert len(cache.closed('15m')) == 660


def test_too_little_history_is_candles_short(cache, venue, clock):
    venue.history_bars = 100
    cache.ensure('15m', 140, clock.ms)
    answer = cache.evaluate('15m', 140, SMA20, 0, 90000.0, clock.ms)
    assert answer == {'ok': False, 'reason': 'candles_short',
                      'message': 'K 线不足：这条线需要 140 根已收盘 K 线，Deepcoin 只有 100 根'}


def test_unloaded_series_is_loading(cache, clock):
    answer = cache.evaluate('15m', 110, SMA20, 0, 90000.0, clock.ms)
    assert answer['ok'] is False and answer['reason'] == 'candles_loading'


# --- close fill and gaps ------------------------------------------------------------------------------------------
def test_close_is_filled_after_the_delay(cache, venue, clock):
    cache.ensure('15m', 110, clock.ms)
    last = cache.closed('15m')[-1]['time']
    calls = len(venue.calls)
    clock.s = cc.bar_open(T0_S, '15m') + 900 + 1  # 1 s after the close: not yet due
    cache.refresh(clock.ms)
    assert len(venue.calls) == calls and cache.closed('15m')[-1]['time'] == last
    # Meanwhile the bar that just ended is still the forming bar (what the page draws until its poll lands).
    answer = cache.evaluate('15m', 110, SMA20, 0, 90000.0, clock.ms)
    assert answer['ok'] and answer['forming_time'] == last + 900
    clock.s += cc.CLOSE_DELAY_SECONDS
    cache.refresh(clock.ms)
    assert venue.calls[-1] == ('15m', 2, None)  # the page's own poll size, sharing the proxy's 2-second cache
    assert cache.closed('15m')[-1]['time'] == last + 900
    assert len(cache.closed('15m')) == 120  # trimmed to the window + margin
    answer = cache.evaluate('15m', 110, SMA20, 0, 90000.0, clock.ms)
    assert answer['ok'] and answer['forming_time'] == last + 1800


def test_nothing_is_read_while_the_cache_is_current(cache, venue, clock):
    cache.ensure('15m', 110, clock.ms)
    calls = len(venue.calls)
    for _ in range(30):
        clock.s += 1
        cache.refresh(clock.ms)
    assert len(venue.calls) == calls


def test_a_missed_fill_reloads_the_whole_history(cache, venue, clock):
    cache.ensure('15m', 110, clock.ms)
    clock.s += 3 * 900  # three closes without a refresh (Mac asleep, thread stalled)
    cache.refresh(clock.ms)
    assert venue.calls[-2] == ('15m', 2, None) and venue.calls[-1] == ('15m', 1000, None)
    bars = cache.closed('15m')
    assert all(b['time'] - a['time'] == 900 for a, b in zip(bars, bars[1:]))
    assert bars[-1]['time'] == cc.bar_open(clock.s, '15m') - 900


def test_read_failure_pauses_with_the_reason_and_recovers(cache, venue, clock):
    cache.ensure('15m', 110, clock.ms)
    venue.fail = RuntimeError('从 Deepcoin 取数据失败（HTTP 502）')
    clock.s = cc.bar_open(clock.s, '15m') + 900 + cc.CLOSE_DELAY_SECONDS
    cache.refresh(clock.ms)
    # Inside the grace the bar that just ended is still drawn as forming; past it the series is paused.
    assert cache.evaluate('15m', 110, SMA20, 0, 90000.0, clock.ms)['ok'] is True
    clock.s += cc.STALE_GRACE_SECONDS
    cache.refresh(clock.ms)
    answer = cache.evaluate('15m', 110, SMA20, 0, 90000.0, clock.ms)
    assert answer == {'ok': False, 'reason': 'candles_failed',
                      'message': 'K 线读取失败，暂停判定：从 Deepcoin 取数据失败（HTTP 502）'}
    assert cache.snapshot()['15m']['error']
    # Retries are spaced, not every second.
    calls = len(venue.calls)
    clock.s += 1
    cache.refresh(clock.ms)
    assert len(venue.calls) == calls
    venue.fail = None
    clock.s += cc.RETRY_SECONDS
    cache.refresh(clock.ms)
    assert cache.evaluate('15m', 110, SMA20, 0, 90000.0, clock.ms)['ok'] is True
    assert cache.snapshot()['15m']['error'] is None


def test_unpublished_close_pauses_as_stale(cache, venue, clock):
    cache.ensure('15m', 110, clock.ms)
    venue.lag_bars = 2  # Deepcoin has not even started the new bar
    clock.s = cc.bar_open(clock.s, '15m') + 900 + cc.STALE_GRACE_SECONDS + 1
    cache.refresh(clock.ms)
    answer = cache.evaluate('15m', 110, SMA20, 0, 90000.0, clock.ms)
    assert answer['ok'] is False and answer['reason'] == 'candles_stale'


def test_first_read_failure_is_reported(cache, venue, clock):
    venue.fail = RuntimeError('Deepcoin 限流了')
    cache.ensure('1h', 110, clock.ms)
    answer = cache.evaluate('1h', 110, SMA20, 0, 90000.0, clock.ms)
    assert answer['reason'] == 'candles_failed' and 'Deepcoin 限流了' in answer['message']


def test_bars_off_the_grid_are_refused(cache, venue, clock):
    venue.day_offset = 0  # the venue's day bar suddenly opens at 00:00 UTC instead of 00:00 UTC+8
    cache.ensure('1D:utc8', 110, clock.ms)
    answer = cache.evaluate('1D:utc8', 110, SMA20, 0, 90000.0, clock.ms)
    assert answer['reason'] == 'candles_failed' and '网格' in answer['message']


def test_series_nobody_wants_are_dropped(cache, clock):
    cache.ensure('15m', 110, clock.ms)
    cache.want({'1h': 110}, clock.ms)
    assert set(cache.snapshot()) == {'15m', '1h'}
    cache.want({'1h': 110}, clock.ms + (cc.IDLE_DROP_SECONDS + 1) * 1000)
    assert set(cache.snapshot()) == {'1h'}


# --- aggregation (the page's 3m and UTC day) ---------------------------------------------------------------------
def test_three_minute_bars_are_bucketed_from_one_minute(cache, venue, clock):
    cache.ensure('3m', 110, clock.ms)
    bars = cache.closed('3m')
    assert len(bars) == 120 and all(b['time'] % 180 == 0 for b in bars)
    assert all(b['time'] - a['time'] == 180 for a, b in zip(bars, bars[1:]))
    for bar in bars:
        assert bar['close'] == wavy('1m', bar['time'] + 120)  # the close of its last minute
    assert bars[-1]['time'] == cc.bar_open(clock.s, '3m') - 180
    assert venue.calls[0][0] == '1m'


def test_utc_day_is_six_four_hour_bars(cache, venue, clock):
    cache.ensure('1D:utc', 110, clock.ms)
    bars = cache.closed('1D:utc')
    assert all(b['time'] % 86400 == 0 for b in bars)
    for bar in bars:
        assert bar['close'] == wavy('4H', bar['time'] + 5 * 14400)
    assert venue.calls[0][0] == '4H'
    assert bars[-1]['time'] == cc.bar_open(clock.s, '1D:utc') - 86400


def test_beijing_day_is_deepcoins_own_bar(cache, venue, clock):
    cache.ensure('1D:utc8', 110, clock.ms)
    bars = cache.closed('1D:utc8')
    assert all((b['time'] + 28800) % 86400 == 0 for b in bars)
    assert venue.calls[0][0] == '1D'


def test_series_key():
    assert cc.series_key('15m', 'utc') == '15m'
    assert cc.series_key('1D', 'utc') == '1D:utc'
    assert cc.series_key('1D', 'utc8') == '1D:utc8'
    with pytest.raises(ValueError):
        cc.series_key('1W')


@pytest.mark.skipif(shutil.which('node') is None, reason='node is not installed')
def test_aggregation_matches_the_page(tmp_path):
    """`aggregate_candles` against the page's own `aggregateCandles` (market-sources.mjs), run by node."""
    rng = random.Random(7)
    source, time = [], 1_763_700_000 - 1_763_700_000 % 60 + 60
    for index in range(600):
        if index in (100, 101, 350):  # holes: partial buckets must be kept exactly like the page keeps them
            time += 60
            continue
        o, c = rng.uniform(89000, 91000), rng.uniform(89000, 91000)
        source.append({'time': time, 'open': o, 'high': max(o, c) + rng.random() * 50,
                       'low': min(o, c) - rng.random() * 50, 'close': c, 'volume': rng.random() * 10})
        time += 60
    data = tmp_path / 'in.json'
    data.write_text(json.dumps(source))
    module = (REPO / 'jesse' / 'static' / 'review' / 'market-sources.mjs').as_uri()
    script = (f"import {{ aggregateCandles }} from '{module}';"
              "import { readFileSync } from 'node:fs';"
              "const s = JSON.parse(readFileSync(process.argv[1], 'utf8'));"
              "console.log(JSON.stringify({m3: aggregateCandles(s, 3), d1: aggregateCandles(s, 1440)}));")
    out = subprocess.run(['node', '--input-type=module', '-e', script, str(data)], capture_output=True, text=True,
                         timeout=60)
    assert out.returncode == 0, out.stderr
    expected = json.loads(out.stdout)
    for minutes, name in ((3, 'm3'), (1440, 'd1')):
        mine = [{k: v for k, v in bar.items() if k != 'bars'} for bar in cc.aggregate_candles(source, minutes)]
        assert len(mine) == len(expected[name])
        for a, b in zip(mine, expected[name]):
            assert a['time'] == b['time']
            for key in ('open', 'high', 'low', 'close', 'volume'):
                assert a[key] == pytest.approx(b[key], rel=0, abs=1e-9 if key == 'volume' else 0)


# --- line value: the fast single-line path equals the page's tail, bit for bit -----------------------------------
INPUTS = json.loads((FIXTURES / 'inputs.json').read_text())
EXPECTED = json.loads((FIXTURES / 'expected.json').read_text())
DATASETS = {d['name']: (d['interval'], [{'time': r[0], 'close': r[4]} for r in d['candles']])
            for d in INPUTS['datasets']}
CONFIGS = {case['name']: case['config'] for d in EXPECTED['datasets'] for case in d['cases']}


def _line_count(config):
    if config['type'] == 'MAGROUP':
        return sum(1 for line in config['lines'] if line['enabled'])
    return 3 if config['type'] == 'BOLL' else 1


@pytest.mark.parametrize('config_name', sorted(CONFIGS))
@pytest.mark.parametrize('dataset', sorted(DATASETS))
def test_forming_line_value_equals_forming_tail(dataset, config_name):
    interval, candles = DATASETS[dataset]
    config = CONFIGS[config_name]
    rng = random.Random(hash((dataset, config_name)) & 0xffff)
    memo = {}
    positions = sorted({len(candles) - 1, len(candles) // 2, max(1, len(candles) // 5), 1,
                        *[rng.randrange(1, len(candles)) for _ in range(6)]})
    for position in positions:
        closed = candles[:position]
        for price in (candles[position]['close'], candles[position]['close'] * 1.003, 1.0):
            forming = {'time': candles[position]['time'], 'close': price}
            expected = ci.forming_tail(closed, forming, config, interval)
            for line in range(_line_count(config)):
                got = ci.forming_line_value(closed, forming, config, interval, line, memo=memo)
                assert got == expected[line], (dataset, config_name, position, line)
    # A custom window (the order's own tail) gives the same as forming_tail with that window.
    forming = {'time': candles[-1]['time'], 'close': candles[-1]['close']}
    for bars in (5, 37):
        expected = ci.forming_tail(candles[:-1], forming, config, interval, bars)
        assert ci.forming_line_value(candles[:-1], forming, config, interval, 0, bars=bars) == expected[0]


def test_evaluate_equals_a_backend_recomputation_with_the_page_function(cache, venue, clock):
    """The cache's line value is the page's `formingTail` with the last closed bar as its last point (never the price)."""
    group = {'type': 'MAGROUP', 'mode': 'EMA', 'lines': [{'period': p, 'enabled': True} for p in (5, 20, 60)]}
    tail = ci.tail_bars(group)
    single = {'type': 'MAGROUP', 'mode': 'EMA', 'lines': [{'period': 20, 'enabled': True}]}
    cache.ensure('5m', tail, clock.ms)
    answer = cache.evaluate('5m', tail, single, 0, 90123.4, clock.ms)
    bars = cache.closed('5m')
    last_closed = bars[-1]
    assert answer['line_value'] == ci.forming_tail(bars[:-1], last_closed, group, 5)[1]
    assert answer['closed_time'] == last_closed['time']
    assert answer['forming_time'] == cc.bar_open(clock.s, '5m')  # still the forming bar, for the bar_roll check
    boll = {'type': 'BOLL', 'period': 20, 'deviation': 2}
    for band in range(3):
        value = cache.evaluate('5m', tail, boll, band, 90123.4, clock.ms)['line_value']
        assert value == ci.forming_tail(bars[:-1], last_closed, boll, 5, tail)[band]


def test_the_line_does_not_move_with_the_price_inside_one_bar(cache, venue, clock):
    """Owner's rule: the line is the last closed bar's indicator, so no price in the forming bar moves it."""
    configs = (SMA20, {'type': 'EMA', 'period': 20}, {'type': 'BOLL', 'period': 20, 'deviation': 2})
    cache.ensure('5m', max(ci.tail_bars(config) for config in configs), clock.ms)
    prices = (70000.0, 89999.5, 90000.0, 110000.0)  # far below and far above the 90000-ish line
    for config in configs:
        tail = ci.tail_bars(config)
        for line in range(3 if config['type'] == 'BOLL' else 1):
            answers = [cache.evaluate('5m', tail, config, line, price, clock.ms) for price in prices]
            assert all(answer['ok'] for answer in answers), (config, line)
            assert len({answer['line_value'] for answer in answers}) == 1, (config, line)
            assert len({answer['forming_time'] for answer in answers}) == 1, (config, line)


def test_a_new_closed_bar_moves_the_line(cache, venue, clock):
    cache.ensure('15m', 110, clock.ms)
    forming = cc.bar_open(clock.s, '15m')
    venue.closes[('15m', forming)] = 91000.0  # the bar forming now will close at 91000
    before = cache.evaluate('15m', 110, SMA20, 0, 90000.0, clock.ms)
    closed = cache.closed('15m')
    assert before['forming_time'] == forming and before['closed_time'] == closed[-1]['time']
    assert before['line_value'] == pytest.approx(sum(bar['close'] for bar in closed[-20:]) / 20, abs=1e-9)
    clock.s = forming + 900 + cc.CLOSE_DELAY_SECONDS
    cache.refresh(clock.ms)
    after = cache.evaluate('15m', 110, SMA20, 0, 90000.0, clock.ms)
    closed = cache.closed('15m')
    assert after['forming_time'] == forming + 900 and after['closed_time'] == forming
    assert after['line_value'] == pytest.approx(sum(bar['close'] for bar in closed[-20:]) / 20, abs=1e-9)
    assert after['line_value'] != before['line_value']  # the 91000 close replaced the oldest bar of the window
