from unittest.mock import patch

import pytest

from jesse.services import deepcoin_private


def test_parse_positions_long_short_and_qty():
    rows = [
        {
            'instId': 'BTC-USDT-SWAP',
            'posSide': 'long',
            'pos': '15',
            'avgPx': '90000',
            'lever': '10',
            'useMargin': '135',
            'lastPx': '91000',
            'posId': 'secret-pos-id',
            'unrealizedProfit': '15',
        },
        {
            'instId': 'ETH-USDT-SWAP',
            'posSide': 'short',
            'pos': '20',
            'avgPx': '3100',
            'markPx': '3050',
            'margin': '200',
        },
    ]
    ct_vals = {'BTC-USDT-SWAP': 0.001, 'ETH-USDT-SWAP': 0.01}

    parsed = deepcoin_private.parse_positions(rows, ct_vals)
    assert len(parsed) == 2

    btc, eth = parsed
    assert btc == {
        'inst_id': 'BTC-USDT-SWAP',
        'symbol': 'BTCUSDT',
        'side': 'long',
        'contracts': 15.0,
        'qty': 0.015,
        'avg_px': 90000.0,
        'ct_val': 0.001,
        'lever': 10.0,
        'margin': 135.0,
        'mark_px': 91000.0,
    }
    assert eth == {
        'inst_id': 'ETH-USDT-SWAP',
        'symbol': 'ETHUSDT',
        'side': 'short',
        'contracts': 20.0,
        'qty': 0.2,
        'avg_px': 3100.0,
        'ct_val': 0.01,
        'lever': None,
        'margin': 200.0,
        'mark_px': 3050.0,
    }


def test_parse_positions_missing_fields_and_invalid_rows():
    rows = [
        {'instId': 'SOL-USDT-SWAP', 'posSide': 'long', 'pos': '5', 'avgPx': '200'},
        {'instId': 'DOGE-USDT-SWAP', 'posSide': 'long', 'pos': '0', 'avgPx': '0.2'},
        {'instId': 'XRP-USDT-SWAP', 'posSide': 'net', 'pos': '10', 'avgPx': '1.0'},
        {'instId': '', 'posSide': 'long', 'pos': '10', 'avgPx': '1.0'},
        'not-a-dict',
    ]
    parsed = deepcoin_private.parse_positions(rows, {})
    assert parsed == [{
        'inst_id': 'SOL-USDT-SWAP',
        'symbol': 'SOLUSDT',
        'side': 'long',
        'contracts': 5.0,
        'qty': None,
        'avg_px': 200.0,
        'ct_val': None,
        'lever': None,
        'margin': None,
        'mark_px': None,
    }]


def test_whitelist_rejects_non_readonly_paths():
    assert deepcoin_private.check_read_path('/deepcoin/account/positions') == '/deepcoin/account/positions'
    assert deepcoin_private.check_read_path('/deepcoin/market/instruments?instType=SWAP') == '/deepcoin/market/instruments'
    for bad in ('/deepcoin/trade/order', '/deepcoin/trade/cancel-order', '/deepcoin/account/set-leverage', ''):
        with pytest.raises(deepcoin_private.DeepcoinError) as exc:
            deepcoin_private.check_read_path(bad)
        assert exc.value.status_code == 400


def test_read_positions_unconfigured(monkeypatch, tmp_path):
    deepcoin_private.clear_cache()
    monkeypatch.chdir(tmp_path)
    assert deepcoin_private.read_positions() == {'configured': False}


def test_read_positions_cached_within_3_seconds(monkeypatch, tmp_path):
    deepcoin_private.clear_cache()
    monkeypatch.chdir(tmp_path)
    (tmp_path / '.env.deepcoin').write_text(
        'DEEPCOIN_API_KEY=k1\nDEEPCOIN_API_SECRET=s1\nDEEPCOIN_API_PASSPHRASE=p1\n',
        encoding='utf-8',
    )
    raw = [{'instId': 'BTC-USDT-SWAP', 'posSide': 'long', 'pos': '10', 'avgPx': '90000', 'lastPx': '90500'}]
    with patch.object(deepcoin_private, 'fetch_positions', return_value=raw) as mock_pos, \
         patch.object(deepcoin_private, 'fetch_swap_ct_vals', return_value={'BTC-USDT-SWAP': 0.001}):
        first = deepcoin_private.read_positions()
        second = deepcoin_private.read_positions()

    assert mock_pos.call_count == 1
    assert first['configured'] is True
    assert first['cached'] is False
    assert first['positions'][0]['qty'] == 0.01
    assert second['cached'] is True
    assert second['positions'] == first['positions']


def test_get_json_scrubs_credentials_on_error():
    creds = {
        'DEEPCOIN_API_KEY': 'my-secret-key',
        'DEEPCOIN_API_SECRET': 'my-secret-val',
        'DEEPCOIN_API_PASSPHRASE': 'my-passphrase',
    }

    class FakeResp:
        status_code = 200
        ok = True

        @staticmethod
        def json():
            return {'code': '50001', 'msg': 'bad key my-secret-key and my-passphrase'}

    with patch('jesse.services.deepcoin_private.requests.get', return_value=FakeResp()):
        with pytest.raises(deepcoin_private.DeepcoinError) as exc:
            deepcoin_private._get_json(deepcoin_private.POSITIONS_PATH, 'instType=SWAP', credentials=creds)

    msg = str(exc.value)
    assert 'my-secret-key' not in msg
    assert 'my-passphrase' not in msg
    assert '***' in msg
