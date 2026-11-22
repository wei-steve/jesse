"""
Parity of jesse/services/cond_indicators.py with the review page's indicators.mjs (design doc section 10.2).

The expected numbers are produced by the page code itself (`tests/fixtures/cond_parity/export.mjs`); this file only
reads them. Every point must agree within a relative error of 1e-9.
"""
import json
from pathlib import Path

import pytest

from jesse.services import cond_indicators as ci

FIXTURES = Path(__file__).resolve().parent / 'fixtures' / 'cond_parity'
REL_TOL = 1e-9

INPUTS = json.loads((FIXTURES / 'inputs.json').read_text())
EXPECTED = json.loads((FIXTURES / 'expected.json').read_text())
CANDLES = {
    d['name']: [{'time': r[0], 'open': r[1], 'high': r[2], 'low': r[3], 'close': r[4], 'volume': r[5]}
                for r in d['candles']]
    for d in INPUTS['datasets']
}
CASES = [(d['name'], d['interval'], case) for d in EXPECTED['datasets'] for case in d['cases']]
IDS = [f"{name}|{case['name']}" for name, _, case in CASES]

# Largest relative error seen across the whole run, printed by `-s` and asserted at the end.
worst = {'value': 0.0}


def close(actual, expected, where):
    if expected is None:
        assert actual is None, f'{where}: expected no value, got {actual}'
        return
    assert actual is not None, f'{where}: expected {expected}, got None'
    scale = max(abs(expected), abs(actual))
    error = 0.0 if scale == 0 else abs(actual - expected) / scale
    worst['value'] = max(worst['value'], error)
    assert error <= REL_TOL, f'{where}: {actual!r} vs {expected!r} (relative error {error:.3e})'


@pytest.mark.parametrize('name,interval,case', CASES, ids=IDS)
def test_full_series_matches_page(name, interval, case):
    lines = ci.calculate_lines(CANDLES[name], case['config'], interval)
    last = case['series_last']
    assert len(lines) == len(last)
    for index, line in enumerate(lines):
        assert len(line) == len(CANDLES[name])
        if case['series'] is not None:
            for position, expected in enumerate(case['series'][index]):
                close(line[position], expected, f'line {index} bar {position}')
        for offset, expected in enumerate(last[index], start=len(line) - len(last[index])):
            close(line[offset], expected, f'line {index} last bar {offset}')


@pytest.mark.parametrize('name,interval,case', CASES, ids=IDS)
def test_forming_tail_matches_page(name, interval, case):
    assert ci.tail_bars(case['config']) == case['tail_bars']
    candles = CANDLES[name]
    assert case['tails'], 'fixture has no tail samples'
    for tail in case['tails']:
        i = tail['index']
        got = ci.forming_tail(candles[:i], candles[i], case['config'], interval, tail['bars'])
        assert len(got) == len(tail['values'])
        for line, expected in enumerate(tail['values']):
            close(got[line], expected, f"tail line {line} bar {i} window {tail['bars']}")


def test_fixture_covers_the_planned_matrix():
    names = {d['name'] for d in EXPECTED['datasets']}
    assert {'flat-then-noise', 'steady-uptrend', 'wild-swings', 'with-time-gaps', 'shorter-than-a-period',
            'long-4h'} <= names
    configs = {case['name'] for _, _, case in CASES}
    assert len(configs) == 9
    assert sum(len(case['tails']) for _, _, case in CASES) > 1000


def test_worst_relative_error_is_reported():
    # Runs after the parity tests (file order); nothing to assert beyond the bound itself.
    print(f"max relative error: {worst['value']:.3e}")
    assert worst['value'] <= REL_TOL


def test_gap_restarts_warm_up():
    step = 15 * 60
    bars = [{'time': 1000 * step + i * step, 'close': 10.0 + i} for i in range(5)]
    bars += [{'time': 1010 * step + i * step, 'close': 100.0 + i} for i in range(3)]
    line = ci.calculate_lines(bars, {'type': 'SMA', 'period': 3}, 15)[0]
    assert line[:2] == [None, None] and line[4] == 13.0
    assert line[5:7] == [None, None] and line[7] == 101.0


def test_forming_tail_without_valid_time_is_empty():
    assert ci.forming_tail([], None, {'type': 'SMA', 'period': 3}, 5) == []
    assert ci.forming_tail([], {'time': float('nan'), 'close': 1.0}, {'type': 'SMA', 'period': 3}, 5) == []


@pytest.mark.parametrize('config', [
    {'type': 'RSI', 'period': 14},
    {'type': 'SMA', 'period': 0},
    {'type': 'SMA', 'period': 5001},
    {'type': 'EMA', 'period': 2.5},
    {'type': 'BOLL', 'period': 20, 'deviation': 0},
    {'type': 'MAGROUP', 'mode': 'WMA', 'lines': [{'enabled': True, 'period': 5}]},
    {'type': 'MAGROUP', 'mode': 'SMA', 'lines': [{'enabled': False, 'period': 5}]},
])
def test_invalid_config_is_rejected(config):
    with pytest.raises(ValueError):
        ci.calculate_lines([{'time': 0, 'close': 1.0}], config, 5)
