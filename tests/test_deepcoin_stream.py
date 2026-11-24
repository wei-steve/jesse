"""The private Deepcoin push of the owner's own fills (T-63), with fake keys, fake frames and a fake socket only.

Every value here is invented (`test-key-0000` …) and every fill is generated, so nothing is a real trade, a real account
or a real listenKey. No socket is opened: `FakeSocket` scripts the frames a connection would receive, `FakeStop` stands
in for the worker's `threading.Event` (its `wait` records the backoff instead of sleeping), and the clock of the
idle / rotation tests is a counter. The store (when a test needs one) lives in a tmp_path the test chdirs into.

The last group drives the routes through a FastAPI app with the review router and the usual password header, so the
long poll's 25-second limit is tested with a fake clock too (the real route would hold the test for 25 seconds).
"""
import asyncio
import json
import threading
from pathlib import Path
from hashlib import sha256

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from websocket import WebSocketTimeoutException

from jesse.controllers import review_controller
from jesse.services import auth, deepcoin_private, deepcoin_stream

PASSWORD = 'review-stream-password'
HEADERS = {'Authorization': sha256(PASSWORD.encode('utf-8')).hexdigest()}

KEY = 'test-key-0000'
SECRET = 'test-secret-1111'
PASSPHRASE = 'test-passphrase-2222'
SECRETS = (KEY, SECRET, PASSPHRASE)
CREDENTIALS = {'DEEPCOIN_API_KEY': KEY, 'DEEPCOIN_API_SECRET': SECRET, 'DEEPCOIN_API_PASSPHRASE': PASSPHRASE}
LISTEN_KEY = 'test-listen-key-3333'
INST = 'BTC-USDT-SWAP'

# One Trade row as the venue pushes it (every number a string) and one REST row of the same fill, so the two views can be
# compared: `TI` is the venue's trade number, `tradeId` the REST endpoint's id of the same fill.
TRADE_ROW = {'I': 'BTCUSDT', 'D': '0', 'o': '0', 'p': '0', 'P': '64320.5', 'V': '2', 'TT': '1794839700000',
             'F': '0.01', 'f': 'USDT', 'm': '1', 'OS': '7001', 'TI': '9001'}
REST_FILL = {'time': 1794839700, 'price': 64320.5, 'size': 2.0, 'side': 'buy', 'posSide': 'long', 'execType': 'T',
             'fee': 0.01, 'feeCcy': 'USDT', 'ordId': '7001', 'tradeId': '9001'}


@pytest.fixture(autouse=True)
def clean_stream():
    """Every test starts with an empty realtime layer, no worker and no recent-sync mark (all process-wide)."""
    deepcoin_stream.reset_for_tests()
    deepcoin_private.clear_cache()
    yield
    deepcoin_stream.reset_for_tests()
    deepcoin_private.clear_cache()


@pytest.fixture(autouse=True)
def no_venue_positions(monkeypatch):
    """The worker reads the REST positions on every connect: the venue is never reached, every read is recorded."""
    reads = []

    def fake_fetch(credentials):
        reads.append(1)
        return []

    monkeypatch.setattr(deepcoin_private, 'fetch_positions', fake_fetch)
    monkeypatch.setattr(deepcoin_private, 'fetch_swap_ct_vals', lambda: {})
    return reads


@pytest.fixture
def project(tmp_path, monkeypatch):
    """A project folder the store and `.env.deepcoin` are read from (its cwd)."""
    monkeypatch.chdir(tmp_path)
    return tmp_path


@pytest.fixture
def configured(project):
    """The project with a fake `.env.deepcoin` (the real one is never touched)."""
    lines = [f'{name}={value}' for name, value in CREDENTIALS.items()]
    (project / deepcoin_private.ENV_FILE).write_text('\n'.join(lines) + '\n', encoding='utf-8')
    return project


@pytest.fixture
def client(monkeypatch):
    monkeypatch.setitem(auth.ENV_VALUES, 'PASSWORD', PASSWORD)
    app = FastAPI()

    @app.exception_handler(auth.InvalidAuthError)
    async def invalid_auth_handler(_request, _exc):
        return auth.unauthorized_response()

    app.include_router(review_controller.router)
    return TestClient(app)


# --- Fakes --------------------------------------------------------------------------------------------------------

class FakeResponse:
    """What requests.get() answers, without a socket."""

    def __init__(self, status, payload):
        self.status_code = status
        self.ok = 200 <= status < 300
        self._payload = payload

    def json(self):
        if isinstance(self._payload, Exception):
            raise self._payload
        return self._payload


class FakeStop:
    """A `threading.Event` whose `wait` records the backoff instead of blocking the test."""

    def __init__(self):
        self.flag = False
        self.waits = []

    def is_set(self):
        return self.flag

    def set(self):
        self.flag = True

    def wait(self, delay=None):
        self.waits.append(delay)
        return self.flag


class FakeSocket:
    """One scripted private socket: `send` / `ping` are recorded, `recv` replays the script.

    A script item is a message string, an exception instance (raised), or a callable (its result returned).
    """

    def __init__(self, script, stop=None):
        self.script = list(script)
        self.stop = stop
        self.sent, self.pings = [], []
        self.closed = False
        self.timeout = None
        self.url = ''

    def send(self, text):
        self.sent.append(text)

    def ping(self):
        self.pings.append(True)

    def settimeout(self, seconds):
        self.timeout = seconds

    def close(self):
        self.closed = True

    def recv(self):
        if not self.script:
            if self.stop is not None:
                self.stop.set()
            raise ConnectionError('fake socket closed')
        item = self.script.pop(0)
        if isinstance(item, BaseException):
            raise item
        if callable(item):
            return item()
        return item


class FakeClock:
    """A monotonic clock the test moves by hand."""

    def __init__(self, start=1000.0):
        self.value = float(start)

    def monotonic(self):
        return self.value

    def advance(self, seconds):
        self.value += float(seconds)
        return self.value


def trade_frame(rows, table='Trade', action='PushTrade'):
    """One pushed frame with `rows` (an object or a list) of `table`."""
    return json.dumps({'action': action, 'result': [{'table': table, 'data': rows}]}, ensure_ascii=False)


def one_fill(**overrides):
    """A parsed pushed fill (the shape the layer and the page use)."""
    row = dict(REST_FILL, tradeId='9001')
    row.update(overrides)
    return row


def store_with(fills, inst_id=INST):
    """A complete store (`history_end`) of `fills`, written where the module reads it (the test's cwd)."""
    store = deepcoin_private.empty_store()
    store['fills'] = sorted(fills, key=lambda fill: fill['time'])
    store['newest_bill'] = '8001'
    store['oldest_bill'] = '8001'
    store['history_end'] = True
    deepcoin_private.write_store(inst_id, store)
    return store


# --- The listenKey ------------------------------------------------------------------------------------------------

def test_the_listen_key_is_read_from_an_object_or_a_one_element_array():
    assert deepcoin_stream.listen_key_of({'code': '0', 'data': {'listenkey': LISTEN_KEY}}) == LISTEN_KEY
    assert deepcoin_stream.listen_key_of({'data': [{'listenkey': 'k1'}]}) == 'k1'
    # The field name is not stable in the docs: both spellings are accepted.
    assert deepcoin_stream.listen_key_of({'data': [{'listenKey': 'k2'}]}) == 'k2'
    assert deepcoin_stream.listen_key_of({'data': {'listenKey': '  k3  '}}) == 'k3'


def test_a_missing_listen_key_is_an_error_that_does_not_echo_the_body():
    for payload in [None, {}, {'data': None}, {'data': []}, {'data': [None]}, {'data': {}}, {'data': {'listenkey': ''}}]:
        with pytest.raises(deepcoin_stream.StreamError) as error:
            deepcoin_stream.listen_key_of(payload)
        assert 'listenKey' in str(error.value)
    # A key the reader cannot use is not printed either: the body is never part of the message.
    with pytest.raises(deepcoin_stream.StreamError) as error:
        deepcoin_stream.listen_key_of({'data': {'unexpected': LISTEN_KEY}})
    assert LISTEN_KEY not in str(error.value)


def test_the_acquire_request_is_signed_like_every_private_get(monkeypatch):
    seen = []

    def fake_get(url, headers=None, timeout=None):
        seen.append((url, dict(headers or {}), timeout))
        return FakeResponse(200, {'code': '0', 'data': {'listenkey': LISTEN_KEY}})

    key = deepcoin_stream.acquire_listen_key(CREDENTIALS, get=fake_get)
    assert key == LISTEN_KEY
    url, headers, timeout = seen[0]
    # No query, no body: the signed path is the bare endpoint.
    assert url == f'{deepcoin_stream.BASE}{deepcoin_stream.LISTENKEY_PATH}' == \
        'https://api.deepcoin.com/deepcoin/listenkey/acquire'
    assert timeout == deepcoin_private.TIMEOUT
    assert headers['DC-ACCESS-KEY'] == KEY and headers['DC-ACCESS-PASSPHRASE'] == PASSPHRASE
    assert headers['DC-ACCESS-SIGN'] == \
        deepcoin_private.sign(SECRET, headers['DC-ACCESS-TIMESTAMP'], 'GET', deepcoin_stream.LISTENKEY_PATH)


def test_a_rate_limited_acquire_waits_a_second_and_retries_twice():
    waits = []
    calls = []

    def limited_then_ok(url, headers=None, timeout=None):
        calls.append(url)
        if len(calls) <= 2:
            return FakeResponse(401, {'code': '50000', 'msg': 'Trigger the api frequency limiting'})
        return FakeResponse(200, {'code': '0', 'data': [{'listenkey': LISTEN_KEY}]})

    assert deepcoin_stream.acquire_listen_key(CREDENTIALS, get=limited_then_ok, wait=waits.append) == LISTEN_KEY
    # Two rate-limited answers, one second apart, then the third attempt succeeds.
    assert waits == [deepcoin_stream.RATE_LIMIT_BACKOFF] * 2 == [1.0, 1.0]
    assert len(calls) == 3

    always = []
    with pytest.raises(deepcoin_stream.StreamError) as error:
        deepcoin_stream.acquire_listen_key(
            CREDENTIALS, get=lambda *a, **k: always.append(1) or FakeResponse(401, {'code': '50000'}),
            wait=lambda seconds: None)
    assert '限流' in str(error.value)
    # Two retries, no endless loop against a limited key.
    assert len(always) == deepcoin_stream.RATE_LIMIT_RETRIES + 1 == 3


def test_a_refused_key_and_an_upstream_message_never_carry_the_key(monkeypatch):
    with pytest.raises(deepcoin_stream.StreamError) as refused:
        deepcoin_stream.acquire_listen_key(CREDENTIALS, get=lambda *a, **k: FakeResponse(401, {'code': '40004'}))
    assert '401' in str(refused.value) and 'API' in str(refused.value)
    with pytest.raises(deepcoin_stream.StreamError) as message:
        deepcoin_stream.acquire_listen_key(CREDENTIALS, get=lambda *a, **k: FakeResponse(200, {
            'code': '40004', 'msg': f'bad passphrase {PASSPHRASE} for key {KEY} ({SECRET})'}))
    assert '40004' in str(message.value)
    for secret in SECRETS:
        assert secret not in str(refused.value)
        assert secret not in str(message.value)


def test_a_lost_connection_is_reported_by_its_type_and_never_by_the_bearer_url(monkeypatch):
    import requests as requests_module

    def timeout(url, headers=None, timeout=None):
        raise requests_module.Timeout(f'https://stream.deepcoin.com/v1/private?listenKey={LISTEN_KEY}')

    with pytest.raises(deepcoin_stream.StreamError) as error:
        deepcoin_stream.acquire_listen_key(CREDENTIALS, get=timeout)
    assert 'Timeout' in str(error.value)
    assert LISTEN_KEY not in str(error.value)


def test_the_private_url_carries_the_key_and_the_subscription_is_the_trade_and_position_tables():
    url = deepcoin_stream.private_url(LISTEN_KEY)
    assert url == f'wss://stream.deepcoin.com/v1/private?listenKey={LISTEN_KEY}'
    assert json.loads(deepcoin_stream.subscribe_frame()) == {'action': 'subscribe', 'tables': ['Trade', 'Position']}


# --- Trade frames -------------------------------------------------------------------------------------------------

def test_the_four_actions_of_a_trade_frame_become_the_fill_rows_the_page_draws():
    rows = [
        dict(TRADE_ROW, D='0', o='0', p='0', TI='1'),  # 开多
        dict(TRADE_ROW, D='1', o='0', p='1', TI='2'),  # 开空
        dict(TRADE_ROW, D='1', o='5', p='0', TI='3'),  # 平多
        dict(TRADE_ROW, D='0', o='5', p='1', TI='4'),  # 平空
    ]
    fills = deepcoin_stream.trade_fills(json.loads(trade_frame(rows)), now=1794839800)
    assert [(fill['side'], fill['posSide']) for _, fill in fills] == \
        [('buy', 'long'), ('sell', 'short'), ('sell', 'long'), ('buy', 'short')]
    inst_id, fill = fills[0]
    assert inst_id == INST
    # The pushed row keeps the venue's own field meanings: V is in contracts like REST fillSz, m is the role as sent.
    assert fill == {'time': 1794839700, 'price': 64320.5, 'size': 2.0, 'side': 'buy', 'posSide': 'long',
                    'execType': '1', 'fee': 0.01, 'feeCcy': 'USDT', 'ordId': '7001', 'tradeId': '1'}
    # `8` is another kind of close: it is not needed for the mapping (side + posSide decide the action).
    other = deepcoin_stream.trade_fills(json.loads(trade_frame(dict(TRADE_ROW, o='8'))), now=1794839800)
    assert other[0][1]['side'] == 'buy' and other[0][1]['posSide'] == 'long'


def test_a_frame_data_is_an_object_or_an_array_and_other_tables_are_ignored():
    payload = {'result': [
        {'table': 'Trade', 'data': dict(TRADE_ROW, TI='1')},
        {'table': 'Trade', 'data': [dict(TRADE_ROW, TI='2'), dict(TRADE_ROW, TI='3')]},
        {'table': 'Order', 'data': dict(TRADE_ROW, TI='4')},
        {'table': 'Trade'},
        None,
    ]}
    assert [fill['tradeId'] for _, fill in deepcoin_stream.trade_fills(payload, now=1794839800)] == ['1', '2', '3']
    # Text is the only thing the venue sends; a binary frame decodes the same way and junk is skipped.
    assert len(deepcoin_stream.trade_fills(json.loads(trade_frame(dict(TRADE_ROW))))) == 1
    assert deepcoin_stream.decode_frame('not json') is None
    assert deepcoin_stream.decode_frame(b'[]') is None
    assert deepcoin_stream.decode_frame(None) is None
    assert deepcoin_stream.trade_fills(None) == []
    assert deepcoin_stream.trade_fills({'result': 'nope'}) == []


def test_the_trade_time_is_milliseconds_seconds_or_the_local_receive_time():
    assert deepcoin_stream.trade_time('1794839700000', now=1794900000) == 1794839700
    assert deepcoin_stream.trade_time(1794839700, now=1794900000) == 1794839700
    assert deepcoin_stream.trade_time('1794839700.9', now=1794900000) == 1794839700
    # Missing / unreadable / too small to be a stamp: the moment the frame was received, never 1970.
    for value in [None, '', 'soon', 0, -1, 12345, True]:
        assert deepcoin_stream.trade_time(value, now=1794900000) == 1794900000


def test_an_unknown_instrument_or_a_row_without_numbers_is_dropped():
    assert deepcoin_stream.instrument_of('BTCUSDT') == INST
    assert deepcoin_stream.instrument_of('1000PEPEUSDT') == '1000PEPE-USDT-SWAP'
    for code in ['BTCEUR', 'BTC-USDT-SWAP', 'BTCUSDC', '', None, 'btc/usdt']:
        assert deepcoin_stream.instrument_of(code) is None
    bad = [
        dict(TRADE_ROW, I='BTCEUR'),
        dict(TRADE_ROW, P='not-a-price'),
        dict(TRADE_ROW, P='0'),
        dict(TRADE_ROW, V='0'),
        dict(TRADE_ROW, V=None),
        dict(TRADE_ROW, D='2'),
        dict(TRADE_ROW, D=None),
        None,
        'nope',
    ]
    for row in bad:
        assert deepcoin_stream.parse_trade(row, now=1794839800) is None
    # A missing posSide keeps an empty one (a fill whose direction the venue did not push is still drawable).
    inst_id, fill = deepcoin_stream.parse_trade(dict(TRADE_ROW, p=None, F=None, f=None), now=1794839800)
    assert inst_id == INST and fill['posSide'] == '' and fill['fee'] == 0.0 and fill['feeCcy'] == ''


def test_an_expired_key_frame_is_the_rotation_reason():
    assert deepcoin_stream.expired({'code': '50118', 'event': 'error',
                                    'msg': 'listen key expired, connection closing'}) is True
    assert deepcoin_stream.expired({'code': 50118}) is True
    assert deepcoin_stream.expired({'code': '50119'}) is False
    assert deepcoin_stream.expired({'result': []}) is False
    assert deepcoin_stream.expired(None) is False


# --- The realtime layer -------------------------------------------------------------------------------------------

def test_a_pushed_fill_the_rest_store_already_has_is_not_shown_twice():
    store = {'fills': [one_fill(time=1794839700, tradeId='9001')]}
    # Anything at or before the newest stored second is the store's own data (the push and REST are two views of it).
    assert deepcoin_stream.covered_by_store([one_fill(time=1794839700, tradeId='9002')], store) == []
    assert deepcoin_stream.covered_by_store([one_fill(time=1794839600, tradeId='9003')], store) == []
    # The same id, even on a later second (the two ids are not interchangeable, so a match is dropped as well).
    assert deepcoin_stream.covered_by_store([one_fill(time=1794839800, tradeId='9001')], store) == []
    # A genuinely new fill survives; a row without a usable second is dropped instead of raising.
    newer = one_fill(time=1794839800, tradeId='9004')
    assert deepcoin_stream.covered_by_store([newer, {'tradeId': 'x'}, 'nope', None], store) == [newer]
    # An empty store covers nothing, so every pushed fill is shown.
    assert deepcoin_stream.covered_by_store([newer], deepcoin_private.empty_store()) == [newer]


def test_the_realtime_layer_keeps_two_hours_and_two_thousand_fills_per_instrument():
    now = 1794900000
    rows = [{'seq': index, 'at': now, 'fill': one_fill()} for index in range(1, 6)]
    rows.insert(0, {'seq': 0, 'at': now - deepcoin_stream.RETENTION_SECONDS - 1, 'fill': one_fill(time=1)})
    kept = deepcoin_stream.trim_rows(rows, now)
    assert [row['seq'] for row in kept] == [1, 2, 3, 4, 5]
    many = [{'seq': index, 'at': now, 'fill': one_fill()} for index in range(deepcoin_stream.MAX_FILLS + 5)]
    trimmed = deepcoin_stream.trim_rows(many, now)
    assert len(trimmed) == deepcoin_stream.MAX_FILLS
    assert trimmed[0]['seq'] == 5 and trimmed[-1]['seq'] == deepcoin_stream.MAX_FILLS + 4
    # The layer applies the same trim while it fills, so a long session cannot grow without bound.
    for index in range(deepcoin_stream.MAX_FILLS + 3):
        deepcoin_stream.push(INST, one_fill(time=now, tradeId=f'{index}'))
    assert len(deepcoin_stream.realtime_fills(INST)) == deepcoin_stream.MAX_FILLS


def test_every_pushed_fill_takes_the_next_seq_and_a_page_only_gets_its_own_instrument():
    assert deepcoin_stream.seq() == 0
    assert deepcoin_stream.push(INST, one_fill(time=1794839700, tradeId='a')) == 1
    assert deepcoin_stream.push(INST, one_fill(time=1794839710, tradeId='b')) == 2
    assert deepcoin_stream.push('ETH-USDT-SWAP', one_fill(time=1794839720, tradeId='c')) == 3
    assert deepcoin_stream.seq() == 3
    # Asked from the start: both fills of this instrument, oldest first, and only this instrument's.
    assert [fill['tradeId'] for fill in deepcoin_stream.realtime_fills(INST)] == ['a', 'b']
    # Asked from seq 1: only what is newer (a page that already drew `a` never sees it again).
    assert [fill['tradeId'] for fill in deepcoin_stream.realtime_fills(INST, 1)] == ['b']
    assert deepcoin_stream.realtime_fills(INST, 3) == []
    assert deepcoin_stream.realtime_fills('SOL-USDT-SWAP') == []


def test_a_key_is_rotated_fifteen_minutes_before_it_hard_expires():
    opened = 1000.0
    assert deepcoin_stream.rotation_due(opened, opened + 2699) is False
    assert deepcoin_stream.rotation_due(opened, opened + 2700) is True
    assert deepcoin_stream.ROTATE_SECONDS == 2700
    # A test may rotate faster, and 50118 never depends on the clock at all.
    assert deepcoin_stream.rotation_due(opened, opened + 5, rotate_every=5) is True


def test_the_reconnect_delays_are_one_two_five_ten_thirty_sixty():
    assert [deepcoin_stream.backoff_delay(attempt) for attempt in range(8)] == \
        [1.0, 2.0, 5.0, 10.0, 30.0, 60.0, 60.0, 60.0]
    assert deepcoin_stream.backoff_delay(-3) == 1.0


def test_the_worker_stops_three_minutes_after_the_last_page_asked(monkeypatch):
    monkeypatch.setattr(deepcoin_stream, 'monotonic', FakeClock(1000.0).monotonic)
    deepcoin_stream.register(INST)
    assert deepcoin_stream.IDLE_SECONDS == 180
    assert deepcoin_stream.idle_due(deepcoin_stream.idle_deadline(), 1179.9) is False
    assert deepcoin_stream.idle_due(deepcoin_stream.idle_deadline(), 1180.0) is True
    # A worker that was never asked for anything does not stop by itself (the deadline is 0).
    assert deepcoin_stream.idle_due(0.0, 10 ** 9) is False


def test_a_worker_with_no_page_waiting_closes_its_socket_after_the_idle_limit(monkeypatch):
    clock = FakeClock(1000.0)
    monkeypatch.setattr(deepcoin_stream, 'monotonic', clock.monotonic)
    monkeypatch.setattr(deepcoin_private, 'read_credentials', lambda folder=None: CREDENTIALS)
    monkeypatch.setattr(deepcoin_stream, 'acquire_listen_key', lambda credentials: LISTEN_KEY)
    deepcoin_stream.register(INST)
    socket = FakeSocket([lambda: clock.advance(30) or (_ for _ in ()).throw(WebSocketTimeoutException())] * 20)
    monkeypatch.setattr(deepcoin_stream, 'open_socket', lambda url: socket)
    monkeypatch.setattr(deepcoin_stream, 'sync_instruments', lambda inst_ids: None)
    stop = FakeStop()
    worker = deepcoin_stream.Worker(stop)
    assert worker.run() == 'idle'
    # 180 seconds of one-second reads: the socket never delivered a frame and was closed on the way out.
    assert socket.closed is True and socket.timeout == deepcoin_stream.READ_TIMEOUT
    assert stop.waits == []
    assert deepcoin_stream.status()['state'] in ('connecting', 'live')


# --- The worker against a scripted socket -------------------------------------------------------------------------

def test_the_worker_subscribes_pushes_reconnects_with_backoff_and_syncs_after_each_connect(monkeypatch):
    monkeypatch.setattr(deepcoin_private, 'read_credentials', lambda folder=None: CREDENTIALS)
    keys = []

    def acquire(credentials):
        keys.append(1)
        return LISTEN_KEY

    monkeypatch.setattr(deepcoin_stream, 'acquire_listen_key', acquire)
    synced = []
    stop = FakeStop()
    sockets = []

    def factory(url):
        socket = FakeSocket([], stop=stop if sockets else None)
        if not sockets:
            socket.script = [trade_frame(dict(TRADE_ROW)), ConnectionError('fake drop')]
        else:
            # The second connection is opened only to prove the reconnect happens: the test stops the worker right here.
            stop.set()
        sockets.append(socket)
        return socket

    monkeypatch.setattr(deepcoin_stream, 'open_socket', factory)
    deepcoin_stream.register(INST)
    worker = deepcoin_stream.Worker(stop, sync=lambda inst_ids: synced.append(list(inst_ids)))
    assert worker.run() == 'stop'

    # One acquire per connection (a rotation, a 50118 or a reconnect always acquires a new key; nothing is renewed).
    assert len(keys) == 2 and len(sockets) == 2
    # Each connection is subscribed to the Trade and Position tables; the key stays inside the URL the factory got.
    for socket in sockets:
        assert [json.loads(text) for text in socket.sent] == [{'action': 'subscribe', 'tables': ['Trade', 'Position']}]
    # The dropped connection waited one second, and both connects ran the authoritative REST increment.
    assert stop.waits == [1.0]
    assert synced == [[INST], [INST]]
    # The pushed fill is in the realtime layer, which is what the page's long poll wakes up on.
    fills = deepcoin_stream.realtime_fills(INST)
    assert [fill['tradeId'] for fill in fills] == ['9001']
    assert fills[0] == deepcoin_stream.parse_trade(TRADE_ROW, now=1794900000)[1] == \
        dict(REST_FILL, execType='1')
    # The state says a reconnect happened, and never carries the key.
    assert json.dumps(deepcoin_stream.status(), ensure_ascii=False).find(LISTEN_KEY) == -1
    assert deepcoin_stream.status()['reconnects'] == 1
    assert sockets[0].closed is True


def test_an_expired_key_frame_reconnects_at_once_without_a_backoff(monkeypatch):
    monkeypatch.setattr(deepcoin_private, 'read_credentials', lambda folder=None: CREDENTIALS)
    monkeypatch.setattr(deepcoin_stream, 'acquire_listen_key', lambda credentials: LISTEN_KEY)
    monkeypatch.setattr(deepcoin_stream, 'sync_instruments', lambda inst_ids: None)
    stop = FakeStop()
    sockets = []

    def factory(url):
        socket = FakeSocket([], stop=stop if sockets else None)
        if not sockets:
            socket.script = [json.dumps({'code': '50118', 'event': 'error',
                                         'msg': 'listen key expired, connection closing'})]
        else:
            stop.set()
        sockets.append(socket)
        return socket

    monkeypatch.setattr(deepcoin_stream, 'open_socket', factory)
    assert deepcoin_stream.Worker(stop).run() == 'stop'
    assert len(sockets) == 2 and stop.waits == []
    assert sockets[0].closed is True


def test_a_worker_rotates_its_key_before_the_sixty_minute_hard_expiry(monkeypatch):
    clock = FakeClock(1000.0)
    monkeypatch.setattr(deepcoin_stream, 'monotonic', clock.monotonic)
    monkeypatch.setattr(deepcoin_private, 'read_credentials', lambda folder=None: CREDENTIALS)
    monkeypatch.setattr(deepcoin_stream, 'acquire_listen_key', lambda credentials: LISTEN_KEY)
    monkeypatch.setattr(deepcoin_stream, 'sync_instruments', lambda inst_ids: None)
    deepcoin_stream.register(INST)
    stop = FakeStop()
    sockets = []

    def timeout_that_ages_the_clock():
        clock.advance(deepcoin_stream.ROTATE_SECONDS)
        raise WebSocketTimeoutException('no frame')

    def factory(url):
        socket = FakeSocket([], stop=stop if sockets else None)
        if not sockets:
            socket.script = [timeout_that_ages_the_clock]
        else:
            stop.set()
        sockets.append(socket)
        return socket

    monkeypatch.setattr(deepcoin_stream, 'open_socket', factory)
    assert deepcoin_stream.Worker(stop).run() == 'stop'
    # Two connections, and the rotation did not back off (the key is simply replaced).
    assert len(sockets) == 2 and stop.waits == []
    assert sockets[0].closed is True


def test_a_waiting_page_is_woken_by_a_push(monkeypatch, project):
    calls = []

    async def pause(seconds):
        calls.append(seconds)
        if len(calls) == 1:
            deepcoin_stream.push(INST, one_fill(time=1794839800, tradeId='9001'))

    monkeypatch.setattr(deepcoin_stream, '_pause', pause)
    fills, current = asyncio.run(deepcoin_stream.wait_fills(INST, 0))
    assert [fill['tradeId'] for fill in fills] == ['9001']
    assert current == 1
    # The wait slept once before the fill arrived, and the poll interval is the route's own 0.3 seconds.
    assert calls == [deepcoin_stream.WAIT_POLL] == [0.3]


def test_a_push_the_store_already_has_wakes_nothing_but_still_advances_the_seq(monkeypatch, project):
    store_with([one_fill(time=1794839800, tradeId='9001')])
    clock = FakeClock()
    monkeypatch.setattr(deepcoin_stream, 'monotonic', clock.monotonic)
    deepcoin_stream.push(INST, one_fill(time=1794839800, tradeId='9002'))

    async def pause(seconds):
        clock.advance(deepcoin_stream.WAIT_LIMIT)

    monkeypatch.setattr(deepcoin_stream, '_pause', pause)
    fills, current = asyncio.run(deepcoin_stream.wait_fills(INST, 0))
    # Covered by the REST store, so nothing is drawn twice; the counter moved past it, so the page never asks again.
    assert fills == [] and current == deepcoin_stream.seq() == 1


# --- The routes ---------------------------------------------------------------------------------------------------

def test_the_wait_route_times_out_after_twenty_five_seconds(client, configured, monkeypatch):
    clock = FakeClock()
    monkeypatch.setattr(deepcoin_stream, 'monotonic', clock.monotonic)
    monkeypatch.setattr(deepcoin_stream, 'touch', lambda inst_id: True)
    sleeps = []

    async def pause(seconds):
        sleeps.append(seconds)
        clock.advance(seconds)

    monkeypatch.setattr(deepcoin_stream, '_pause', pause)
    response = client.post('/review/market/fills/wait',
                           json={'market': 'swap', 'symbol': 'BTC-USDT', 'seq': 0}, headers=HEADERS)
    assert response.status_code == 200
    body = response.json()
    assert body['fills'] == [] and body['seq'] == 0
    assert body['stream'] == deepcoin_stream.status()
    assert set(body['stream']) == {'state', 'since', 'last_frame_at', 'reconnects'}
    # A 25-second hold at one look every 0.3 seconds, and no thread-pool thread while it waits.
    assert len(sleeps) == 84 and all(seconds == 0.3 for seconds in sleeps)
    assert clock.value >= 25.0


def test_the_wait_route_answers_a_pushed_fill_at_once(client, configured, monkeypatch):
    clock = FakeClock()
    monkeypatch.setattr(deepcoin_stream, 'monotonic', clock.monotonic)
    monkeypatch.setattr(deepcoin_stream, 'touch', lambda inst_id: True)

    async def pause(seconds):
        # Nothing new ever arrives after the first answer: the second wait runs into the limit, on the fake clock.
        clock.advance(deepcoin_stream.WAIT_LIMIT)

    monkeypatch.setattr(deepcoin_stream, '_pause', pause)
    deepcoin_stream.push(INST, one_fill(time=1794839800, tradeId='9001'))
    response = client.post('/review/market/fills/wait',
                           json={'market': 'swap', 'symbol': 'BTC-USDT', 'seq': 0}, headers=HEADERS)
    assert response.status_code == 200
    body = response.json()
    assert [fill['tradeId'] for fill in body['fills']] == ['9001']
    assert body['seq'] == 1
    # The old seq already has it: no second copy of the same fill.
    again = client.post('/review/market/fills/wait',
                        json={'market': 'swap', 'symbol': 'BTC-USDT', 'seq': 1}, headers=HEADERS)
    assert again.status_code == 200 and again.json()['fills'] == []
    assert again.json()['seq'] == 1


def test_the_wait_route_answers_the_spot_market_without_a_stream(client):
    response = client.post('/review/market/fills/wait',
                           json={'market': 'spot', 'symbol': 'BTC-USDT', 'seq': 0}, headers=HEADERS)
    assert response.status_code == 200
    assert response.json() == {'seq': 0, 'fills': [], 'stream': {'state': 'off', 'reason': '现货暂不支持实时'}}
    # A market outside the page's two is a readable 400, and a symbol outside the whitelist too.
    assert client.post('/review/market/fills/wait', json={'market': 'margin', 'symbol': 'BTC-USDT'},
                       headers=HEADERS).status_code == 400
    assert client.post('/review/market/fills/wait', json={'market': 'swap', 'symbol': 'BTCUSD'},
                       headers=HEADERS).status_code == 400
    assert client.post('/review/market/fills/wait', json={'market': 'swap', 'symbol': 'BTC-USDT', 'seq': 'later'},
                       headers=HEADERS).status_code == 400


def test_an_unconfigured_project_starts_nothing_and_says_so(client, project, monkeypatch):
    def never(*_args, **_kwargs):
        raise AssertionError('an unconfigured project must not reach the venue')

    monkeypatch.setattr(deepcoin_stream, 'open_socket', never)
    response = client.post('/review/market/fills/wait',
                           json={'market': 'swap', 'symbol': 'BTC-USDT', 'seq': 0}, headers=HEADERS)
    assert response.status_code == 200
    body = response.json()
    assert body['fills'] == [] and body['stream']['state'] == 'off'
    assert body['stream']['reason'] == '未配置 Deepcoin API'
    assert deepcoin_stream.status()['state'] == 'off'


def test_the_fills_route_merges_the_pushed_fills_and_says_what_the_stream_is_doing(client, configured, monkeypatch):
    store_with([one_fill(time=1794839700, tradeId='9001')])
    monkeypatch.setattr(deepcoin_private, 'fetch_page', lambda credentials, query: [])
    # One fill the store does not have yet (newer than its newest second) and one it already has.
    deepcoin_stream.push(INST, one_fill(time=1794839800, tradeId='9002'))
    deepcoin_stream.push(INST, one_fill(time=1794839700, tradeId='9003'))
    deepcoin_private.clear_cache()
    response = client.post('/review/market/fills',
                           json={'market': 'swap', 'symbol': 'BTC-USDT', 'begin': 1794835200}, headers=HEADERS)
    assert response.status_code == 200
    body = response.json()
    assert [fill['tradeId'] for fill in body['fills']] == ['9001', '9002']
    assert body['seq'] == 2
    assert body['stream']['state'] == 'off'
    assert set(body['stream']) == {'state', 'since', 'last_frame_at', 'reconnects'}
    # A pushed fill outside the window the page asked for is not drawn.
    deepcoin_stream.push(INST, one_fill(time=1794839900, tradeId='9004'))
    deepcoin_private.clear_cache()
    narrow = client.post('/review/market/fills', json={'market': 'swap', 'symbol': 'BTC-USDT',
                                                       'begin': 1794835200, 'end': 1794839800}, headers=HEADERS)
    assert [fill['tradeId'] for fill in narrow.json()['fills']] == ['9001', '9002']
    for secret in SECRETS + (LISTEN_KEY,):
        assert secret not in response.text
        assert secret not in narrow.text


def test_the_wait_route_requires_the_dashboard_token(client):
    assert client.post('/review/market/fills/wait',
                       json={'market': 'swap', 'symbol': 'BTC-USDT'}).status_code == 401


# --- Positions: the Position table as a trigger for a REST read -----------------------------------------------------

# A Position row as the venue pushes it (deepcoin-trade-tui 实测: I / p / Po / OP / u / l / PI, Po in contracts).
POSITION_ROW = {'I': 'BTCUSDT', 'p': '1', 'Po': '1', 'OP': '64320.5', 'u': '0.607', 'l': '10', 'PI': '7001'}
# One REST positions row, with the `posId` the whitelist must keep off the wire.
REST_POSITION = {'instId': 'BTC-USDT-SWAP', 'posSide': 'short', 'pos': '1', 'avgPx': '64320.5', 'lever': '10',
                 'margin': '0.607', 'markPx': '64300', 'liqPx': '70000', 'posId': 'secret-pos-id'}


def quiet(clock, seconds):
    """A socket read that times out after `seconds` on the fake clock."""
    def read():
        clock.advance(seconds)
        raise WebSocketTimeoutException('no frame')
    return read


def test_a_position_frame_is_a_trigger_whatever_the_spelling_and_a_trade_frame_is_one_too():
    for table in ['Position', 'position', 'POSITION', ' Positions ']:
        assert deepcoin_stream.positions_trigger(json.loads(trade_frame(POSITION_ROW, table=table))) is True
    # A frame that names the table only in its action still counts (the venue's Position push is not captured here).
    assert deepcoin_stream.positions_trigger({'action': 'PushPosition', 'result': [{'data': POSITION_ROW}]}) is True
    # Every fill may have changed a position, so a Trade frame triggers the read as well.
    assert deepcoin_stream.positions_trigger(json.loads(trade_frame(dict(TRADE_ROW)))) is True
    for payload in [json.loads(trade_frame({}, table='Account')), json.loads(trade_frame({}, table='Order')),
                    {'result': 'nope'}, {'code': '0'}, None, []]:
        assert deepcoin_stream.positions_trigger(payload) is False
    # A Position frame is never a fill: the fills layer is untouched by it.
    assert deepcoin_stream.trade_fills(json.loads(trade_frame(POSITION_ROW, table='Position'))) == []
    assert deepcoin_stream.frame_tables(json.loads(trade_frame(POSITION_ROW, table='Position'))) == {'position'}


def test_a_forced_positions_read_bypasses_the_cache_takes_the_next_seq_and_keeps_pos_id_off(configured, monkeypatch,
                                                                                            no_venue_positions):
    monkeypatch.setattr(deepcoin_private, 'fetch_positions', lambda credentials: no_venue_positions.append(1) or
                        [dict(REST_POSITION)])
    monkeypatch.setattr(deepcoin_private, 'fetch_swap_ct_vals', lambda: {'BTC-USDT-SWAP': 0.001})
    assert deepcoin_stream.positions_snapshot() == (None, 0)
    assert deepcoin_stream.refresh_positions() == 1
    # A second forced read right away still reaches the venue (the worker owns the minimum interval, not the cache).
    assert deepcoin_stream.refresh_positions() == 2
    assert len(no_venue_positions) == 2
    snapshot, current = deepcoin_stream.positions_snapshot()
    assert current == 2 and snapshot['configured'] is True and snapshot['cached'] is False
    assert snapshot['positions'][0]['side'] == 'short' and snapshot['positions'][0]['qty'] == 0.001
    assert 'secret-pos-id' not in json.dumps(snapshot)
    # The forced read replaced the cache: the page's own read answers from it instead of reaching the venue again.
    assert deepcoin_private.read_positions()['cached'] is True
    assert len(no_venue_positions) == 2
    assert deepcoin_private.positions_age() is not None


def test_an_unconfigured_project_refreshes_nothing(project):
    assert deepcoin_stream.refresh_positions() == 0
    assert deepcoin_stream.positions_snapshot() == (None, 0)


def test_the_worker_reads_positions_on_connect_after_a_push_a_second_later_and_on_reconnect(monkeypatch):
    clock = FakeClock(1000.0)
    monkeypatch.setattr(deepcoin_stream, 'monotonic', clock.monotonic)
    monkeypatch.setattr(deepcoin_private, 'read_credentials', lambda folder=None: CREDENTIALS)
    monkeypatch.setattr(deepcoin_stream, 'acquire_listen_key', lambda credentials: LISTEN_KEY)
    monkeypatch.setattr(deepcoin_private, 'positions_age', lambda: None)
    reads = []
    stop = FakeStop()
    sockets = []

    def push_position():
        clock.advance(0.1)
        return trade_frame(POSITION_ROW, table='Position', action='PushPosition')

    def factory(url):
        socket = FakeSocket([], stop=stop if sockets else None)
        if not sockets:
            socket.script = [push_position, quiet(clock, 0.9), quiet(clock, 1.0), ConnectionError('fake drop')]
        else:
            socket.script = [quiet(clock, 1.0)]
        sockets.append(socket)
        return socket

    monkeypatch.setattr(deepcoin_stream, 'open_socket', factory)
    worker = deepcoin_stream.Worker(stop, sync=lambda inst_ids: None, refresh=lambda: reads.append(clock.value))
    assert worker.run() == 'stop'
    # 1000: the connect. 1000.1: the push asks for a read now, but the last read was 0.1 s ago, so it runs at 1001.0
    # (the socket read was shortened to wait just that long). 1002.0: the follow-up, one second after the previous
    # read. 1003.0: the reconnect's own read, again held behind the 1-second minimum interval.
    assert reads == pytest.approx([1000.0, 1001.0, 1002.0, 1003.0])
    assert stop.waits == [1.0]
    # The fills subscription is unchanged and a Position frame is never a fill.
    assert deepcoin_stream.realtime_fills(INST) == []
    for socket in sockets:
        assert [json.loads(text) for text in socket.sent] == [{'action': 'subscribe', 'tables': ['Trade', 'Position']}]


def test_a_burst_of_frames_is_two_reads_and_a_refused_read_does_not_drop_the_socket(monkeypatch):
    clock = FakeClock(1000.0)
    monkeypatch.setattr(deepcoin_stream, 'monotonic', clock.monotonic)
    monkeypatch.setattr(deepcoin_private, 'read_credentials', lambda folder=None: CREDENTIALS)
    monkeypatch.setattr(deepcoin_stream, 'acquire_listen_key', lambda credentials: LISTEN_KEY)
    monkeypatch.setattr(deepcoin_private, 'positions_age', lambda: None)
    reads = []

    def refresh():
        reads.append(clock.value)
        if len(reads) == 2:
            raise deepcoin_private.DeepcoinError('Deepcoin 限流（code 50000），稍后再试')

    def frame(table, row):
        def read():
            clock.advance(0.05)
            return trade_frame(row, table=table)
        return read

    stop = FakeStop()
    # The connect read happens at 1000; the Account / Trade / Order / Position frames of one order land 0.05 s apart.
    script = [quiet(clock, 2.0), frame('Account', {}), frame('Trade', dict(TRADE_ROW)), frame('Order', {}),
              frame('Position', POSITION_ROW)] + [quiet(clock, 0.5)] * 8
    socket = FakeSocket(script, stop=stop)
    monkeypatch.setattr(deepcoin_stream, 'open_socket', lambda url: socket)
    monkeypatch.setattr(deepcoin_stream, 'sync_instruments', lambda inst_ids: None)
    assert deepcoin_stream.Worker(stop, refresh=refresh).run() == 'stop'
    # The connect read, the read right after the first trigger (Trade; Account is none), and one follow-up a second
    # after the last trigger (Position):
    # the refused read in the middle was swallowed and the socket kept reading.
    assert reads == pytest.approx([1000.0, 1002.1, 1003.2])
    # The pushed fill still went into the layer exactly as before.
    assert [fill['tradeId'] for fill in deepcoin_stream.realtime_fills(INST)] == ['9001']


def test_a_read_elsewhere_holds_the_push_read_for_the_rest_of_the_second(monkeypatch):
    monkeypatch.setattr(deepcoin_private, 'positions_age', lambda: 0.4)
    worker = deepcoin_stream.Worker(FakeStop())
    assert worker._positions_ready_at(1000.0, 1000.0) == pytest.approx(1000.6)
    monkeypatch.setattr(deepcoin_private, 'positions_age', lambda: 5.0)
    assert worker._positions_ready_at(1000.0, 1000.0) == 1000.0


def test_a_waiting_positions_page_is_answered_at_once_woken_by_a_read_or_timed_out(monkeypatch):
    clock = FakeClock()
    monkeypatch.setattr(deepcoin_stream, 'monotonic', clock.monotonic)
    monkeypatch.setattr(deepcoin_private, 'read_positions', lambda force=False: {
        'configured': True, 'positions': [], 'fetched_at': 1794839800, 'cached': False})
    calls = []
    woken = []

    async def pause(seconds):
        calls.append(seconds)
        clock.advance(seconds)
        # One read arrives during the second look of the first wait, and never again.
        if len(calls) == 2 and not woken:
            woken.append(True)
            deepcoin_stream.refresh_positions()

    monkeypatch.setattr(deepcoin_stream, '_pause', pause)
    answer, current = asyncio.run(deepcoin_stream.wait_positions(0))
    assert current == 1 and answer['positions'] == [] and calls == [0.3, 0.3]
    # Already newer: at once, no sleep.
    calls.clear()
    assert asyncio.run(deepcoin_stream.wait_positions(0))[1] == 1 and calls == []
    # Nothing newer: the limit, which a page may shorten but never stretch past 25 seconds.
    start = clock.value
    assert asyncio.run(deepcoin_stream.wait_positions(1, timeout=3)) == (None, 1)
    assert clock.value - start == pytest.approx(3.0, abs=0.31)
    start = clock.value
    assert asyncio.run(deepcoin_stream.wait_positions(1, timeout=999))[0] is None
    assert clock.value - start == pytest.approx(deepcoin_stream.WAIT_LIMIT, abs=0.31)
    # A counter above the current one (a restarted Jesse) is answered from the start.
    calls.clear()
    assert asyncio.run(deepcoin_stream.wait_positions(50))[1] == 1 and calls == []


def test_a_stopped_worker_drops_the_snapshot_but_keeps_the_counter(monkeypatch):
    monkeypatch.setattr(deepcoin_private, 'read_positions', lambda force=False: {
        'configured': True, 'positions': [], 'fetched_at': 1, 'cached': False})
    deepcoin_stream.refresh_positions()
    stop = threading.Event()
    stop.set()
    deepcoin_stream._run_worker(stop)
    assert deepcoin_stream.positions_snapshot() == (None, 1)


def test_the_positions_wait_route_answers_a_read_at_once_and_never_the_pos_id(client, configured, monkeypatch):
    monkeypatch.setattr(deepcoin_stream, 'touch', lambda inst_id: True)
    monkeypatch.setattr(deepcoin_private, 'fetch_positions', lambda credentials: [dict(REST_POSITION)])
    monkeypatch.setattr(deepcoin_private, 'fetch_swap_ct_vals', lambda: {'BTC-USDT-SWAP': 0.001})
    deepcoin_stream.refresh_positions()
    response = client.post('/review/market/positions/wait', json={'after_seq': 0, 'timeout': 25}, headers=HEADERS)
    assert response.status_code == 200
    body = response.json()
    assert body['changed'] is True and body['seq'] == 1 and body['configured'] is True
    # Exactly the `/review/market/positions` answer, plus the counter.
    plain = client.post('/review/market/positions', json={}, headers=HEADERS).json()
    assert set(body) == set(plain) | {'seq', 'changed'}
    assert body['positions'] == plain['positions']
    assert 'posId' not in response.text and 'secret-pos-id' not in response.text
    for secret in SECRETS:
        assert secret not in response.text


def test_the_positions_wait_route_times_out_after_twenty_five_seconds(client, configured, monkeypatch):
    clock = FakeClock()
    monkeypatch.setattr(deepcoin_stream, 'monotonic', clock.monotonic)
    touched = []
    monkeypatch.setattr(deepcoin_stream, 'touch', lambda inst_id: touched.append(inst_id) or True)
    sleeps = []

    async def pause(seconds):
        sleeps.append(seconds)
        clock.advance(seconds)

    monkeypatch.setattr(deepcoin_stream, '_pause', pause)
    response = client.post('/review/market/positions/wait', json={'after_seq': 0}, headers=HEADERS)
    assert response.status_code == 200
    assert response.json() == {'configured': True, 'seq': 0, 'changed': False}
    assert len(sleeps) == 84 and touched == ['']
    # Every look pushed the idle deadline out, so a waiting positions page keeps the worker alive.
    assert deepcoin_stream.idle_deadline() == pytest.approx(clock.value + deepcoin_stream.IDLE_SECONDS, abs=0.31)


def test_the_positions_wait_route_without_a_key_starts_nothing_and_checks_its_body(client, project, monkeypatch):
    def never(*_args, **_kwargs):
        raise AssertionError('an unconfigured project must not reach the venue')

    monkeypatch.setattr(deepcoin_stream, 'open_socket', never)
    response = client.post('/review/market/positions/wait', json={'after_seq': 0}, headers=HEADERS)
    assert response.status_code == 200
    assert response.json() == {'configured': False, 'seq': 0, 'changed': False}
    assert deepcoin_stream.status()['state'] == 'off'
    # No body at all is the same as `after_seq: 0`.
    assert client.post('/review/market/positions/wait', headers=HEADERS).json()['configured'] is False
    for body in [{'after_seq': 'later'}, {'after_seq': 1, 'timeout': 'soon'}]:
        assert client.post('/review/market/positions/wait', json=body, headers=HEADERS).status_code == 400


def test_the_positions_wait_route_requires_the_dashboard_token(client):
    assert client.post('/review/market/positions/wait', json={'after_seq': 0}).status_code == 401


# --- A Position frame as an increment of the snapshot (T-h4c-push-direct) -----------------------------------------

def snapshot_of(rows, ct_vals=None):
    """An authoritative snapshot built exactly the way `read_positions` builds one (the same white list)."""
    return {'configured': True,
            'positions': deepcoin_private.parse_positions(rows, {'BTC-USDT-SWAP': 0.001} if ct_vals is None else ct_vals),
            'fetched_at': 1794839800, 'cached': False}


def test_a_position_frame_parses_an_open_and_a_close_and_drops_what_it_cannot_apply():
    payload = {'result': [
        {'table': 'Position', 'data': dict(POSITION_ROW, Po='3', PI='7001')},
        {'table': 'positions', 'data': [dict(POSITION_ROW, Po='0', PI='7002', p='0', OP='64000')]},
        {'table': 'Trade', 'data': dict(POSITION_ROW)},
        # Unknown instrument, unknown side, missing / negative contracts, junk rows: nothing is applied.
        {'table': 'Position', 'data': [dict(POSITION_ROW, I='BTCEUR'), dict(POSITION_ROW, p='9'),
                                       dict(POSITION_ROW, Po=None), dict(POSITION_ROW, Po='-1'), None, 'nope']},
        None,
        {'table': 'Position'},
    ]}
    assert deepcoin_stream.position_updates(payload) == [
        {'inst_id': INST, 'side': 'short', 'contracts': 3.0, 'avg_px': 64320.5, 'avg_px_str': '64320.5',
         'margin': 0.607, 'lever': 10.0, 'pos_id': '7001'},
        {'inst_id': INST, 'side': 'long', 'contracts': 0.0, 'avg_px': 64000.0, 'avg_px_str': '64000',
         'margin': 0.607, 'lever': 10.0, 'pos_id': '7002'},
    ]
    assert deepcoin_stream.position_updates(None) == []
    assert deepcoin_stream.position_updates({'result': 'nope'}) == []
    # A Trade frame still triggers the positions read, but it carries no position amounts.
    assert deepcoin_stream.position_updates(json.loads(trade_frame(dict(TRADE_ROW)))) == []


def test_a_pushed_open_is_applied_with_its_contract_value_and_never_with_its_pos_id():
    snapshot = snapshot_of([REST_POSITION])
    update = deepcoin_stream.parse_position_update(
        {'I': 'ETHUSDT', 'p': '0', 'Po': '2', 'OP': '3000', 'u': '0.6', 'l': '5', 'PI': 'new-1'})
    new, ids, changed = deepcoin_stream.apply_position_updates(
        snapshot, [update], {'ETH-USDT-SWAP': 0.01}, ['secret-pos-id'], now_ms=1794839900000)
    assert changed is True and ids == ['secret-pos-id', 'new-1']
    assert new is not snapshot and len(new['positions']) == 2
    assert new['positions'][-1] == {
        'inst_id': 'ETH-USDT-SWAP', 'symbol': 'ETHUSDT', 'side': 'long', 'contracts': 2.0, 'qty': 0.02,
        'avg_px': 3000.0, 'ct_val': 0.01, 'lever': 5.0, 'margin': 0.6, 'mark_px': 3000.0,
        'avg_px_str': '3000', 'liq_px_str': '', 'opened_ms': 1794839900000,
    }
    assert new['fetched_at'] == 1794839900
    # The snapshot the frame was folded into is left as it was (a page may still be reading it).
    assert len(snapshot['positions']) == 1
    # The exchange's `posId` / `PI` never becomes part of a row.
    assert 'posId' not in json.dumps(new) and 'secret-pos-id' not in json.dumps(new)
    assert 'PI' not in json.dumps(new)


def test_a_pushed_resize_and_close_are_applied_to_the_row_their_pos_id_names():
    snapshot = snapshot_of([REST_POSITION, dict(REST_POSITION, instId='ETH-USDT-SWAP', posSide='long', pos='5',
                                                avgPx='3000', posId='eth-1')],
                           {'BTC-USDT-SWAP': 0.001, 'ETH-USDT-SWAP': 0.01})
    resize = deepcoin_stream.parse_position_update(
        dict(POSITION_ROW, PI='secret-pos-id', Po='4', OP='64000', u='2.0', l='20'))
    new, ids, changed = deepcoin_stream.apply_position_updates(snapshot, [resize], None, ['secret-pos-id', 'eth-1'],
                                                              now_ms=1794839900000)
    assert changed is True and ids == ['secret-pos-id', 'eth-1']
    row = new['positions'][0]
    assert row['contracts'] == 4.0 and row['qty'] == 0.004
    assert row['avg_px_str'] == '64000' and row['avg_px'] == 64000.0
    assert row['margin'] == 2.0 and row['lever'] == 20.0
    # What the frame does not carry is kept: the mark and liquidation prices the REST read filled in.
    assert row['mark_px'] == 64300 and row['liq_px_str'] == '70000'
    close = deepcoin_stream.parse_position_update(dict(POSITION_ROW, PI='secret-pos-id', Po='0', OP='64000'))
    new, ids, changed = deepcoin_stream.apply_position_updates(new, [close], None, ids)
    assert changed is True and ids == ['eth-1']
    assert [row['inst_id'] for row in new['positions']] == ['ETH-USDT-SWAP']
    # A resize that changes nothing is not a change (no `seq` for the page to wake on).
    same = deepcoin_stream.parse_position_update(dict(POSITION_ROW, PI='eth-1', Po='5', OP='3000', u='0.607', l='10'))
    assert deepcoin_stream.apply_position_updates(new, [same], None, ids)[2] is False


def test_a_close_without_a_pos_id_removes_a_row_only_when_the_match_is_unambiguous():
    split = [dict(REST_POSITION, posId='a', pos='1', avgPx='64000'),
             dict(REST_POSITION, posId='b', pos='2', avgPx='65000')]
    snapshot = snapshot_of(split)
    unknown = deepcoin_stream.parse_position_update(dict(POSITION_ROW, PI='', Po='0', OP=''))
    new, ids, changed = deepcoin_stream.apply_position_updates(snapshot, [unknown], None, ['a', 'b'])
    # Two splits of the same side: one price-less close must not pick one of them.
    assert changed is False and new is snapshot and len(new['positions']) == 2
    # With the exchange's own avg-price string the split is named exactly.
    priced = deepcoin_stream.parse_position_update(dict(POSITION_ROW, PI='', Po='0', OP='65000'))
    new, ids, changed = deepcoin_stream.apply_position_updates(snapshot, [priced], None, ['a', 'b'])
    assert changed is True and ids == ['a']
    assert [row['avg_px_str'] for row in new['positions']] == ['64000']
    # A single row on that side is a unique match, so the price-less close removes it.
    single = snapshot_of([REST_POSITION])
    new, ids, changed = deepcoin_stream.apply_position_updates(single, [unknown], None, ['secret-pos-id'])
    assert changed is True and new['positions'] == [] and ids == []


def test_a_frame_without_an_authoritative_snapshot_changes_nothing():
    update = deepcoin_stream.parse_position_update(dict(POSITION_ROW, PI='new-1'))
    for snapshot in [None, {}, {'configured': False}, {'configured': True}, {'configured': True, 'positions': None},
                     {'configured': True, 'positions': 'nope'}]:
        new, ids, changed = deepcoin_stream.apply_position_updates(
            snapshot, [update], {'BTC-USDT-SWAP': 0.001}, ['x'])
        assert changed is False and new is snapshot and ids == ['x']
    # No update at all is not a change either, and the ids are handed back as they came.
    snapshot = snapshot_of([REST_POSITION])
    assert deepcoin_stream.apply_position_updates(snapshot, [], None, ['secret-pos-id']) == \
        (snapshot, ['secret-pos-id'], False)


def test_a_pushed_position_frame_moves_the_snapshot_before_the_rest_read_calibrates_it(monkeypatch, configured):
    clock = FakeClock(1000.0)
    monkeypatch.setattr(deepcoin_stream, 'monotonic', clock.monotonic)
    monkeypatch.setattr(deepcoin_private, 'positions_age', lambda: None)
    monkeypatch.setattr(deepcoin_private, 'fetch_positions', lambda credentials: [dict(REST_POSITION)])
    monkeypatch.setattr(deepcoin_private, 'fetch_swap_ct_vals',
                        lambda: {'BTC-USDT-SWAP': 0.001, 'ETH-USDT-SWAP': 0.01})
    # The contract-value map the push hot path may use: whatever the last REST read left in memory.
    monkeypatch.setitem(deepcoin_private._INSTRUMENTS_CACHE, 'ct_vals',
                        {'BTC-USDT-SWAP': 0.001, 'ETH-USDT-SWAP': 0.01})
    reads = []

    def refresh():
        reads.append(clock.value)
        return deepcoin_stream.refresh_positions()

    worker = deepcoin_stream.Worker(FakeStop(), sync=lambda inst_ids: None, refresh=refresh)
    # The authoritative snapshot first, exactly as the worker's connect read leaves it.
    assert deepcoin_stream.refresh_positions() == 1
    assert deepcoin_private.cached_position_ids() == ['secret-pos-id']
    # The ids are only handed back for the answer they belong to: a snapshot from another read gets none.
    assert deepcoin_private.cached_position_ids({'configured': True, 'positions': []}) == []
    snapshot, current = deepcoin_stream.positions_snapshot()
    assert current == 1 and [row['side'] for row in snapshot['positions']] == ['short']

    # One Position frame: the long is on the snapshot and the counter has moved, all without the REST read.
    opened = trade_frame(dict(POSITION_ROW, I='ETHUSDT', p='0', Po='2', OP='3000', u='0.6', l='5', PI='new-1'),
                         table='Position', action='PushPosition')
    assert worker._handle(opened) == ''
    assert reads == []
    snapshot, current = deepcoin_stream.positions_snapshot()
    assert current == 2 and deepcoin_stream.positions_seq() == 2
    assert [(row['inst_id'], row['side'], row['contracts'], row['qty']) for row in snapshot['positions']] == \
        [('BTC-USDT-SWAP', 'short', 1.0, 0.001), ('ETH-USDT-SWAP', 'long', 2.0, 0.02)]
    assert 'posId' not in json.dumps(snapshot) and 'secret-pos-id' not in json.dumps(snapshot)
    # Nothing to apply: a Trade frame moves no position, so the counter does not move either.
    assert worker._handle(trade_frame(dict(TRADE_ROW))) == ''
    assert deepcoin_stream.positions_seq() == 2

    # The REST read the frame scheduled still runs and is still the authority: it replaces the increment (the venue
    # only knows the short) and re-aligns the `posId` side channel.
    clock.advance(5.0)
    worker._flush_positions(clock.monotonic())
    assert len(reads) == 1
    snapshot, current = deepcoin_stream.positions_snapshot()
    assert current == 3 and [row['side'] for row in snapshot['positions']] == ['short']
    # That realignment is what lets the next frame close the row by its `posId`.
    closed = trade_frame(dict(POSITION_ROW, PI='secret-pos-id', Po='0'), table='Position', action='PushPosition')
    assert worker._handle(closed) == ''
    snapshot, current = deepcoin_stream.positions_snapshot()
    assert current == 4 and snapshot['positions'] == []

