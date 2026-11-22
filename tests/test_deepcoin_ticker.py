"""The backend Deepcoin price feed with a fake socket, a fake clock and a fake REST reader: nothing opens a connection."""
import json

import pytest
from websocket import WebSocketTimeoutException

from jesse.services import deepcoin_ticker as dt


def push(price, code='BTCUSDT'):
    return json.dumps({'a': 'PO', 'r': [{'d': {'I': code, 'N': str(price), 'O': '100'}}]})


class Clock:
    def __init__(self):
        self.now = 1000.0

    def __call__(self):
        return self.now


class FakeSocket:
    """`frames` are returned one per recv(); None raises the read timeout, an Exception instance is raised."""

    def __init__(self, frames=()):
        self.frames = list(frames)
        self.sent = []
        self.closed = False

    def send(self, data):
        self.sent.append(data)

    def recv(self):
        if not self.frames:
            raise WebSocketTimeoutException()
        item = self.frames.pop(0)
        if item is None:
            raise WebSocketTimeoutException()
        if isinstance(item, Exception):
            raise item
        return item

    def close(self):
        self.closed = True


class Rig:
    def __init__(self, sockets=(), rest=None):
        self.clock = Clock()
        self.sockets = list(sockets)
        self.connects = 0
        self.rest_calls = 0
        self.rest_values = list(rest or [])
        self.prices = []
        self.ticker = dt.DeepcoinTicker(lambda p, s, t: self.prices.append((p, s)), connect=self._connect,
                                        rest_price=self._rest, clock=self.clock)
        self.ticker._stop.wait = lambda timeout=None: False  # a fake clock never sleeps

    def _connect(self):
        self.connects += 1
        item = self.sockets.pop(0) if self.sockets else None
        if item is None or isinstance(item, Exception):
            raise item or OSError('down')
        return item

    def _rest(self, symbol):
        self.rest_calls += 1
        value = self.rest_values.pop(0) if self.rest_values else None
        if isinstance(value, Exception):
            raise value
        return value

    def tick(self, advance=0.0, times=1):
        for _ in range(times):
            self.clock.now += advance
            self.ticker.tick()


def test_subscribe_frame_matches_the_page():
    frame = json.loads(dt.subscribe_frame('BTC-USDT-SWAP'))
    assert frame == {'SendTopicAction': {'Action': '1', 'FilterValue': 'DeepCoin_BTCUSDT', 'LocalNo': 111,
                                         'ResumeNo': -1, 'TopicID': '7'}}


def test_parse_price():
    assert dt.parse_price(push(93500.5)) == 93500.5
    assert dt.parse_price(push(93500, code='ETHUSDT')) is None
    assert dt.parse_price('{"a":"PO","r":[{"d":{"I":"ETHUSDT","N":"1"}},{"d":{"I":"BTCUSDT","N":"2"}}]}') == 2
    for raw in ('pong', 'not json', '{"a":"PO"}', '{"a":"K","r":[]}', push(0), push(-5), push('nan'), push('abc'),
                '{"a":"PO","r":[1,null]}', '[]'):
        assert dt.parse_price(raw) is None


def test_connect_sends_subscription_and_emits_ws_price():
    sock = FakeSocket([push(100)])
    rig = Rig([sock])
    rig.tick()
    assert json.loads(sock.sent[0])['SendTopicAction']['FilterValue'] == 'DeepCoin_BTCUSDT'
    assert rig.prices == [(100.0, 'ws')]
    assert rig.ticker.state() == 'ws'
    assert rig.ticker.latest()[:2] == (100.0, 'ws')


def test_ping_every_ten_seconds():
    sock = FakeSocket([push(100)] + [push(100)] * 30)
    rig = Rig([sock])
    rig.tick()
    rig.tick(9)
    assert 'ping' not in sock.sent
    rig.tick(1.5)
    assert sock.sent.count('ping') == 1
    rig.tick(10)
    assert sock.sent.count('ping') == 2


def test_thirty_seconds_of_silence_reconnects():
    first, second = FakeSocket([push(100)]), FakeSocket([push(101)])
    rig = Rig([first, second], rest=[100.0] * 50)
    rig.tick()
    rig.tick(15)
    rig.tick(15)
    assert not first.closed
    rig.tick(1)
    assert first.closed and rig.connects == 1
    rig.tick(1.2)  # first retry delay is 1 second
    assert rig.connects == 2
    assert rig.prices[-1] == (101.0, 'ws')


def test_backoff_sequence_and_reset_after_a_message():
    rig = Rig()
    delays = []
    for _ in range(8):
        before = rig.ticker._next_connect
        rig.clock.now = max(rig.clock.now, before)
        rig.ticker.tick()
        delays.append(round(rig.ticker._next_connect - rig.clock.now, 3))
    assert delays == [1, 2, 5, 10, 30, 60, 60, 60]
    rig.sockets.append(FakeSocket([push(100)]))
    rig.clock.now = rig.ticker._next_connect
    rig.ticker.tick()
    assert rig.ticker._failures == 0


def test_connect_alone_does_not_reset_backoff():
    rig = Rig([FakeSocket([None])])
    rig.ticker._failures = 3
    rig.tick()
    assert rig.ticker._failures == 3


def test_read_error_and_close_reconnect():
    for frame in (OSError('reset'), ''):
        sock = FakeSocket([frame])
        rig = Rig([sock])
        rig.tick()
        assert sock.closed and rig.ticker._socket is None
        assert rig.ticker._next_connect > rig.clock.now


def test_rest_takes_over_after_five_quiet_seconds_every_two_seconds():
    rig = Rig([FakeSocket([push(100)])], rest=[100.5, 100.6, 100.7, 100.8])
    rig.tick()
    rig.tick(3)
    assert rig.rest_calls == 0
    rig.tick(3)  # 6 seconds since the last ws price
    assert rig.rest_calls == 1 and rig.prices[-1] == (100.5, 'rest')
    assert rig.ticker.state() == 'rest'
    rig.tick(1)
    assert rig.rest_calls == 1
    rig.tick(1.5)
    assert rig.rest_calls == 2


def test_rest_before_first_ws_price_and_with_socket_down():
    rig = Rig(rest=[200.0, 200.1])
    rig.tick()
    assert rig.rest_calls == 0  # not stale yet
    rig.tick(6)
    assert rig.prices == [(200.0, 'rest')]


def test_ws_recovery_stops_rest():
    sock = FakeSocket([push(100)] + [None] * 20)
    rig = Rig([sock], rest=[100.2] * 50)
    rig.tick()
    rig.tick(6)
    assert rig.rest_calls == 1
    sock.frames.insert(0, push(100.3))
    rig.tick(0.1)
    calls = rig.rest_calls
    rig.tick(2.5)
    assert rig.rest_calls == calls and rig.ticker.state() == 'ws'


def test_rest_failure_is_swallowed():
    rig = Rig(rest=[RuntimeError('boom'), None])
    rig.tick(6)
    rig.tick(2.5)
    assert rig.prices == []


def test_feed_down_after_ten_seconds_without_any_price():
    rig = Rig(rest=[None] * 20)
    rig.tick()
    assert rig.ticker.state() == 'starting'
    rig.tick(11)
    assert rig.ticker.state() == 'feed_down'
    rig.rest_values = [100.0]
    rig.tick(2.5)
    assert rig.ticker.state() == 'rest'


def test_bad_print_is_held_back_and_dropped_when_price_returns():
    prices = [100, 100.1, 99.9] + [100, 130, 100.2]
    rig = Rig([FakeSocket([push(p) for p in prices])])
    rig.tick(times=len(prices))
    assert [p for p, _ in rig.prices] == [100, 100.1, 99.9, 100, 100.2]


def test_real_gap_is_accepted_on_the_second_print():
    f = dt.PriceFilter()
    assert [f.accept(p) for p in (100, 100, 90, 90.5, 90.6)] == [True, True, False, True, True]
    # after the gap the median is the new level, so a return to 100 is itself a lone jump
    assert f.accept(100) is False


def test_two_different_far_prints_are_both_held():
    f = dt.PriceFilter()
    f.accept(100)
    assert [f.accept(p) for p in (130, 70, 100.5)] == [False, False, True]


def test_three_percent_is_the_boundary():
    f = dt.PriceFilter()
    f.accept(100)
    assert f.accept(103) is True
    f2 = dt.PriceFilter()
    f2.accept(100)
    assert f2.accept(103.5) is False


def test_rest_prices_go_through_the_same_filter():
    rig = Rig(rest=[100.0, 150.0, 100.1])
    rig.tick(6)
    rig.tick(2.5)
    rig.tick(2.5)
    assert [p for p, _ in rig.prices] == [100.0, 100.1]


def test_stop_closes_socket():
    sock = FakeSocket([push(100)])
    rig = Rig([sock])
    rig.tick()
    rig.ticker.stop()
    assert sock.closed
