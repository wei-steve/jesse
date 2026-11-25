import json
import shutil
import subprocess
from pathlib import Path

import pytest

from jesse.services import cond_model as m

NOW = 1_763_800_000_000
ROOT = Path(__file__).resolve().parent.parent


def request(**over):
    body = {
        'client_id': 'client-0001',
        'condition': {'kind': 'price', 'direction': 'up', 'price': '93500.50'},
        'action': {'type': 'open', 'side': 'long', 'qty_mode': 'fixed', 'qty': '0.05', 'max_positions': 3},
        'dry_run': True,
    }
    body.update(over)
    return body


def reason_of(body):
    with pytest.raises(m.CondValidationError) as info:
        m.validate_create(body, NOW, 'abcdefgh1234')
    return info.value.reason


def test_valid_open_order_shape():
    order = m.validate_create(request(note=' 备注 '), NOW, 'abcdefgh1234')
    assert order['status'] == 'active' and order['armed'] is True and order['trigger'] is None
    assert order['condition'] == {'kind': 'price', 'direction': 'up', 'price': '93500.5'}
    assert order['action'] == {'type': 'open', 'side': 'long', 'qty_mode': 'fixed', 'qty': '0.05', 'max_positions': 3}
    assert order['expires_ms'] == NOW + 24 * 3_600_000
    assert order['symbol'] == 'BTCUSDT' and order['inst_id'] == 'BTC-USDT-SWAP'
    assert order['note'] == '备注'


def test_expiry_bounds():
    assert m.validate_create(request(expires_hours=1), NOW)['expires_ms'] == NOW + 3_600_000
    assert m.validate_create(request(expires_hours=72), NOW)['expires_ms'] == NOW + 72 * 3_600_000
    for bad in (0, 73, -1, 1.5, '24', True):
        assert reason_of(request(expires_hours=bad)) == 'invalid_expires'


@pytest.mark.parametrize('price', ['0', '-1', 'abc', '', None, True, '1e5', '93500.555', '12345678901', '9 3', 'NaN'])
def test_bad_prices(price):
    body = request()
    body['condition']['price'] = price
    assert reason_of(body) == 'invalid_price'


def test_price_limits_edge():
    for price, expected in (('9999999999', '9999999999'), ('0.01', '0.01'), (93500, '93500'), ('93500.10', '93500.1')):
        body = request()
        body['condition']['price'] = price
        assert m.validate_create(body, NOW)['condition']['price'] == expected


@pytest.mark.parametrize('qty', ['0', '0.0005', '0.0015', '-0.001', 'x', None, True, '1e-3'])
def test_bad_qty_steps(qty):
    body = request()
    body['action']['qty'] = qty
    assert reason_of(body) == 'invalid_qty'


def test_qty_step_ok():
    for qty, expected in (('0.001', '0.001'), ('1', '1'), ('0.050', '0.05'), (2, '2')):
        body = request()
        body['action']['qty'] = qty
        assert m.validate_create(body, NOW)['action']['qty'] == expected


def test_direction_side_kind_errors():
    body = request()
    body['condition']['direction'] = 'sideways'
    assert reason_of(body) == 'invalid_direction'
    body = request()
    body['action']['side'] = 'x'
    assert reason_of(body) == 'invalid_side'
    body = request()
    body['condition']['kind'] = 'weird'
    assert reason_of(body) == 'invalid_condition'
    assert reason_of(request(condition=None)) == 'invalid_condition'
    assert reason_of(request(action='open')) == 'invalid_action'
    body = request()
    body['action']['type'] = 'close_everything'
    assert reason_of(body) == 'invalid_action'


# --- indicator conditions (C8) ------------------------------------------------------------------------------------
def indicator(**over):
    condition = {'kind': 'indicator', 'direction': 'up', 'source': 'deepcoin', 'market': 'swap',
                 'symbol': 'BTC-USDT-SWAP', 'timeframe': '15m', 'day_boundary': 'utc8',
                 'indicator': {'type': 'MAGROUP', 'mode': 'EMA', 'periods': [5, 7, 10, 20, 30], 'line_period': 20},
                 'tail_bars': 140, 'offset': {'mode': 'above', 'unit': 'pct', 'value': '0.2'}}
    condition.update(over)
    return request(condition=condition)


def test_valid_indicator_order_shape():
    order = m.validate_create(indicator(), NOW, 'abcdefgh1234')
    assert order['condition'] == {
        'kind': 'indicator', 'direction': 'up', 'source': 'deepcoin', 'market': 'swap', 'symbol': 'BTC-USDT-SWAP',
        'timeframe': '15m', 'day_boundary': 'utc8',
        'indicator': {'type': 'MAGROUP', 'mode': 'EMA', 'periods': [5, 7, 10, 20, 30], 'line_period': 20},
        'line': 'MAGROUP:EMA:20', 'tail_bars': 140, 'offset': {'mode': 'above', 'unit': 'pct', 'value': '0.2'},
        'label': 'EMA20 · 15m'}
    assert m.describe_order(order) == 'EMA20 · 15m 上浮 0.2% 上穿 → 市价做多 0.05 BTC · 演练'


def test_indicator_accepts_the_pages_own_ma_group_shape():
    lines = [{'enabled': p in (5, 20, 200), 'period': p, 'color': '#000000'}
             for p in (5, 7, 10, 14, 20, 30, 50, 60, 100, 120, 150, 200)]
    order = m.validate_create(indicator(indicator={'type': 'MAGROUP', 'mode': 'SMA', 'lines': lines,
                                                   'line_period': 200}, tail_bars=650), NOW, 'abcdefgh1234')
    assert order['condition']['indicator'] == {'type': 'MAGROUP', 'mode': 'SMA', 'periods': [5, 20, 200],
                                               'line_period': 200}
    assert order['condition']['line'] == 'MAGROUP:SMA:200' and order['condition']['label'] == 'SMA200 · 15m'


@pytest.mark.parametrize('snapshot, tail, line, label', [
    ({'type': 'SMA', 'period': 20}, 110, 'SMA:20', 'SMA(20) · 1h'),
    ({'type': 'EMA', 'period': 200}, 650, 'EMA:200', 'EMA(200) · 1h'),
    ({'type': 'BOLL', 'period': 20, 'deviation': 2, 'band': 'upper'}, 110, 'BOLL:20:2:upper', 'BOLL(20,2) 上轨 · 1h'),
    ({'type': 'BOLL', 'period': 50, 'deviation': 2.5, 'band': 'lower'}, 200, 'BOLL:50:2.5:lower',
     'BOLL(50,2.5) 下轨 · 1h'),
    ({'type': 'BOLL', 'period': 20, 'deviation': 2, 'band': 'mid'}, 110, 'BOLL:20:2:mid', 'BOLL(20,2) 中轨 · 1h'),
])
def test_indicator_lines(snapshot, tail, line, label):
    condition = m.validate_create(indicator(indicator=snapshot, tail_bars=tail, timeframe='1h'), NOW,
                                  'abcdefgh1234')['condition']
    assert condition['line'] == line and condition['label'] == label


def test_day_boundary_only_matters_for_the_day_bar():
    utc_day = m.validate_create(indicator(timeframe='1D', day_boundary='utc'), NOW, 'abcdefgh1234')['condition']
    assert utc_day['day_boundary'] == 'utc' and utc_day['label'] == 'EMA20 · 1D(UTC)'
    intraday = m.validate_create(indicator(timeframe='5m', day_boundary='utc'), NOW, 'abcdefgh1234')['condition']
    assert intraday['day_boundary'] == 'utc8'


@pytest.mark.parametrize('over, reason', [
    ({'source': 'binance'}, 'indicator_unsupported'),
    ({'source': None}, 'indicator_unsupported'),
    ({'symbol': 'ETH-USDT-SWAP'}, 'indicator_unsupported'),
    ({'market': 'spot'}, 'indicator_unsupported'),
    ({'timeframe': '1W'}, 'indicator_unsupported'),
    ({'timeframe': '2h'}, 'indicator_unsupported'),
    ({'day_boundary': 'tokyo'}, 'invalid_indicator'),
    ({'indicator': {'type': 'RSI', 'period': 14}}, 'indicator_unsupported'),
    ({'indicator': None}, 'invalid_indicator'),
    ({'indicator': {'type': 'MAGROUP', 'mode': 'EMA', 'periods': [5, 20], 'line_period': 30}}, 'invalid_indicator'),
    ({'indicator': {'type': 'MAGROUP', 'mode': 'WMA', 'periods': [5], 'line_period': 5}}, 'invalid_indicator'),
    ({'indicator': {'type': 'SMA', 'period': 0}}, 'invalid_indicator'),
    ({'indicator': {'type': 'SMA', 'period': 2.5}}, 'invalid_indicator'),
    ({'indicator': {'type': 'SMA', 'period': 1001}, 'tail_bars': 3053}, 'tail_too_long'),
    ({'indicator': {'type': 'BOLL', 'period': 20, 'deviation': 0, 'band': 'upper'}}, 'invalid_indicator'),
    ({'indicator': {'type': 'BOLL', 'period': 20, 'deviation': 11, 'band': 'upper'}}, 'invalid_indicator'),
    ({'indicator': {'type': 'BOLL', 'period': 20, 'deviation': 2, 'band': 'top'}}, 'invalid_indicator'),
    ({'tail_bars': 141}, 'invalid_tail_bars'),
    ({'tail_bars': None}, 'invalid_tail_bars'),
    ({'tail_bars': '140'}, 'invalid_tail_bars'),
    ({'offset': {'mode': 'touch', 'value': '5'}}, 'invalid_offset'),
    ({'offset': {'mode': 'above', 'unit': 'abs', 'value': '0'}}, 'invalid_offset'),
    ({'offset': {'mode': 'above', 'unit': 'abs', 'value': '-5'}}, 'invalid_offset'),
    ({'offset': {'mode': 'above', 'unit': 'abs', 'value': '1.234'}}, 'invalid_offset'),
    ({'offset': {'mode': 'below', 'unit': 'pct', 'value': '51'}}, 'invalid_offset'),
    ({'offset': {'mode': 'below', 'unit': 'pct', 'value': '0.0001'}}, 'invalid_offset'),
    ({'offset': {'mode': 'sideways'}}, 'invalid_offset'),
    ({'offset': {'mode': 'above', 'unit': 'bps', 'value': '1'}}, 'invalid_offset'),
])
def test_indicator_validation(over, reason):
    assert reason_of(indicator(**over)) == reason


def test_tail_bars_is_recomputed_from_the_whole_ma_group():
    # The slowest enabled line (30) sets the window, not the followed one (20): 30 * 3 + 50 = 140.
    message = None
    try:
        m.validate_create(indicator(tail_bars=110), NOW, 'abcdefgh1234')
    except m.CondValidationError as error:
        message = error.message
    assert message == '页面与后端算出的指标窗口不一致（页面 110 根，后端 140 根），请刷新看行情页后再试'
    # The longest window allowed: period 1000 -> 3050 bars.
    m.validate_create(indicator(indicator={'type': 'EMA', 'period': 1000}, tail_bars=3050), NOW, 'abcdefgh1234')


def test_offset_spellings_and_targets():
    touch = m.validate_create(indicator(offset=None), NOW, 'abcdefgh1234')['condition']['offset']
    assert touch == {'mode': 'touch', 'unit': 'abs', 'value': '0'}
    diff = m.validate_create(indicator(offset={'mode': 'below', 'unit': 'diff', 'value': '50.50'}), NOW,
                             'abcdefgh1234')['condition']['offset']
    assert diff == {'mode': 'below', 'unit': 'abs', 'value': '50.5'}
    assert m.indicator_target(touch, 90000.0) == 90000.0
    assert m.indicator_target(diff, 90000.0) == 90000.0 - 50.5
    assert m.indicator_target({'mode': 'above', 'unit': 'abs', 'value': '50'}, 90000.0) == 90050.0
    assert m.indicator_target({'mode': 'above', 'unit': 'pct', 'value': '0.2'}, 90000.0) == 90000.0 * (1 + 0.2 / 100)
    assert m.indicator_target({'mode': 'below', 'unit': 'pct', 'value': '1'}, 90000.0) == 90000.0 * (1 - 1 / 100)
    assert m.offset_text(diff) == '下浮 50.5' and m.offset_text(touch) == '触碰'


def test_touch_description_has_no_offset_word():
    order = m.validate_create(indicator(offset={'mode': 'touch'}, direction='down'), NOW, 'abcdefgh1234')
    assert m.describe_order(order).startswith('EMA20 · 15m 下穿 → ')


def test_float_crossing_counts_equal_as_touched():
    assert m.is_crossed_float('up', 90000.0, 90000.0) and m.is_crossed_float('down', 90000.0, 90000.0)
    assert not m.is_crossed_float('up', 89999.99, 90000.0) and not m.is_crossed_float('down', 90000.01, 90000.0)


# --- moving a waiting order's trigger (dragging its line) ----------------------------------------------------------
def test_build_updated_condition_moves_a_price_order():
    order = m.validate_create(request(), NOW, 'abcdefgh1234')
    assert order['condition'] == {'kind': 'price', 'direction': 'up', 'price': '93500.5'}
    moved = m.build_updated_condition(order, price='93600.25')
    assert moved == {'kind': 'price', 'direction': 'up', 'price': '93600.25'}
    flipped = m.build_updated_condition(order, price=91400, direction='down')
    assert flipped['price'] == '91400' and flipped['direction'] == 'down'
    assert order['condition']['price'] == '93500.5'  # the stored condition is never mutated


def test_build_updated_condition_moves_an_indicator_order():
    order = m.validate_create(indicator(), NOW, 'abcdefgh1234')
    before = dict(order['condition'])
    moved = m.build_updated_condition(order, offset={'mode': 'below', 'unit': 'abs', 'value': '50.50'})
    assert moved['offset'] == {'mode': 'below', 'unit': 'abs', 'value': '50.5'}
    assert moved['direction'] == 'up' and moved['line'] == 'MAGROUP:EMA:20' and moved['label'] == 'EMA20 · 15m'
    # Only the trigger moves; the chart, the followed line and the window are carried over untouched.
    assert {k: v for k, v in moved.items() if k != 'offset'} == {k: v for k, v in before.items() if k != 'offset'}
    touch = m.build_updated_condition(order, offset={'mode': 'touch'}, direction='down')
    assert touch['offset'] == {'mode': 'touch', 'unit': 'abs', 'value': '0'} and touch['direction'] == 'down'
    assert order['condition'] == before


@pytest.mark.parametrize('kwargs, reason', [
    ({}, 'invalid_price'),  # a price order must send its new price, direction alone is not enough
    ({'price': None}, 'invalid_price'),
    ({'price': '-1'}, 'invalid_price'),
    ({'price': '93500.555'}, 'invalid_price'),
    ({'price': 'price'}, 'invalid_price'),
    ({'price': '93600', 'direction': 'sideways'}, 'invalid_direction'),
    ({'direction': 'UP'}, 'invalid_direction'),
])
def test_build_updated_condition_rejects_bad_price_changes(kwargs, reason):
    order = m.validate_create(request(), NOW, 'abcdefgh1234')
    with pytest.raises(m.CondValidationError) as info:
        m.build_updated_condition(order, **kwargs)
    assert info.value.reason == reason and info.value.message


@pytest.mark.parametrize('kwargs, reason', [
    ({}, 'invalid_offset'),  # a missing offset must not silently turn an offset line into a touch
    ({'offset': None}, 'invalid_offset'),
    ({'offset': {'mode': 'sideways'}}, 'invalid_offset'),
    ({'offset': {'mode': 'above', 'unit': 'abs', 'value': '-5'}}, 'invalid_offset'),
    ({'offset': {'mode': 'below', 'unit': 'pct', 'value': '51'}}, 'invalid_offset'),
    ({'offset': {'mode': 'touch'}, 'direction': 'sideways'}, 'invalid_direction'),
])
def test_build_updated_condition_rejects_bad_offset_changes(kwargs, reason):
    order = m.validate_create(indicator(), NOW, 'abcdefgh1234')
    with pytest.raises(m.CondValidationError) as info:
        m.build_updated_condition(order, **kwargs)
    assert info.value.reason == reason and info.value.message


@pytest.mark.parametrize('order', [
    {'condition': {'kind': 'weird', 'direction': 'up'}},
    {'condition': None},
    {},
    'nonsense',
])
def test_build_updated_condition_refuses_a_condition_it_cannot_move(order):
    with pytest.raises(m.CondValidationError) as info:
        m.build_updated_condition(order, price='93500')
    assert info.value.reason == 'invalid_condition' and info.value.message == '不支持修改此类型的条件单'


def test_half_full_modes_need_no_qty():
    for mode in ('half', 'full'):
        body = request()
        body['action'] = {'type': 'open', 'side': 'short', 'qty_mode': mode}
        action = m.validate_create(body, NOW)['action']
        assert action['qty'] is None and action['qty_mode'] == mode and action['max_positions'] is None
    body = request()
    body['action']['qty_mode'] = 'most'
    assert reason_of(body) == 'invalid_qty_mode'


def test_max_positions():
    for bad in (0, -1, 1.5, '3', True):
        body = request()
        body['action']['max_positions'] = bad
        assert reason_of(body) == 'invalid_max_positions'
    body = request()
    body['action']['max_positions'] = None
    assert m.validate_create(body, NOW)['action']['max_positions'] is None


def test_close_all_and_close_position():
    body = request(action={'type': 'close_all'})
    assert m.validate_create(body, NOW)['action'] == {'type': 'close_all'}

    body = request(action={'type': 'close_position', 'side': 'long', 'qty': '0.05', 'avg_px': '60196.40'})
    # avg_px stays verbatim: it must match the exchange's own text on the card.
    assert m.validate_create(body, NOW)['action'] == {
        'type': 'close_position', 'side': 'long', 'qty': '0.05', 'avg_px': '60196.40'}

    for missing in ('avg_px', 'qty', 'side'):
        action = {'type': 'close_position', 'side': 'long', 'qty': '0.05', 'avg_px': '60196.4'}
        del action[missing]
        assert reason_of(request(action=action)) == {
            'avg_px': 'invalid_avg_px', 'qty': 'invalid_qty', 'side': 'invalid_side'}[missing]


def test_client_id_note_dry_run_request():
    for bad in (None, '', 'has space', 'x' * 65, 5):
        assert reason_of(request(client_id=bad)) == 'invalid_client_id'
    assert reason_of(request(note='字' * 61)) == 'invalid_note'
    assert m.validate_create(request(note='字' * 60), NOW)['note'] == '字' * 60
    assert reason_of(request(dry_run='yes')) == 'invalid_dry_run'
    assert m.validate_create({**request(), 'dry_run': False}, NOW)['dry_run'] is False
    body = request()
    del body['dry_run']
    assert m.validate_create(body, NOW)['dry_run'] is True
    assert reason_of([]) == 'invalid_request'


def test_ids_and_signal_id():
    seen = {m.new_order_id() for _ in range(200)}
    assert len(seen) == 200
    for order_id in seen:
        assert m.ORDER_ID_PATTERN.fullmatch(order_id)
        sid = m.signal_id(order_id)
        assert sid == f'co-{order_id}' and m.SIGNAL_ID_PATTERN.fullmatch(sid)
    with pytest.raises(ValueError):
        m.signal_id('bad id!')


def test_state_machine_edges():
    order = m.validate_create(request(), NOW, 'abcdefgh1234')
    trig = m.transition(order, 'triggering', NOW + 1, '穿越')
    assert trig['status'] == 'triggering' and trig['updated_ms'] == NOW + 1 and order['status'] == 'active'
    assert m.transition(trig, 'sent', NOW + 2)['status'] == 'sent'
    assert m.transition(trig, 'unknown', NOW + 2)['status'] == 'unknown'  # crash recovery
    assert m.transition(trig, 'needs_check', NOW + 2)['status'] == 'needs_check'  # a reported failure that filled
    assert m.transition(m.transition(trig, 'sent', NOW + 2), 'needs_check', NOW + 3)['status'] == 'needs_check'
    assert m.NEEDS_CHECK in m.TERMINAL_STATUSES and m.STATUS_LABELS[m.NEEDS_CHECK] == '需人工核对'
    for terminal in ('done', 'failed', 'needs_check', 'unknown', 'cancelled', 'expired', 'missed'):
        assert m.is_terminal(terminal)
        for target in m.STATUS_LABELS:
            assert not m.can_transition(terminal, target)  # no re-enable
    assert not m.can_transition('active', 'sent') and not m.can_transition('active', 'done')
    assert not m.can_transition('active', 'needs_check')
    assert not m.can_transition('sent', 'triggering') and not m.can_transition('triggering', 'cancelled')
    with pytest.raises(ValueError):
        m.transition(order, 'done', NOW)
    assert set(m.STATUS_LABELS) == {'active', 'triggering', 'sent'} | m.TERMINAL_STATUSES


def test_is_crossed_decimal_safe():
    assert m.is_crossed('up', '93500.5', '93500.5') and m.is_crossed('up', 93600, '93500.5')
    assert not m.is_crossed('up', '93500.4', '93500.5')
    assert m.is_crossed('down', '93500.5', '93500.5') and not m.is_crossed('down', '93500.6', '93500.5')


def test_describe_order():
    order = m.validate_create(request(), NOW, 'abcdefgh1234')
    assert m.describe_order(order) == '价格上穿 93500.5 → 市价做多 0.05 BTC · 演练'
    assert m.describe_order(order, NOW).endswith('24 小时 0 分后过期')
    order['dry_run'] = False
    order['action'] = {'type': 'open', 'side': 'short', 'qty_mode': 'half', 'qty': None}
    order['condition']['direction'] = 'down'
    assert m.describe_order(order) == '价格下穿 93500.5 → 市价做空 半量 · 实盘'
    order['action'] = {'type': 'close_all'}
    assert '全部平仓' in m.describe_order(order)
    order['action'] = {'type': 'close_position', 'side': 'long', 'qty': '0.05', 'avg_px': '60196.4'}
    assert '平指定多仓 0.05 BTC' in m.describe_order(order)


# ratio_qty must equal market-trade.mjs `ratioQty`; the cases include the edges JS rejects (7+ decimals, unsafe size).
RATIO_CASES = [
    '3080', '3735.93', '3735.929999', '99.99', '100', '199.99', '200', '0', '', 'abc', '-5', '1e3', '12.1234567',
    '3080.5', '100000', '9007199254.740991', '9007199254.740992', '0.5', '250.000001', '1234567.89',
]


def test_ratio_qty_known_samples():
    assert (m.ratio_qty('3080', 'full'), m.ratio_qty('3080', 'half')) == ('0.3', '0.15')
    assert (m.ratio_qty('3735.93', 'full'), m.ratio_qty('3735.93', 'half')) == ('0.37', '0.18')
    assert m.ratio_qty('99.99', 'full') == '' and m.ratio_qty('199', 'half') == ''
    assert m.ratio_qty('100', 'full') == '0.01' and m.ratio_qty('1000', 'full') == '0.1'
    assert m.ratio_qty('10000', 'full') == '1'
    assert m.ratio_qty(None, 'full') == '' and m.ratio_qty(True, 'full') == ''


@pytest.mark.skipif(shutil.which('node') is None, reason='node not installed')
def test_ratio_qty_matches_javascript():
    module = (ROOT / 'jesse' / 'static' / 'review' / 'market-trade.mjs').as_uri()
    script = (
        f"import {{ ratioQty }} from {json.dumps(module)};"
        f"const cases = {json.dumps(RATIO_CASES)};"
        "console.log(JSON.stringify(cases.flatMap(c => [ratioQty(c, 'full'), ratioQty(c, 'half')])));"
    )
    out = subprocess.run(['node', '--input-type=module', '-e', script], capture_output=True, text=True, timeout=30)
    assert out.returncode == 0, out.stderr
    expected = json.loads(out.stdout)
    actual = [m.ratio_qty(c, mode) for c in RATIO_CASES for mode in ('full', 'half')]
    assert actual == expected
