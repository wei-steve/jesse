import hashlib
import hmac
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import threading
import time
from urllib.parse import parse_qs, urlparse

from fastapi import FastAPI
from fastapi.testclient import TestClient

from jesse.controllers import review_controller
from jesse.services import auth, trade_signal


FAKE_SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'


def _verify_sig(secret: str, headers, method: str, path: str, body: bytes) -> bool:
    ts = headers.get('X-Signal-Ts', '')
    sig = headers.get('X-Signal-Sig', '')
    if not ts or not sig:
        return False
    body_hash = hashlib.sha256(body).hexdigest()
    expected = hmac.new(
        secret.encode('utf-8'),
        f'{ts}.{method.upper()}.{path}.{body_hash}'.encode('utf-8'),
        hashlib.sha256,
    ).hexdigest()
    return hmac.compare_digest(expected, sig)


class _FakeReceiver:
    def __init__(self, secret: str = FAKE_SECRET):
        self.secret = secret
        self.requests = []
        self.health_payload = {
            'ok': True,
            'chrome': True,
            'page_ok': True,
            'busy': False,
            'limits': {'max_qty': '0.3', 'hard_max_qty': '1.0', 'per_minute': 3},
            'version': 'test-1',
        }
        self.signal_delay_by_attempt = []
        self.echo_secret_in_detail = False
        self.status_payload = {'id': 'x', 'status': 'done', 'detail': 'ok', 'updated_ms': 1000}
        self.events_payload = {
            'events': [{'eid': 1, 'id': 'sig-1', 'type': 'open', 'status': 'done', 'detail': 'ok', 'ts': 1000}],
            'last_eid': 1,
        }
        receiver = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, format, *args):
                return

            def _send_json(self, code: int, data: dict):
                raw = json.dumps(data).encode('utf-8')
                self.send_response(code)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def do_GET(self):
                if not _verify_sig(receiver.secret, self.headers, 'GET', self.path, b''):
                    self._send_json(401, {'ok': False, 'reason': 'bad_sig'})
                    return
                receiver.requests.append(('GET', self.path, None))
                parsed = urlparse(self.path)
                if parsed.path == '/health':
                    self._send_json(200, receiver.health_payload)
                elif parsed.path == '/signal/status':
                    qs = parse_qs(parsed.query)
                    payload = dict(receiver.status_payload)
                    payload['id'] = qs.get('id', [''])[0]
                    self._send_json(200, payload)
                elif parsed.path == '/signal/events':
                    self._send_json(200, receiver.events_payload)
                else:
                    self._send_json(404, {'ok': False, 'reason': 'not_found'})

            def do_POST(self):
                length = int(self.headers.get('Content-Length') or 0)
                body = self.rfile.read(length)
                if not _verify_sig(receiver.secret, self.headers, 'POST', self.path, body):
                    self._send_json(401, {'ok': False, 'reason': 'bad_sig'})
                    return
                data = json.loads(body.decode('utf-8'))
                idx = sum(1 for r in receiver.requests if r[0] == 'POST' and r[1] == self.path)
                receiver.requests.append(('POST', self.path, data))
                if idx < len(receiver.signal_delay_by_attempt):
                    delay = receiver.signal_delay_by_attempt[idx]
                    if delay > 0:
                        time.sleep(delay)
                detail = f'leaked {receiver.secret}' if receiver.echo_secret_in_detail else 'queued'
                self._send_json(200, {
                    'ok': True,
                    'id': data.get('id'),
                    'status': 'queued',
                    'reason': detail if receiver.echo_secret_in_detail else '',
                    'queue_depth': 1,
                    'limits': {'max_qty': '0.3', 'per_minute': 3},
                })

        self._server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        self.port = self._server.server_address[1]
        self.url = f'http://127.0.0.1:{self.port}'
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)
        self._thread.start()

    def close(self):
        self._server.shutdown()
        self._server.server_close()


def _write_env(tmp_path, url: str, secret: str = FAKE_SECRET):
    (tmp_path / '.env.tui-signal').write_text(
        f'TUI_SIGNAL_SECRET={secret}\nTUI_SIGNAL_URL={url}\n',
        encoding='utf-8',
    )


def test_unconfigured_returns_configured_false(monkeypatch, tmp_path):
    trade_signal.clear_cache()
    monkeypatch.chdir(tmp_path)
    assert trade_signal.get_health() == {'configured': False}
    assert trade_signal.send_intent({'type': 'open', 'id': '1', 'clicked_ms': 1000, 'symbol': 'BTCUSDT'}) == {'configured': False}
    assert trade_signal.get_status('1') == {'configured': False}
    assert trade_signal.get_events(0, 1) == {'configured': False}


def test_sign_and_relay_with_fake_receiver(monkeypatch, tmp_path):
    trade_signal.clear_cache()
    monkeypatch.chdir(tmp_path)
    srv = _FakeReceiver()
    try:
        _write_env(tmp_path, srv.url)
        h1 = trade_signal.get_health()
        h2 = trade_signal.get_health()
        assert h1['configured'] is True
        assert h1['ok'] is True
        assert h1['cached'] is False
        assert h2['cached'] is True
        assert len(srv.requests) == 1  # 1s health cache

        now_ms = int(time.time() * 1000)
        res = trade_signal.send_intent({
            'type': 'open',
            'id': 'id-open-1',
            'seq': 7,
            'clicked_ms': now_ms - 100,
            'symbol': 'BTCUSDT',
            'side': 'long',
            'qty': '0.010',
            'ref_price': 90000,
            'dry_run': True,
        }, now_ms=now_ms)
        assert res['configured'] is True
        assert res['ok'] is True
        assert res['status'] == 'queued'

        posted = srv.requests[-1][2]
        assert posted['ts'] == now_ms - 100
        assert posted['ttl_ms'] == 3000
        assert posted['qty'] == '0.01'
        assert isinstance(posted['qty'], str)
        assert posted['unit'] == 'coin'

        st = trade_signal.get_status('id-open-1')
        assert st['status'] == 'done'
        assert st['id'] == 'id-open-1'

        ev = trade_signal.get_events(since=0, wait=1)
        assert ev['last_eid'] == 1
        assert len(ev['events']) == 1
    finally:
        srv.close()


def test_clock_skew_and_expiry_rules(monkeypatch, tmp_path):
    trade_signal.clear_cache()
    monkeypatch.chdir(tmp_path)
    srv = _FakeReceiver()
    try:
        _write_env(tmp_path, srv.url)
        now_ms = 1_700_000_000_000

        # Future skew > 1000ms -> rejected too_slow
        res_future = trade_signal.send_intent({
            'type': 'open', 'id': 'f1', 'clicked_ms': now_ms + 1500, 'symbol': 'BTCUSDT', 'side': 'long', 'qty': '0.01',
        }, now_ms=now_ms)
        assert res_future['ok'] is False
        assert res_future['reason'] == 'too_slow'

        # Expired open (> 3000ms) -> rejected too_slow
        res_expired = trade_signal.send_intent({
            'type': 'open', 'id': 'e1', 'clicked_ms': now_ms - 3500, 'symbol': 'BTCUSDT', 'side': 'long', 'qty': '0.01',
        }, now_ms=now_ms)
        assert res_expired['ok'] is False
        assert res_expired['reason'] == 'too_slow'

        # close_all within 5000ms -> allowed; ts = min(now, clicked_ms)
        res_close = trade_signal.send_intent({
            'type': 'close_all', 'id': 'c1', 'clicked_ms': now_ms + 500, 'symbol': 'BTCUSDT', 'dry_run': True,
        }, now_ms=now_ms)
        assert res_close['ok'] is True
        assert srv.requests[-1][2]['ts'] == now_ms
        assert srv.requests[-1][2]['ttl_ms'] == 5000
    finally:
        srv.close()


def test_symbol_whitelist_and_decimal_qty(monkeypatch, tmp_path):
    trade_signal.clear_cache()
    monkeypatch.chdir(tmp_path)
    srv = _FakeReceiver()
    try:
        _write_env(tmp_path, srv.url)
        now_ms = int(time.time() * 1000)
        bad_sym = trade_signal.send_intent({
            'type': 'open', 'id': 's1', 'clicked_ms': now_ms, 'symbol': 'ETHUSDT', 'side': 'long', 'qty': '0.1',
        }, now_ms=now_ms)
        assert bad_sym['ok'] is False
        assert bad_sym['reason'] == 'symbol_not_allowed'

        bad_qty = trade_signal.send_intent({
            'type': 'set_qty', 'id': 'q1', 'clicked_ms': now_ms, 'symbol': 'BTCUSDT', 'qty': '0',
        }, now_ms=now_ms)
        assert bad_qty['ok'] is False
        assert bad_qty['reason'] == 'qty_invalid'
        assert len(srv.requests) == 0
    finally:
        srv.close()


def test_open_timeout_no_retry_and_set_qty_retries_once(monkeypatch, tmp_path):
    trade_signal.clear_cache()
    monkeypatch.chdir(tmp_path)
    monkeypatch.setattr(trade_signal, 'SIGNAL_TIMEOUT', 0.15)
    srv = _FakeReceiver()
    try:
        _write_env(tmp_path, srv.url)
        now_ms = int(time.time() * 1000)

        # open times out -> no retry, status unknown
        srv.signal_delay_by_attempt = [0.35]
        res_open = trade_signal.send_intent({
            'type': 'open', 'id': 'to-open', 'clicked_ms': now_ms, 'symbol': 'BTCUSDT', 'side': 'long', 'qty': '0.01',
        }, now_ms=now_ms)
        assert res_open['status'] == 'unknown'
        assert res_open['ok'] is False
        assert sum(1 for r in srv.requests if r[1] == '/signal') == 1

        # set_qty times out once -> retries once and succeeds
        srv.requests.clear()
        srv.signal_delay_by_attempt = [0.35, 0.0]
        res_qty = trade_signal.send_intent({
            'type': 'set_qty', 'id': 'to-qty', 'clicked_ms': now_ms, 'symbol': 'BTCUSDT', 'qty': '0.02',
        }, now_ms=now_ms)
        assert res_qty['ok'] is True
        assert res_qty['status'] == 'queued'
        assert sum(1 for r in srv.requests if r[1] == '/signal') == 2
    finally:
        srv.close()


def test_secret_never_leaks_and_offline_no_500(monkeypatch, tmp_path):
    trade_signal.clear_cache()
    monkeypatch.chdir(tmp_path)
    srv = _FakeReceiver()
    srv.echo_secret_in_detail = True
    try:
        _write_env(tmp_path, srv.url)
        now_ms = int(time.time() * 1000)
        res = trade_signal.send_intent({
            'type': 'set_qty', 'id': 'sec-1', 'clicked_ms': now_ms, 'symbol': 'BTCUSDT', 'qty': '0.01',
        }, now_ms=now_ms)
        assert FAKE_SECRET not in json.dumps(res)
        assert '***' in res['reason']
    finally:
        srv.close()

    # Now receiver is closed (offline) -> must not raise 500
    trade_signal.clear_cache()
    h = trade_signal.get_health()
    assert h['configured'] is True
    assert h['ok'] is False
    assert h['reason'] == 'offline'
    assert FAKE_SECRET not in json.dumps(h)

    st = trade_signal.get_status('sec-1')
    assert st['status'] == 'unknown'
    ev = trade_signal.get_events(0, 1)
    assert ev['offline'] is True


def test_controller_routes_require_auth_and_work(monkeypatch, tmp_path):
    trade_signal.clear_cache()
    monkeypatch.chdir(tmp_path)
    monkeypatch.setitem(auth.ENV_VALUES, 'PASSWORD', 'test-pass')
    app = FastAPI()
    app.include_router(review_controller.router)
    client = TestClient(app)

    # Without auth -> 401
    assert client.post('/review/market/trade/health').status_code == 401

    app.dependency_overrides[auth.require_auth] = lambda: True
    # Unconfigured -> configured: false
    resp = client.post('/review/market/trade/health')
    assert resp.status_code == 200
    assert resp.json() == {'configured': False}

    srv = _FakeReceiver()
    try:
        _write_env(tmp_path, srv.url)
        assert client.post('/review/market/trade/health').json()['ok'] is True
        now_ms = int(time.time() * 1000)
        intent_resp = client.post('/review/market/trade/intent', json={
            'type': 'open', 'id': 'rt-1', 'seq': 1, 'clicked_ms': now_ms, 'symbol': 'BTCUSDT', 'side': 'short', 'qty': '0.05', 'dry_run': True,
        })
        assert intent_resp.status_code == 200
        assert intent_resp.json()['status'] == 'queued'
        assert client.post('/review/market/trade/status', json={'id': 'rt-1'}).json()['status'] == 'done'
        assert client.post('/review/market/trade/events', json={'since': 0, 'wait': 1}).json()['last_eid'] == 1
    finally:
        srv.close()


def test_open_and_close_all_never_report_rejected_when_the_answer_is_lost(monkeypatch, tmp_path):
    """A dropped connection / unreadable answer after the request left may still have queued the order, so open and
    close_all must answer `unknown` (the page then polls /signal/status), never `rejected`/offline."""
    import requests as requests_module

    trade_signal.clear_cache()
    monkeypatch.chdir(tmp_path)
    _write_env(tmp_path, 'http://127.0.0.1:9')
    now_ms = int(time.time() * 1000)

    def drop(*_args, **_kwargs):
        raise requests_module.ConnectionError('connection reset')

    monkeypatch.setattr(trade_signal.requests, 'post', drop)
    for body in (
        {'type': 'open', 'id': 'lost-open', 'symbol': 'BTCUSDT', 'side': 'short', 'qty': '0.01'},
        {'type': 'close_all', 'id': 'lost-close', 'symbol': 'BTCUSDT'},
    ):
        res = trade_signal.send_intent({**body, 'clicked_ms': now_ms}, now_ms=now_ms)
        assert res['status'] == 'unknown' and res['ok'] is False

    res = trade_signal.send_intent({
        'type': 'set_qty', 'id': 'lost-qty', 'clicked_ms': now_ms, 'symbol': 'BTCUSDT', 'qty': '0.02',
    }, now_ms=now_ms)
    assert res['status'] == 'rejected'


def test_signature_matches_the_receiver_test_vectors():
    """Contract v1.1 §1: the key bytes are the 64-char hex string itself (ASCII, NOT hex-decoded). The two vectors come
    from deepcoin-trade-tui's T-18 spec 2.3 (fake key "0123456789abcdef" * 4, ts 1700000000000); both sides must agree."""
    secret = '0123456789abcdef' * 4
    ts = 1700000000000
    assert hashlib.sha256(b'{"a":1}').hexdigest() == '015abd7f5cc57a2dd94b7590f04ad8084273905ee33ec5cebeae62276a97f862'
    assert trade_signal.sign(secret, ts, 'POST', '/signal', '{"a":1}') == \
        '0f12a36a4c893273f60cb81076066fd531f473848401228af53a75ae9e9c5f5d'
    assert trade_signal.sign(secret, ts, 'GET', '/signal/status?id=abc', '') == \
        '8b4d2a73b98431c626216f1fab19bf906d1cf5e0b394c2cf17f4733992dc560e'


def test_health_v12_fields_pass_through_unchanged(monkeypatch, tmp_path):
    """Contract v1.2: heartbeat_age_ms / required / page_state / blocking reach the page untouched."""
    trade_signal.clear_cache()
    monkeypatch.chdir(tmp_path)
    srv = _FakeReceiver()
    try:
        srv.health_payload.update({
            'ok': False,
            'heartbeat_age_ms': 900,
            'required': {'symbol': 'BTCUSDT', 'margin_mode': '全仓', 'position_mode': '分仓', 'leverage': 'max'},
            'page_state': {'symbol': 'BTCUSDT', 'qty': '0.05', 'lev_long': 20, 'lev_short': 125, 'lev_max': 125,
                           'margin_mode': '全仓', 'position_mode': '分仓', 'unit': '币'},
            'blocking': [{'code': 'lev_long_not_max', 'text': '多头杠杆 20x，应为 125x'}],
        })
        _write_env(tmp_path, srv.url)
        health = trade_signal.get_health()
        assert health['blocking'] == [{'code': 'lev_long_not_max', 'text': '多头杠杆 20x，应为 125x'}]
        assert health['page_state']['qty'] == '0.05'
        assert health['required']['leverage'] == 'max'
        assert health['heartbeat_age_ms'] == 900
    finally:
        srv.close()


def test_max_positions_rejection_counts_same_symbol_rows_and_fails_closed(monkeypatch):
    from jesse.services import deepcoin_private
    open_live = {'type': 'open', 'dry_run': False, 'id': 'x', 'symbol': 'BTCUSDT'}
    rows = [{'symbol': 'BTCUSDT'}] * 4 + [{'symbol': 'ETHUSDT'}]
    monkeypatch.setattr(deepcoin_private, 'read_positions', lambda fresh=False: {'configured': True, 'positions': rows})
    # 4 BTC rows (the ETH row does not count): limit 4 refuses, limit 5 lets it through.
    refused = trade_signal.max_positions_rejection({'max_positions': 4}, open_live)
    assert refused['reason'] == 'max_positions' and refused['count'] == 4
    assert trade_signal.max_positions_rejection({'max_positions': 5}, open_live) is None
    # No limit, dry runs and non-open signals are never checked.
    assert trade_signal.max_positions_rejection({}, open_live) is None
    assert trade_signal.max_positions_rejection({'max_positions': 1}, {**open_live, 'dry_run': True}) is None
    assert trade_signal.max_positions_rejection({'max_positions': 1}, {**open_live, 'type': 'close_all'}) is None

    def boom(fresh=False):
        raise RuntimeError('network')
    monkeypatch.setattr(deepcoin_private, 'read_positions', boom)
    assert trade_signal.max_positions_rejection({'max_positions': 4}, open_live)['reason'] == 'positions_unreadable'
    monkeypatch.setattr(deepcoin_private, 'read_positions', lambda fresh=False: {'configured': False})
    assert trade_signal.max_positions_rejection({'max_positions': 4}, open_live)['reason'] == 'positions_unreadable'
