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


def test_indicator_kind_is_reserved_not_accepted():
    body = request()
    body['condition'] = {'kind': 'indicator', 'direction': 'up'}
    assert reason_of(body) == 'indicator_unsupported'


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
    for terminal in ('done', 'failed', 'unknown', 'cancelled', 'expired', 'missed'):
        assert m.is_terminal(terminal)
        for target in m.STATUS_LABELS:
            assert not m.can_transition(terminal, target)  # no re-enable
    assert not m.can_transition('active', 'sent') and not m.can_transition('active', 'done')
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
