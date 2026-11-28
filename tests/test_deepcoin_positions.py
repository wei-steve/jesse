from hashlib import sha256
from unittest.mock import patch

from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest

from jesse.controllers import review_controller
from jesse.services import auth, deepcoin_private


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
        'avg_px_str': '90000',
        'liq_px_str': '',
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
        'avg_px_str': '3100',
        'liq_px_str': '',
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
        'avg_px_str': '200',
        'liq_px_str': '',
    }]


def test_parse_positions_opened_ms_optional_from_exchange_time():
    row = {'instId': 'BTC-USDT-SWAP', 'posSide': 'long', 'pos': '1', 'avgPx': '90000', 'posId': 'x'}
    assert 'opened_ms' not in deepcoin_private.parse_positions([row], {})[0]
    assert deepcoin_private.parse_positions([{**row, 'cTime': '1700000000'}], {})[0]['opened_ms'] == 1700000000000
    assert deepcoin_private.parse_positions([{**row, 'createTime': 1700000000123}], {})[0]['opened_ms'] == 1700000000123
    assert 'posId' not in deepcoin_private.parse_positions([row], {})[0]


def test_stamp_opened_ms_first_seen_persisted_and_cleaned(tmp_path):
    pos = {'side': 'long', 'contracts': 5.0, 'avg_px_str': '90000'}
    assert deepcoin_private.stamp_opened_ms([dict(pos)], str(tmp_path), now_ms=1000)[0]['opened_ms'] == 1000
    assert deepcoin_private.stamp_opened_ms([dict(pos)], str(tmp_path), now_ms=9000)[0]['opened_ms'] == 1000
    deepcoin_private.stamp_opened_ms([], str(tmp_path), now_ms=9500)
    assert deepcoin_private.stamp_opened_ms([dict(pos)], str(tmp_path), now_ms=9999)[0]['opened_ms'] == 9999
    (tmp_path / deepcoin_private.SEEN_FILE).write_text('not json')
    assert deepcoin_private.stamp_opened_ms([dict(pos)], str(tmp_path), now_ms=7)[0]['opened_ms'] == 7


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


def test_read_positions_unconfigured_even_with_fresh(monkeypatch, tmp_path):
    deepcoin_private.clear_cache()
    monkeypatch.chdir(tmp_path)
    assert deepcoin_private.read_positions(fresh=True) == {'configured': False}


def test_read_positions_fresh_bypasses_3s_cache_and_enforces_1s_guard(monkeypatch, tmp_path):
    deepcoin_private.clear_cache()
    monkeypatch.chdir(tmp_path)
    (tmp_path / '.env.deepcoin').write_text(
        'DEEPCOIN_API_KEY=k1\nDEEPCOIN_API_SECRET=s1\nDEEPCOIN_API_PASSPHRASE=p1\n',
        encoding='utf-8',
    )
    clock = [100.0]
    monkeypatch.setattr(deepcoin_private.time, 'monotonic', lambda: clock[0])

    calls = [0]

    def fake_fetch(_creds):
        calls[0] += 1
        return [{'instId': 'BTC-USDT-SWAP', 'posSide': 'long', 'pos': str(10 + calls[0]), 'avgPx': '90000', 'lastPx': '90500'}]

    with patch.object(deepcoin_private, 'fetch_positions', side_effect=fake_fetch), \
         patch.object(deepcoin_private, 'fetch_swap_ct_vals', return_value={'BTC-USDT-SWAP': 0.001}):
        first = deepcoin_private.read_positions()
        assert first['cached'] is False
        assert first['positions'][0]['contracts'] == 11.0

        # Within 1 second: even fresh=True returns cached (1s rate-limit guard).
        clock[0] = 100.5
        guarded = deepcoin_private.read_positions(fresh=True)
        assert guarded['cached'] is True
        assert guarded['positions'][0]['contracts'] == 11.0
        assert calls[0] == 1

        # At 1.2 seconds: non-fresh still uses 3s cache.
        clock[0] = 101.2
        still_cached = deepcoin_private.read_positions(fresh=False)
        assert still_cached['cached'] is True
        assert calls[0] == 1

        # At 1.2 seconds: fresh=True bypasses 3s cache and refreshes cache.
        refreshed = deepcoin_private.read_positions(fresh=True)
        assert refreshed['cached'] is False
        assert refreshed['positions'][0]['contracts'] == 12.0
        assert calls[0] == 2

        # Subsequent non-fresh within 3s of the fresh read sees the refreshed cache.
        clock[0] = 102.0
        after_fresh = deepcoin_private.read_positions(fresh=False)
        assert after_fresh['cached'] is True
        assert after_fresh['positions'][0]['contracts'] == 12.0
        assert calls[0] == 2


def test_market_positions_route_accepts_optional_fresh_and_requires_auth(monkeypatch, tmp_path):
    deepcoin_private.clear_cache()
    monkeypatch.chdir(tmp_path)
    monkeypatch.setitem(auth.ENV_VALUES, 'PASSWORD', 'secret')
    app = FastAPI()

    @app.exception_handler(auth.InvalidAuthError)
    async def invalid_auth_handler(_request, _exc):
        return auth.unauthorized_response()

    app.include_router(review_controller.router)
    client = TestClient(app)
    headers = {'Authorization': sha256(b'secret').hexdigest()}

    assert client.post('/review/market/positions').status_code == 401
    assert client.post('/review/market/positions', headers=headers).json() == {'configured': False}
    assert client.post('/review/market/positions', json={'fresh': True}, headers=headers).json() == {'configured': False}

    (tmp_path / '.env.deepcoin').write_text(
        'DEEPCOIN_API_KEY=k1\nDEEPCOIN_API_SECRET=s1\nDEEPCOIN_API_PASSPHRASE=p1\n',
        encoding='utf-8',
    )
    clock = [200.0]
    monkeypatch.setattr(deepcoin_private.time, 'monotonic', lambda: clock[0])
    raw = [{'instId': 'ETH-USDT-SWAP', 'posSide': 'short', 'pos': '5', 'avgPx': '3000', 'lastPx': '2950'}]
    with patch.object(deepcoin_private, 'fetch_positions', return_value=raw) as mock_pos, \
         patch.object(deepcoin_private, 'fetch_swap_ct_vals', return_value={'ETH-USDT-SWAP': 0.01}):
        r1 = client.post('/review/market/positions', json={}, headers=headers)
        assert r1.status_code == 200
        assert r1.json()['cached'] is False

        clock[0] = 201.5
        r2 = client.post('/review/market/positions', json={'fresh': True}, headers=headers)
        assert r2.status_code == 200
        assert r2.json()['cached'] is False
        assert mock_pos.call_count == 2


def test_parse_balance_keeps_wallet_balance_apart_from_floating_pnl():
    from jesse.services import deepcoin_private as d
    rows = [{'ccy': 'USDT', 'bal': '3735.93', 'frozenBal': '0', 'availBal': '3065.93',
             'unrealizedProfit': '-1189.2277', 'equity': '2546.7023'}]
    got = d.parse_balance(rows)
    assert got['bal'] == '3735.93' and got['equity'] == '2546.7023' and got['unrealized'] == '-1189.2277'
    assert d.parse_balance([{'ccy': 'BTC', 'bal': '1'}]) is None
    assert d.parse_balance([]) is None
    assert d.BALANCES_PATH in d.READ_PATHS


def test_relay_only_allows_whitelisted_public_market_urls():
    import pytest
    from jesse.services import market_sources as m
    for bad in ('http://fapi.binance.com/fapi/v1/klines', 'https://evil.com/fapi/v1/klines',
                'https://fapi.binance.com/fapi/v2/account', 'https://user@fapi.binance.com/fapi/v1/klines',
                'https://fapi.binance.com:8443/fapi/v1/klines', 'file:///etc/passwd', ''):
        with pytest.raises(m.MarketSourceError):
            m.relay_get(bad)


def test_relay_allows_only_the_open_interest_history_paths(monkeypatch):
    import pytest
    from jesse.services import market_sources as m

    class Reply:
        status_code = 200
        def json(self): return {'ok': True}
    seen = []
    monkeypatch.setattr(m.requests, 'get', lambda url, **kw: seen.append(url) or Reply())
    for good in ('https://www.okx.com/api/v5/rubik/stat/contracts/open-interest-history?instId=BTC-USDT-SWAP&period=5m',
                 'https://fapi.binance.com/futures/data/openInterestHist?symbol=BTCUSDT&period=5m'):
        assert m.relay_get(good) == (200, {'ok': True})
    assert len(seen) == 2
    for bad in ('https://www.okx.com/api/v5/rubik/stat/other', 'https://fapi.binance.com/futures/data/takerlongshortRatio',
                'https://www.okx.com/api/v5/account/balance'):
        with pytest.raises(m.MarketSourceError):
            m.relay_get(bad)
    assert len(seen) == 2
