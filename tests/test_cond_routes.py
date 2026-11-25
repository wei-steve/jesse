"""Conditional order routes (C4): auth, validation, idempotency, price checks, forced rehearsal, cancel, long poll.

The engine is a real `CondEngine` on a temp folder with a fake price feed and no threads; nothing opens a socket,
talks to the receiver or starts `caffeinate`.
"""
import asyncio
import time
from hashlib import sha256

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from jesse.controllers import review_controller
from jesse.services import auth, cond_engine, cond_model, deepcoin_ticker
from jesse.services.cond_candles import CondCandles
from jesse.services.cond_store import CondStore, CondStoreError
from tests.cond_fakes import FakeDeepcoin

PASSWORD = 'cond-routes-password'
HEADERS = {'Authorization': sha256(PASSWORD.encode('utf-8')).hexdigest()}
BASE = '/review/market/cond'


class FakeTicker:
    """Emits `FakeTicker.first_price` as soon as the engine creates it (None = the feed has produced nothing yet)."""
    first_price = 93000.0
    feed = 'ws'

    def __init__(self, on_price):
        self.on_price = on_price
        if FakeTicker.first_price is not None:
            on_price(FakeTicker.first_price, 'ws')

    def state(self):
        return FakeTicker.feed

    def stop(self, timeout=None):
        pass


class FakeKeepAwake:
    def set(self, on):
        pass


@pytest.fixture(autouse=True)
def reset_ticker():
    FakeTicker.first_price, FakeTicker.feed = 93000.0, 'ws'


@pytest.fixture
def engine(tmp_path, monkeypatch):
    built = cond_engine.CondEngine(store=CondStore(str(tmp_path)), ticker_factory=FakeTicker, signal=object(),
                                   notify=lambda text: None, keep_awake=FakeKeepAwake(), threaded=False)
    monkeypatch.setattr(cond_engine, '_ENGINE', built)
    monkeypatch.setattr(review_controller, 'COND_PRICE_WAIT_SECONDS', 0.3)
    monkeypatch.setattr(review_controller, 'COND_PRICE_POLL_SECONDS', 0.02)
    monkeypatch.setattr(review_controller, 'COND_WAIT_POLL_SECONDS', 0.02)
    # A REST read must never reach the network in a test.
    monkeypatch.setattr(deepcoin_ticker, 'fetch_rest_price', lambda symbol='BTCUSDT': None)
    yield built
    built.stop(0.1)


@pytest.fixture
def client(monkeypatch, engine):
    monkeypatch.setitem(auth.ENV_VALUES, 'PASSWORD', PASSWORD)
    app = FastAPI()

    @app.exception_handler(auth.InvalidAuthError)
    async def invalid_auth_handler(_request, _exc):
        return auth.unauthorized_response()

    app.include_router(review_controller.router)
    return TestClient(app)


def post(client, path, body=None):
    return client.post(f'{BASE}/{path}', json=body or {}, headers=HEADERS)


def create_body(client_id='cid-0001', price='93500', direction='up', **extra):
    return {'client_id': client_id, 'condition': {'kind': 'price', 'direction': direction, 'price': price},
            'action': {'type': 'open', 'side': 'long', 'qty_mode': 'fixed', 'qty': '0.05'}, 'dry_run': True, **extra}


# --- auth ---------------------------------------------------------------------------------------------------------
@pytest.mark.parametrize('path', ['list', 'create', 'cancel', 'update', 'preview', 'wait'])
def test_every_route_needs_the_login_token(client, path):
    assert client.post(f'{BASE}/{path}', json={}).status_code == 401
    assert client.post(f'{BASE}/{path}', json={}, headers={'Authorization': 'wrong'}).status_code == 401


# --- create -------------------------------------------------------------------------------------------------------
def test_create_starts_the_engine_waits_for_a_price_and_stores_an_armed_order(client, engine):
    assert engine.state == 'stopped'
    data = post(client, 'create', create_body()).json()
    assert data['ok'] is True and data['existing'] is False
    order = data['order']
    assert order['status'] == 'active' and order['armed'] is True
    assert order['condition']['price'] == '93500'
    assert order['summary'] and order['status_label'] == '等待触发'
    assert data['engine']['state'] == 'running' and data['engine']['feed'] == 'ws'
    assert data['price']['price'] == 93000.0
    assert engine.store.get(order['id']) is not None


def test_create_is_idempotent_on_client_id_even_after_the_price_crossed(client, engine):
    first = post(client, 'create', create_body()).json()
    FakeTicker.first_price = 99999.0
    engine._last_price = (99999.0, 'ws', int(time.time() * 1000))
    again = post(client, 'create', create_body()).json()
    assert again['ok'] is True and again['existing'] is True
    assert again['order']['id'] == first['order']['id']
    assert len(engine.store.list_orders()) == 1


def test_create_rejects_a_price_already_crossed(client, engine):
    up = post(client, 'create', create_body(price='92000', direction='up')).json()
    assert up['ok'] is False and up['reason'] == 'already_crossed' and '上方' in up['message']
    down = post(client, 'create', create_body('cid-0002', price='94000', direction='down')).json()
    assert down['ok'] is False and down['reason'] == 'already_crossed' and '下方' in down['message']
    exact = post(client, 'create', create_body('cid-0003', price='93000', direction='up')).json()
    assert exact['reason'] == 'already_crossed'
    assert engine.store.list_orders() == []


def test_create_rejects_when_the_feed_is_down(client, engine):
    FakeTicker.first_price, FakeTicker.feed = None, 'feed_down'
    data = post(client, 'create', create_body()).json()
    assert data['ok'] is False and data['reason'] == 'feed_down'
    assert engine.store.list_orders() == []


def test_create_falls_back_to_one_rest_read_when_the_socket_has_no_price_yet(client, engine, monkeypatch):
    FakeTicker.first_price = None
    monkeypatch.setattr(deepcoin_ticker, 'fetch_rest_price', lambda symbol='BTCUSDT': 93100.0)
    data = post(client, 'create', create_body(price='94000')).json()
    assert data['ok'] is True and data['price']['source'] == 'rest'
    crossed = post(client, 'create', create_body('cid-0002', price='93200', direction='down')).json()
    assert crossed['reason'] == 'already_crossed'


def test_create_without_any_price_is_feed_down(client, engine):
    FakeTicker.first_price = None  # socket silent and REST (stubbed) returns nothing
    data = post(client, 'create', create_body()).json()
    assert data['ok'] is False and data['reason'] == 'feed_down'


@pytest.mark.parametrize('mutate, reason', [
    (lambda b: b.update(client_id=''), 'invalid_client_id'),
    (lambda b: b['condition'].update(price='0'), 'invalid_price'),
    (lambda b: b['condition'].update(direction='sideways'), 'invalid_direction'),
    (lambda b: b['condition'].update(kind='indicator'), 'indicator_unsupported'),
    (lambda b: b['action'].update(qty='0.0005'), 'invalid_qty'),
    (lambda b: b.update(expires_hours=100), 'invalid_expires'),
])
def test_create_uses_the_model_validation(client, engine, mutate, reason):
    body = create_body()
    mutate(body)
    data = post(client, 'create', body).json()
    assert data['ok'] is False and data['reason'] == reason and data['message']
    assert engine.state == 'stopped'  # a bad request must not even start the engine


def test_create_enforces_the_active_order_limit(client, engine):
    for index in range(cond_model.MAX_ACTIVE_ORDERS):
        assert post(client, 'create', create_body(f'cid-{index:04d}')).json()['ok'] is True
    data = post(client, 'create', create_body('cid-9999')).json()
    assert data['ok'] is False and data['reason'] == 'too_many'


def test_create_forces_rehearsal_while_live_is_not_allowed(client, engine, monkeypatch):
    monkeypatch.setattr(cond_engine, 'LIVE_ALLOWED', False)
    data = post(client, 'create', create_body(dry_run=False)).json()
    assert data['order']['dry_run'] is True and data['dry_run'] is True and data['forced_dry_run'] is True
    assert engine.store.get(data['order']['id'])['dry_run'] is True
    missing = post(client, 'create', {k: v for k, v in create_body('cid-0002').items() if k != 'dry_run'}).json()
    assert missing['order']['dry_run'] is True


def test_create_honours_the_page_flag_only_when_the_engine_allows_live(client, engine, monkeypatch):
    monkeypatch.setattr(cond_engine, 'LIVE_ALLOWED', True)
    live = post(client, 'create', create_body(dry_run=False)).json()
    assert live['order']['dry_run'] is False and live['forced_dry_run'] is False
    rehearsal = post(client, 'create', create_body('cid-0002', dry_run=True)).json()
    assert rehearsal['order']['dry_run'] is True


def test_create_is_a_rehearsal_unless_the_page_asks_for_live(client, engine):
    # LIVE_ALLOWED is on (C14): only an explicit `dry_run: false` (the page's 实盘 switch, off on every page load) makes
    # a live order. A missing or non-boolean flag stays a rehearsal.
    assert cond_engine.LIVE_ALLOWED is True
    missing = post(client, 'create', {k: v for k, v in create_body('cid-0003').items() if k != 'dry_run'}).json()
    assert missing['order']['dry_run'] is True and missing['forced_dry_run'] is False
    for n, value in enumerate(['false', 0, None]):
        odd = post(client, 'create', create_body(f'cid-01{n:02d}', price=str(93500 + n), dry_run=value)).json()
        assert odd['order']['dry_run'] is True, value
    live = post(client, 'create', create_body('cid-0004', price='93600', dry_run=False)).json()
    assert live['order']['dry_run'] is False


def test_create_warns_when_the_trigger_is_very_close(client, engine):
    data = post(client, 'create', create_body(price='93010')).json()
    assert data['ok'] is True and 'warning' in data
    assert 'warning' not in post(client, 'create', create_body('cid-0002', price='95000')).json()


def test_create_refuses_when_another_process_runs_the_engine(client, engine, monkeypatch):
    monkeypatch.setattr(engine.store, 'acquire_engine_lock', lambda: False)
    data = post(client, 'create', create_body()).json()
    assert data['ok'] is False and data['reason'] == 'engine_unavailable'
    assert engine.store.list_orders() == []


def test_a_damaged_orders_file_is_an_error_response_not_a_500(client, engine, tmp_path):
    (tmp_path / 'conditional-orders.json').write_text('{ not json', encoding='utf-8')
    for path, body in (('list', {}), ('create', create_body()), ('cancel', {'id': 'abcdefghijkl'}),
                       ('update', {'id': 'abcdefghijkl', 'price': '94000'})):
        response = post(client, path, body)
        assert response.status_code == 200
        assert response.json()['ok'] is False and response.json()['reason'] == 'store_error'


def test_a_store_error_while_saving_is_reported_not_raised(client, engine, monkeypatch):
    def broken(*_args, **_kwargs):
        raise CondStoreError('disk full')

    monkeypatch.setattr(engine.store, 'create', broken)
    data = post(client, 'create', create_body()).json()
    assert data['ok'] is False and data['reason'] == 'store_error'


# --- list ---------------------------------------------------------------------------------------------------------
def test_list_returns_orders_and_engine_state(client, engine):
    empty = post(client, 'list').json()
    assert empty['ok'] is True and empty['orders'] == []
    assert empty['engine']['state'] == 'stopped' and empty['engine']['live_allowed'] is True
    first = post(client, 'create', create_body()).json()['order']
    done = post(client, 'create', create_body('cid-0002', price='95000')).json()['order']
    post(client, 'cancel', {'id': done['id']})
    active_only = post(client, 'list').json()
    assert [o['id'] for o in active_only['orders']] == [first['id']]
    assert active_only['engine']['state'] == 'running'
    everything = post(client, 'list', {'include_closed': True, 'limit': 1}).json()
    assert len(everything['orders']) == 1


# --- cancel -------------------------------------------------------------------------------------------------------
def test_cancel_only_works_on_active_orders(client, engine):
    order = post(client, 'create', create_body()).json()['order']
    cancelled = post(client, 'cancel', {'id': order['id']}).json()
    assert cancelled['ok'] is True and cancelled['order']['status'] == 'cancelled'
    again = post(client, 'cancel', {'id': order['id']}).json()
    assert again['ok'] is False and again['reason'] == 'not_active'
    missing = post(client, 'cancel', {'id': 'zzzzzzzzzzzz'}).json()
    assert missing['ok'] is False and missing['reason'] == 'not_found'


def test_cancel_refuses_an_order_that_already_triggered(client, engine):
    order = post(client, 'create', create_body()).json()['order']
    engine.store.transition(order['id'], cond_model.TRIGGERING, detail='test')
    data = post(client, 'cancel', {'id': order['id']}).json()
    assert data['ok'] is False and data['reason'] == 'not_active'
    assert engine.store.get(order['id'])['status'] == 'triggering'


# --- update: moving a waiting order's trigger (dragging its line) ---------------------------------------------------
def test_update_moves_a_price_order_and_saves_it(client, engine):
    order = post(client, 'create', create_body(price='95000')).json()['order']
    data = post(client, 'update', {'id': order['id'], 'price': '94000'}).json()
    assert data['ok'] is True
    saved = engine.store.get(order['id'])
    assert saved['condition'] == {'kind': 'price', 'direction': 'up', 'price': '94000'}
    assert saved['armed'] is True and saved['status'] == 'active'  # re-armed against the fresh trigger
    assert data['order']['summary'].startswith('价格上穿 94000')
    assert data['order']['status_label'] == '等待触发'
    assert data['price']['price'] == 93000.0 and data['engine']['state'] == 'running'
    assert 'warning' not in data
    assert len(engine.store.list_orders()) == 1  # moved, not re-created


def test_update_flips_the_direction_across_the_current_price(client, engine):
    order = post(client, 'create', create_body(price='95000')).json()['order']
    # 'up' with the trigger below 93000 would already be crossed; 'down' with it below is a fresh wait.
    data = post(client, 'update', {'id': order['id'], 'price': '91000', 'direction': 'down'}).json()
    assert data['ok'] is True and data['order']['condition']['direction'] == 'down'
    assert data['order']['summary'].startswith('价格下穿 91000')
    assert engine.store.get(order['id'])['condition'] == {'kind': 'price', 'direction': 'down', 'price': '91000'}


def test_update_refuses_a_trigger_the_price_has_already_crossed(client, engine):
    order = post(client, 'create', create_body(price='95000')).json()['order']
    for body in ({'price': '92000'}, {'price': '92000', 'direction': 'up'}, {'price': '94000', 'direction': 'down'}):
        data = post(client, 'update', {'id': order['id'], **body}).json()
        assert data['ok'] is False and data['reason'] == 'already_crossed'
        assert data['message'] and data['price'] == 93000.0
        assert data['engine']['state'] == 'running'
    # Nothing was written: the order still waits for its original trigger (no instant misfire on release).
    assert engine.store.get(order['id'])['condition'] == {'kind': 'price', 'direction': 'up', 'price': '95000'}


def test_update_warns_when_the_new_trigger_is_very_close(client, engine):
    order = post(client, 'create', create_body(price='95000')).json()['order']
    near = post(client, 'update', {'id': order['id'], 'price': '93010'}).json()
    assert near['ok'] is True and near['warning'] == '离现价很近，可能马上触发'
    assert 'warning' not in post(client, 'update', {'id': order['id'], 'price': '95000'}).json()


def test_update_only_works_on_a_waiting_order(client, engine):
    order = post(client, 'create', create_body(price='95000')).json()['order']
    missing = post(client, 'update', {'id': 'zzzzzzzzzzzz', 'price': '94000'}).json()
    assert missing['ok'] is False and missing['reason'] == 'not_found'
    post(client, 'cancel', {'id': order['id']})
    cancelled = post(client, 'update', {'id': order['id'], 'price': '94000'}).json()
    assert cancelled['ok'] is False and cancelled['reason'] == 'not_active'
    assert engine.store.get(order['id'])['condition']['price'] == '95000'


def test_update_uses_the_model_validation(client, engine):
    order = post(client, 'create', create_body(price='95000')).json()['order']
    cases = [({}, 'invalid_price'), ({'price': '0'}, 'invalid_price'), ({'price': '94000.555'}, 'invalid_price'),
             ({'price': '94000', 'direction': 'sideways'}, 'invalid_direction'),
             ({'offset': {'mode': 'touch'}}, 'invalid_price')]
    for body, reason in cases:
        data = post(client, 'update', {'id': order['id'], **body}).json()
        assert data['ok'] is False and data['reason'] == reason and data['message']
    assert engine.store.get(order['id'])['condition']['price'] == '95000'


def test_update_without_a_price_is_feed_down(client, engine):
    order = post(client, 'create', create_body(price='95000')).json()['order']
    FakeTicker.feed = 'feed_down'
    data = post(client, 'update', {'id': order['id'], 'price': '94000'}).json()
    assert data['ok'] is False and data['reason'] == 'feed_down'
    assert engine.store.get(order['id'])['condition']['price'] == '95000'


def test_update_moves_an_indicator_orders_offset(client, engine, venue):
    line = sma20_at(93000.0)
    order = post(client, 'create', indicator_body()).json()['order']
    moved = post(client, 'update', {'id': order['id'],
                                    'offset': {'mode': 'below', 'unit': 'abs', 'value': '100'}}).json()
    assert moved['ok'] is True
    # Armed against the engine's own line, like create: the trigger is the line minus 100, not the page's number.
    assert moved['line_value'] == line and moved['target'] == line - 100 and moved['bars_used'] == 110
    assert moved['order']['condition']['offset'] == {'mode': 'below', 'unit': 'abs', 'value': '100'}
    assert moved['order']['condition']['line'] == 'SMA:20'
    assert moved['order']['summary'].startswith('SMA(20) · 15m 下浮 100 下穿')
    assert engine.store.get(order['id'])['condition']['offset']['value'] == '100'


def test_update_refuses_an_indicator_trigger_already_crossed(client, engine, venue):
    order = post(client, 'create', indicator_body()).json()['order']
    data = post(client, 'update', {'id': order['id'], 'direction': 'up',
                                   'offset': {'mode': 'above', 'unit': 'abs', 'value': '100'}}).json()
    assert data['ok'] is False and data['reason'] == 'already_crossed'
    assert 'SMA(20) · 15m 的触发价' in data['message']
    assert engine.store.get(order['id'])['condition'] == order['condition']


def test_update_indicator_refused_without_usable_candles(client, engine, venue):
    order = post(client, 'create', indicator_body()).json()['order']
    engine.candles = CondCandles(fetch=venue.fetch)  # a fresh cache, so this update has to read the chart again
    venue.fail = RuntimeError('从 Deepcoin 取数据失败（HTTP 502）')
    data = post(client, 'update', {'id': order['id'],
                                   'offset': {'mode': 'below', 'unit': 'abs', 'value': '100'}}).json()
    assert data['ok'] is False and data['reason'] == 'candles_failed'
    assert engine.store.get(order['id'])['condition'] == order['condition']


# --- preview ------------------------------------------------------------------------------------------------------
def test_preview_reports_price_target_and_distance_without_starting_anything(client, engine, monkeypatch):
    monkeypatch.setattr(deepcoin_ticker, 'fetch_rest_price', lambda symbol='BTCUSDT': 93000.0)
    data = post(client, 'preview', {'condition': {'kind': 'price', 'direction': 'up', 'price': '93500'}}).json()
    assert data['ok'] is True and data['price'] == 93000.0 and data['target'] == 93500.0
    assert data['side'] == 'below' and data['distance'] == 500.0 and data['crossed'] is False
    assert data['distance_pct'] == pytest.approx(500 / 93500 * 100)
    assert engine.state == 'stopped'
    bad = post(client, 'preview', {'condition': {'kind': 'price', 'direction': 'up', 'price': 'x'}}).json()
    assert bad['ok'] is False and bad['reason'] == 'invalid_price'
    assert post(client, 'preview', {'condition': None}).json()['reason'] == 'invalid_condition'


def test_preview_without_a_price_is_feed_down(client, engine):
    data = post(client, 'preview', {'condition': {'kind': 'price', 'direction': 'up', 'price': '93500'}}).json()
    assert data['ok'] is False and data['reason'] == 'feed_down'


# --- indicator conditions (C8) ------------------------------------------------------------------------------------
# A fake Deepcoin on the real clock with every close at 90000: SMA20 with the price 93000 as the forming close is
# (19 * 90000 + 93000) / 20 = 90150.
@pytest.fixture
def venue(engine):
    fake = FakeDeepcoin(time.time)
    engine.candles = CondCandles(fetch=fake.fetch)
    return fake


def sma20_at(price):
    total = 0.0
    for value in [90000.0] * 19 + [price]:
        total += value
    return total / 20


def indicator_condition(direction='down', **over):
    condition = {'kind': 'indicator', 'direction': direction, 'source': 'deepcoin', 'market': 'swap',
                 'symbol': 'BTC-USDT-SWAP', 'timeframe': '15m', 'indicator': {'type': 'SMA', 'period': 20},
                 'tail_bars': 110, 'offset': {'mode': 'touch'}}
    condition.update(over)
    return condition


def indicator_body(client_id='ind-0001', **over):
    return {'client_id': client_id, 'condition': indicator_condition(**over),
            'action': {'type': 'open', 'side': 'short', 'qty_mode': 'fixed', 'qty': '0.05'}, 'dry_run': True}


def test_preview_of_an_indicator_line(client, engine, venue, monkeypatch):
    monkeypatch.setattr(deepcoin_ticker, 'fetch_rest_price', lambda symbol='BTCUSDT': 93000.0)
    condition = indicator_condition(offset={'mode': 'above', 'unit': 'abs', 'value': '100'})
    data = post(client, 'preview', {'condition': condition}).json()
    assert data['ok'] is True
    assert data['line_value'] == sma20_at(93000.0) and data['target'] == sma20_at(93000.0) + 100
    assert data['distance'] == pytest.approx(93000.0 - (sma20_at(93000.0) + 100))
    assert data['side'] == 'above' and data['crossed'] is False and data['bars_used'] == 110
    assert data['line'] == 'SMA:20' and data['label'] == 'SMA(20) · 15m' and data['tail_bars'] == 110
    assert data['forming_time'] % 900 == 0
    assert engine.state == 'stopped'  # preview reads the candles, it starts nothing


def test_preview_refuses_a_line_of_another_source(client, engine, venue, monkeypatch):
    monkeypatch.setattr(deepcoin_ticker, 'fetch_rest_price', lambda symbol='BTCUSDT': 93000.0)
    data = post(client, 'preview', {'condition': indicator_condition(source='binance')}).json()
    assert data['ok'] is False and data['reason'] == 'indicator_unsupported' and 'Deepcoin' in data['message']
    assert venue.calls == []


def test_preview_with_too_little_history(client, engine, venue, monkeypatch):
    monkeypatch.setattr(deepcoin_ticker, 'fetch_rest_price', lambda symbol='BTCUSDT': 93000.0)
    venue.history_bars = 60
    data = post(client, 'preview', {'condition': indicator_condition()}).json()
    assert data['ok'] is False and data['reason'] == 'candles_short' and 'K 线不足' in data['message']


def test_preview_when_candles_cannot_be_read(client, engine, venue, monkeypatch):
    monkeypatch.setattr(deepcoin_ticker, 'fetch_rest_price', lambda symbol='BTCUSDT': 93000.0)
    venue.fail = RuntimeError('从 Deepcoin 取数据失败（HTTP 502）')
    data = post(client, 'preview', {'condition': indicator_condition()}).json()
    assert data['ok'] is False and data['reason'] == 'candles_failed' and 'HTTP 502' in data['message']


def test_create_indicator_order_armed_against_the_engines_line(client, engine, venue):
    data = post(client, 'create', indicator_body()).json()  # down cross; price 93000 is above the line
    assert data['ok'] is True
    assert data['line_value'] == sma20_at(93000.0) and data['target'] == sma20_at(93000.0)
    assert data['bars_used'] == 110 and data['dry_run'] is True
    order = data['order']
    assert order['condition']['line'] == 'SMA:20' and order['armed'] is True
    assert order['summary'].startswith('SMA(20) · 15m 下穿 → 市价做空 0.05 BTC')
    # Once the engine has judged a price, the list shows the line it follows right now.
    engine._on_price(92000.0, 'ws')
    listed = post(client, 'list').json()['orders'][0]
    assert listed['runtime']['line_value'] == sma20_at(92000.0) and listed['runtime']['paused'] is None
    assert listed['runtime']['target'] == sma20_at(92000.0)


def test_create_indicator_already_crossed(client, engine, venue):
    data = post(client, 'create', indicator_body(direction='up')).json()
    assert data['ok'] is False and data['reason'] == 'already_crossed'
    assert 'SMA(20) · 15m 的触发价' in data['message'] and '上方' in data['message']
    assert data['line_value'] == sma20_at(93000.0)
    assert engine.store.list_orders() == []


def test_create_indicator_refused_without_usable_candles(client, engine, venue):
    venue.history_bars = 60
    short = post(client, 'create', indicator_body()).json()
    assert short['ok'] is False and short['reason'] == 'candles_short'
    venue.history_bars, venue.fail = 20000, RuntimeError('timeout')
    engine.candles = CondCandles(fetch=venue.fetch)
    failed = post(client, 'create', indicator_body('ind-0002')).json()
    assert failed['ok'] is False and failed['reason'] == 'candles_failed'
    assert engine.store.list_orders() == []


def test_create_indicator_with_a_stale_tail_bars(client, engine, venue):
    data = post(client, 'create', indicator_body(tail_bars=100)).json()
    assert data['ok'] is False and data['reason'] == 'invalid_tail_bars'
    assert engine.state == 'stopped'


# --- wait ---------------------------------------------------------------------------------------------------------
def test_wait_times_out_with_no_events(client, engine):
    started = time.monotonic()
    data = post(client, 'wait', {'since': 0, 'wait': 0.2}).json()
    assert data['ok'] is True and data['events'] == [] and data['seq'] == 0
    assert 0.15 <= time.monotonic() - started < 2


def test_wait_returns_events_at_once_and_only_newer_ones(client, engine):
    order = {'id': 'abcdefghijkl', 'status': 'done'}
    engine._event(order, 'done', '第一条')
    engine._event(order, 'done', '第二条')
    started = time.monotonic()
    data = post(client, 'wait', {'since': 1, 'wait': 20}).json()
    assert time.monotonic() - started < 2
    assert [e['text'] for e in data['events']] == ['第二条'] and data['seq'] == 2


def test_wait_wakes_up_for_an_event_that_arrives_while_waiting(engine, monkeypatch):
    monkeypatch.setattr(review_controller, 'COND_WAIT_POLL_SECONDS', 0.02)

    async def scenario():
        request = review_controller.CondWaitJson(since=0, wait=5)
        task = asyncio.ensure_future(review_controller.market_cond_wait(request))
        await asyncio.sleep(0.1)
        assert not task.done()  # parked on asyncio.sleep, holding no thread
        engine._event({'id': 'abcdefghijkl', 'status': 'done'}, 'done', '到了')
        return await asyncio.wait_for(task, 2)

    response = asyncio.run(scenario())
    assert b'\\u5230\\u4e86' in response.body or '到了'.encode('utf-8') in response.body


def test_wait_answers_at_once_when_the_page_is_ahead_of_a_restarted_engine(client, engine):
    started = time.monotonic()
    data = post(client, 'wait', {'since': 500, 'wait': 20}).json()
    assert time.monotonic() - started < 2
    assert data['seq'] == 0 and data['events'] == []


def test_wait_caps_the_wait_and_rejects_a_non_numeric_since(client, engine, monkeypatch):
    monkeypatch.setattr(review_controller, 'COND_WAIT_MAX_SECONDS', 0.1)
    started = time.monotonic()
    assert post(client, 'wait', {'since': 0, 'wait': 999}).json()['ok'] is True
    assert time.monotonic() - started < 2
    assert post(client, 'wait', {'since': 'abc'}).status_code == 400
