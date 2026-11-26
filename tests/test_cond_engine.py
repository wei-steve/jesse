"""Conditional order engine (C3) with a fake clock, a fake price feed and a fake receiver.

Nothing here opens a socket, talks to the receiver, publishes MQTT or starts `caffeinate`: every side effect is injected.
"""
import json
import os
import sys
import threading
import time

import pytest

from jesse.services import cond_candles
from jesse.services import cond_engine as ce
from jesse.services import cond_model as m
from jesse.services.cond_candles import CondCandles
from jesse.services.cond_store import CondStore
from tests.cond_fakes import FakeDeepcoin

T0 = 1_763_800_000_000


class Clock:
    def __init__(self):
        self.ms = T0
        self.mono = 1000.0

    def now_ms(self):
        return self.ms

    def monotonic(self):
        return self.mono

    def advance(self, seconds):
        self.ms += int(seconds * 1000)
        self.mono += seconds

    def wait(self, seconds):
        self.advance(seconds)
        return False


class FakeTicker:
    def __init__(self, on_price):
        self.on_price = on_price
        self.feed_state = 'ws'
        self.stopped = False

    def tick(self):
        pass

    def state(self):
        return self.feed_state

    def stop(self, timeout=None):
        self.stopped = True


class FakeSignal:
    """Receiver stand-in. `statuses` are returned by get_status in order (the last one repeats)."""

    def __init__(self):
        self.health = {'configured': True, 'ok': True, 'blocking': []}
        self.receipt = {'configured': True, 'ok': True, 'status': 'queued', 'reason': ''}
        self.statuses = [{'status': 'done', 'detail': 'dry_run matches=1'}]
        self.sent = []
        self.status_calls = []

    def get_health(self):
        return dict(self.health)

    def send_intent(self, intent):
        self.sent.append(dict(intent))
        return dict(self.receipt, id=intent['id'])

    def get_status(self, signal_id):
        self.status_calls.append(signal_id)
        answer = self.statuses.pop(0) if len(self.statuses) > 1 else self.statuses[0]
        return {'configured': True, 'id': signal_id, **answer}


class FakeKeepAwake:
    def __init__(self):
        self.calls = []

    def set(self, on):
        self.calls.append(on)


class Harness:
    def __init__(self, tmp_path, **engine_kwargs):
        self.clock = Clock()
        self.store = CondStore(str(tmp_path / 'storage'))
        self.signal = FakeSignal()
        self.notes = []
        self.keep_awake = FakeKeepAwake()
        self.balance = {'configured': True, 'balance': {'ccy': 'USDT', 'bal': '3080'}}
        self.positions = {'configured': True, 'positions': []}
        self.position_reads = 0
        self.ticker = None
        self.kwargs = engine_kwargs
        self.engine = None

    def _ticker(self, on_price):
        self.ticker = FakeTicker(on_price)
        return self.ticker

    def _balance(self):
        if isinstance(self.balance, Exception):
            raise self.balance
        return self.balance

    def _positions(self):
        self.position_reads += 1
        answer = self.positions() if callable(self.positions) else self.positions
        if isinstance(answer, Exception):
            raise answer
        return answer

    def make_engine(self):
        return ce.CondEngine(self.store, ticker_factory=self._ticker, signal=self.signal,
                             read_balance=self._balance, read_positions=self._positions, notify=self.notes.append,
                             keep_awake=self.keep_awake, now_ms=self.clock.now_ms, monotonic=self.clock.monotonic,
                             wait=self.clock.wait, threaded=False, **self.kwargs)

    def start(self):
        self.engine = self.make_engine()
        assert self.engine.start()
        return self.engine

    def create(self, direction='up', price='93500', action=None, n=1, **over):
        body = {'client_id': f'client-{n:04d}',
                'condition': {'kind': 'price', 'direction': direction, 'price': price},
                'action': action or {'type': 'open', 'side': 'long', 'qty_mode': 'fixed', 'qty': '0.05'},
                'dry_run': True}
        body.update(over)
        result = self.store.create(body, self.clock.ms)
        assert result['ok'], result
        return result['order']['id']

    def price(self, value, after=0.5, source='ws'):
        """Advance the clock, deliver one price through the feed callback, run the queued jobs."""
        self.clock.advance(after)
        self.ticker.on_price(value, source, self.clock.mono)
        self.engine.drain()

    def status(self, order_id):
        return self.store.get(order_id)['status']

    def order(self, order_id):
        return self.store.get(order_id)


@pytest.fixture
def h(tmp_path):
    harness = Harness(tmp_path)
    yield harness
    if harness.engine is not None:
        harness.engine.stop(0.1)


def started(h, *create_args, first_price=93000.0, **create_kwargs):
    """Create one order, start the engine, and feed a first price on the "before" side (the restart rule applies to it)."""
    order_id = h.create(*create_args, **create_kwargs)
    h.clock.advance(1)
    h.start()
    h.price(first_price)
    assert h.status(order_id) == m.ACTIVE
    return order_id


# --- crossing -------------------------------------------------------------------------------------------------------
def test_up_cross_triggers_and_dispatches_once(h):
    order_id = started(h)
    h.price(93499.9)
    assert h.signal.sent == []
    h.price(93500.0)  # equal counts as touched
    order = h.order(order_id)
    assert order['status'] == m.DONE
    assert len(h.signal.sent) == 1
    intent = h.signal.sent[0]
    assert intent == {'type': 'open', 'id': f'co-{order_id}', 'seq': 0, 'clicked_ms': order['trigger']['at_ms'],
                      'symbol': 'BTCUSDT', 'dry_run': True, 'side': 'long', 'qty': '0.05', 'ref_price': 93500.0}
    assert order['trigger']['price'] == '93500' and order['trigger']['target'] == '93500'
    assert order['trigger']['feed'] == 'ws' and order['trigger']['cause'] == 'price'
    assert order['trigger']['receipt']['status'] == 'queued'
    assert order['trigger']['final']['status'] == m.DONE
    # Further prices past the trigger never send again.
    for value in (93600.0, 93400.0, 93700.0):
        h.price(value)
    assert len(h.signal.sent) == 1


def test_down_cross_and_decimal_comparison(h):
    order_id = started(h, direction='down', price='93500.5', first_price=93600.0)
    h.price(93500.6)
    assert h.status(order_id) == m.ACTIVE
    h.price(93500.5)
    assert h.status(order_id) == m.DONE
    assert len(h.signal.sent) == 1


def test_unarmed_order_arms_on_the_before_side_first(h):
    order_id = started(h)
    h.store.patch(order_id, h.clock.ms, armed=False)
    h.price(93600.0)  # crossed but not armed: nothing
    assert h.status(order_id) == m.ACTIVE and h.signal.sent == []
    h.price(93400.0)  # before side: arms
    assert h.order(order_id)['armed'] is True
    h.price(93500.0)
    assert h.status(order_id) == m.DONE


def test_a_damaged_indicator_row_is_skipped_and_the_others_still_fire(h):
    order_id = started(h)
    other = h.create(price='94000', n=2)
    with open(h.store.orders_path, encoding='utf-8') as file:
        data = json.load(file)
    data['orders'][0]['condition']['kind'] = 'indicator'  # an indicator order without its indicator snapshot
    with open(h.store.orders_path, 'w', encoding='utf-8') as file:
        json.dump(data, file)
    h.price(93800.0)
    h.price(94100.0)
    assert h.status(order_id) == m.ACTIVE
    assert h.status(other) == m.DONE and len(h.signal.sent) == 1
    assert h.engine.order_runtime(order_id)['paused']['reason'] == 'error'


def test_triggering_is_saved_before_anything_is_sent(h):
    order_id = started(h)
    seen = []

    def send_intent(intent):
        seen.append(CondStore(h.store.storage_dir).get(order_id)['status'])  # what a crash at this moment leaves
        return {'configured': True, 'status': 'queued'}

    h.signal.send_intent = send_intent
    h.price(93500.0)
    assert seen == [m.TRIGGERING]
    journal = [entry['event'] for entry in h.store.read_journal()]
    assert journal.index('triggering') < journal.index('sent')


def test_closes_are_dispatched_before_opens(h):
    open_id = h.create(action={'type': 'open', 'side': 'long', 'qty_mode': 'fixed', 'qty': '0.01'}, n=1)
    close_id = h.create(action={'type': 'close_all'}, n=2)
    h.clock.advance(1)
    h.start()
    h.price(93000.0)
    h.price(93500.0)
    assert [intent['type'] for intent in h.signal.sent] == ['close_all', 'open']
    assert h.status(open_id) == m.DONE and h.status(close_id) == m.DONE


# --- gaps, late and missed ------------------------------------------------------------------------------------------
def test_open_gap_over_limit_is_abandoned(h):
    order_id = started(h)
    h.price(94000.0)  # 0.53% past 93500
    order = h.order(order_id)
    assert order['status'] == m.FAILED
    assert order['trigger']['final']['reason'] == 'gap_too_far'
    assert '偏离' in order['status_detail'] and '93500' in order['status_detail']
    assert h.signal.sent == []


def test_open_gap_exactly_at_limit_is_allowed(h):
    order_id = started(h, price='100000', first_price=99000.0)
    h.price(100500.0)  # exactly 0.5%
    assert h.status(order_id) == m.DONE
    assert len(h.signal.sent) == 1


def test_close_has_no_gap_limit(h):
    order_id = started(h, direction='down', price='93500', action={'type': 'close_all'}, first_price=94000.0)
    h.price(90000.0)  # 3.7% below the trigger
    assert h.status(order_id) == m.DONE
    assert h.signal.sent[0]['type'] == 'close_all'


def test_short_outage_fires_late_with_gap_protection(h):
    order_id = started(h)
    h.price(93520.0, after=30)  # 30 s without a price, then past the trigger
    order = h.order(order_id)
    assert order['status'] == m.DONE
    assert order['trigger']['late_ms'] == 30_000


def test_long_outage_marks_crossed_orders_missed(h):
    order_id = started(h)
    h.price(93520.0, after=61)
    order = h.order(order_id)
    assert order['status'] == m.MISSED
    assert '行情中断超过 60 秒' in order['status_detail']
    assert h.signal.sent == []


def test_long_outage_keeps_uncrossed_orders(h):
    order_id = started(h)
    h.price(93400.0, after=120)
    assert h.status(order_id) == m.ACTIVE
    h.price(93500.0)
    assert h.status(order_id) == m.DONE


def test_order_created_during_an_outage_fires_normally(h):
    started(h)
    h.clock.advance(100)
    late_id = h.create(price='93450', n=2)
    h.price(93460.0, after=1)
    assert h.status(late_id) == m.DONE


def test_restart_with_price_already_past_marks_missed(h):
    order_id = h.create()
    h.clock.advance(3600)  # jesse was down for an hour
    h.start()
    h.price(93600.0)
    order = h.order(order_id)
    assert order['status'] == m.MISSED
    assert order['status_detail'] == '重启期间价格已越过触发价，此单未执行'
    assert h.signal.sent == []


def test_long_outage_missed_order_is_announced_once(h):
    order_id = started(h)
    h.price(93520.0, after=61)
    assert h.status(order_id) == m.MISSED
    assert h.notes == [f'条件单已错过：做多 0.05 BTC，行情中断超过 {ce.LONG_GAP_SECONDS} 秒，'
                       '期间价格已越过触发价，此单未执行']
    h.price(93530.0)  # already written off: no second reminder
    assert len(h.notes) == 1


def test_restart_missed_order_is_announced_once(h):
    order_id = h.create()
    h.clock.advance(3600)
    h.start()
    h.price(93600.0)
    assert h.status(order_id) == m.MISSED
    assert h.notes == ['条件单已错过：做多 0.05 BTC，重启期间价格已越过触发价，此单未执行']


def test_several_missed_orders_are_merged_into_one_reminder(h):
    first = h.create(price='93500', n=1)
    second = h.create(price='93400', n=2)
    h.clock.advance(1)
    h.start()
    h.price(93300.0)  # on the before side of both
    h.price(93600.0, after=61)  # a long outage past both triggers: written off in the same round
    assert h.status(first) == m.MISSED and h.status(second) == m.MISSED
    assert h.notes == ['有 2 张条件单已错过，请查看列表']


def test_feed_down_pauses_judging(h):
    order_id = started(h)
    h.ticker.feed_state = 'feed_down'
    h.engine.housekeeping()
    assert h.engine.status()['state'] == 'feed_down'
    assert h.engine.latest_price() is None
    h.clock.advance(45)  # no price arrives: nothing can be judged, so nothing triggers
    h.engine.housekeeping()
    assert h.status(order_id) == m.ACTIVE and h.signal.sent == []
    h.ticker.feed_state = 'ws'
    h.price(93450.0, after=1)
    h.engine.housekeeping()
    assert h.engine.status()['state'] == 'running'
    events = [entry['event'] for entry in h.store.read_journal()]
    assert 'feed_down' in events and 'feed_up' in events


# --- expiry and cancel ----------------------------------------------------------------------------------------------
def test_expiry_wins_over_a_crossing_at_the_same_instant(h):
    order_id = started(h)
    h.clock.ms = h.order(order_id)['expires_ms'] - 500
    h.price(93500.0)  # exactly at expires_ms
    assert h.status(order_id) == m.ACTIVE and h.signal.sent == []
    h.engine.housekeeping()
    assert h.status(order_id) == m.EXPIRED
    h.price(93600.0)
    assert h.signal.sent == []


def test_single_expiry_is_announced_once(h):
    order_id = started(h)
    h.clock.ms = h.order(order_id)['expires_ms']
    h.engine.housekeeping()
    assert h.status(order_id) == m.EXPIRED
    assert h.notes == ['条件单已过期：做多 0.05 BTC']
    h.engine.housekeeping()  # already expired: no reminder per housekeeping round
    assert len(h.notes) == 1


def test_several_expiries_are_merged_into_one_reminder(h):
    first = h.create(n=1)
    second = h.create(n=2)
    h.clock.advance(1)
    h.start()
    h.price(93000.0)
    h.clock.ms = max(h.order(first)['expires_ms'], h.order(second)['expires_ms'])
    h.engine.housekeeping()
    assert h.status(first) == m.EXPIRED and h.status(second) == m.EXPIRED
    assert h.notes == ['有 2 张条件单已过期，请查看列表']


def test_cancel_race_with_a_stale_order_list(h):
    order_id = started(h)
    stale_key = h.engine._cache_key
    assert h.store.cancel(order_id, h.clock.ms)['ok']
    h.engine._cache_key = os.stat(h.store.orders_path).st_mtime_ns, os.stat(h.store.orders_path).st_size
    assert stale_key != h.engine._cache_key
    h.engine._cache_orders[0]['status'] = m.ACTIVE  # the engine still believes it is active
    h.price(93600.0)
    assert h.status(order_id) == m.CANCELLED
    assert h.signal.sent == []


def test_cancel_after_trigger_is_refused(h):
    order_id = started(h)
    h.signal.statuses = [{'status': 'running'}]
    h.price(93500.0)
    assert h.status(order_id) == m.UNKNOWN  # still running after 60 s of polling
    assert h.store.cancel(order_id)['reason'] == 'not_active'


# --- receiver gate --------------------------------------------------------------------------------------------------
@pytest.mark.parametrize('health,reason', [
    ({'configured': False}, 'not_configured'),
    ({'configured': True, 'ok': False, 'reason': 'offline'}, 'offline'),
    ({'configured': True, 'ok': False, 'blocking': [{'code': 'qty_mismatch', 'text': '数量不对'}]}, 'unhealthy'),
])
def test_open_fails_without_a_healthy_receiver(h, health, reason):
    order_id = started(h)
    h.signal.health = health
    h.price(93500.0)
    order = h.order(order_id)
    assert order['status'] == m.FAILED
    assert order['trigger']['final']['reason'] == reason
    assert h.signal.sent == []
    assert len(h.notes) == 1 and '未执行' in h.notes[0]
    h.price(93400.0)
    h.price(93600.0)
    assert h.signal.sent == []  # no retry


def test_close_goes_when_only_non_chrome_items_block(h):
    order_id = started(h, direction='down', action={'type': 'close_all'}, first_price=94000.0)
    h.signal.health = {'configured': True, 'ok': False, 'blocking': [{'code': 'qty_mismatch', 'text': 'x'}]}
    h.price(93500.0)
    assert h.status(order_id) == m.DONE


def test_close_fails_when_chrome_is_down(h):
    order_id = started(h, direction='down', action={'type': 'close_all'}, first_price=94000.0)
    h.signal.health = {'configured': True, 'ok': False, 'blocking': [{'code': 'chrome_down', 'text': 'Chrome 未连'}]}
    h.price(93500.0)
    assert h.order(order_id)['trigger']['final']['reason'] == 'chrome_down'
    assert h.signal.sent == []


# --- receipts and tracking ------------------------------------------------------------------------------------------
def test_queued_then_tracked_to_done(h):
    order_id = started(h)
    h.signal.statuses = [{'status': 'queued'}, {'status': 'running'}, {'status': 'done', 'detail': 'dry_run matches=1'}]
    h.price(93500.0)
    order = h.order(order_id)
    assert order['status'] == m.DONE
    assert 'dry_run matches=1' in order['status_detail']
    assert h.signal.status_calls == [f'co-{order_id}'] * 3
    statuses = [entry['event'] for entry in h.store.read_journal() if entry.get('id') == order_id]
    assert statuses[-3:] == ['triggering', 'sent', 'done']


def test_rejected_receipt_fails(h):
    order_id = started(h)
    h.signal.receipt = {'configured': True, 'ok': False, 'status': 'rejected', 'reason': 'rate_limited'}
    h.price(93500.0)
    order = h.order(order_id)
    assert order['status'] == m.FAILED and 'rate_limited' in order['status_detail']
    assert h.signal.status_calls == []


def test_duplicate_of_a_rejected_id_fails(h):
    order_id = started(h)
    h.signal.receipt = {'configured': True, 'ok': True, 'status': 'duplicate', 'reason': 'rejected:rate_limited'}
    h.price(93500.0)
    assert h.status(order_id) == m.FAILED


def test_unknown_receipt_is_tracked_for_60_seconds_then_unknown(h):
    order_id = started(h)
    h.signal.receipt = {'configured': True, 'ok': False, 'status': 'unknown', 'reason': 'timeout'}
    h.signal.statuses = [{'status': 'unknown', 'reason': 'offline'}]
    h.price(93500.0)
    order = h.order(order_id)
    assert order['status'] == m.UNKNOWN
    assert order['status_detail'] == '状态未知，请到 Deepcoin 确认'
    assert len(h.signal.sent) == 1  # never resent
    assert 59 <= len(h.signal.status_calls) <= 62


def test_receiver_lost_after_send_is_not_resent(h):
    order_id = started(h)

    def boom(intent):
        h.signal.sent.append(intent)
        raise ConnectionError('dropped')

    h.signal.send_intent = boom
    h.signal.statuses = [{'status': 'done'}]
    h.price(93500.0)
    assert h.status(order_id) == m.DONE
    assert len(h.signal.sent) == 1


# --- crash recovery -------------------------------------------------------------------------------------------------
def crashed_mid_trigger(h, status=m.TRIGGERING):
    order_id = h.create()
    trigger = {'at_ms': h.clock.ms, 'price': '93500', 'target': '93500', 'intent_id': f'co-{order_id}'}
    h.store.transition(order_id, m.TRIGGERING, h.clock.ms, '已触发，正在下单', trigger=trigger)
    if status == m.SENT:
        h.store.transition(order_id, m.SENT, h.clock.ms, '已发给下单器')
    h.clock.advance(30)
    return order_id


@pytest.mark.parametrize('status', [m.TRIGGERING, m.SENT])
def test_restart_only_queries_unfinished_triggers(h, status):
    order_id = crashed_mid_trigger(h, status)
    h.signal.statuses = [{'status': 'done', 'detail': 'ok'}]
    h.start()
    h.engine.drain()
    assert h.status(order_id) == m.DONE
    assert h.signal.sent == []
    assert h.signal.status_calls == [f'co-{order_id}']
    h.price(93600.0)
    assert h.signal.sent == []


def test_restart_with_an_id_the_receiver_never_saw_ends_unknown(h):
    order_id = crashed_mid_trigger(h)
    h.signal.statuses = [{'status': 'unknown'}]
    h.start()
    h.engine.drain()
    order = h.order(order_id)
    assert order['status'] == m.UNKNOWN
    assert order['status_detail'] == '触发时进程中断，状态未知，请到 Deepcoin 确认'
    assert h.signal.sent == []


def test_restart_records_receiver_failure(h):
    order_id = crashed_mid_trigger(h)
    h.signal.statuses = [{'status': 'failed', 'detail': 'rejected:qty_over_limit'}]
    h.start()
    h.engine.drain()
    assert h.status(order_id) == m.FAILED
    assert 'qty_over_limit' in h.order(order_id)['status_detail']


# --- quantity and positions -----------------------------------------------------------------------------------------
def test_half_quantity_uses_the_balance_at_trigger_time(h):
    order_id = started(h, action={'type': 'open', 'side': 'short', 'qty_mode': 'half'}, direction='down',
                       first_price=94000.0)
    h.balance = {'configured': True, 'balance': {'ccy': 'USDT', 'bal': '3735.93'}}
    h.price(93500.0)
    assert h.signal.sent[0]['qty'] == '0.18'
    assert h.order(order_id)['trigger']['qty'] == '0.18'
    assert '3735' not in json.dumps(h.order(order_id))  # balances are never stored


def test_full_quantity(h):
    started(h, action={'type': 'open', 'side': 'long', 'qty_mode': 'full'})
    h.price(93500.0)
    assert h.signal.sent[0]['qty'] == '0.3'


@pytest.mark.parametrize('balance,reason', [
    (RuntimeError('net'), 'balance_unreadable'),
    ({'configured': False}, 'balance_unreadable'),
    ({'configured': True, 'balance': None}, 'balance_unreadable'),
    ({'configured': True, 'balance': {'bal': '150'}}, 'qty_too_small'),
])
def test_half_full_without_a_usable_balance_fails(h, balance, reason):
    order_id = started(h, action={'type': 'open', 'side': 'long', 'qty_mode': 'half'})
    h.balance = balance
    h.price(93500.0)
    assert h.order(order_id)['trigger']['final']['reason'] == reason
    assert h.signal.sent == []


CLOSE_ONE = {'type': 'close_position', 'side': 'long', 'qty': '0.05', 'avg_px': '60196.4'}


def test_close_position_checks_the_row_is_still_there(h):
    order_id = started(h, direction='down', action=CLOSE_ONE, first_price=94000.0)
    h.positions = {'configured': True, 'positions': [
        {'symbol': 'BTCUSDT', 'side': 'long', 'qty': 0.05, 'avg_px_str': '60196.4'}]}
    h.price(93500.0)
    assert h.status(order_id) == m.DONE
    assert h.signal.sent[0] == {'type': 'close_position', 'id': f'co-{order_id}', 'seq': 0,
                                'clicked_ms': h.order(order_id)['trigger']['at_ms'], 'symbol': 'BTCUSDT',
                                'dry_run': True, 'side': 'long', 'qty': '0.05', 'avg_px': '60196.4'}


@pytest.mark.parametrize('positions,reason', [
    ({'configured': True, 'positions': [{'symbol': 'BTCUSDT', 'side': 'long', 'qty': 0.05, 'avg_px_str': '60000'}]},
     'position_gone'),
    ({'configured': True, 'positions': []}, 'position_gone'),
    ({'configured': False}, 'positions_unreadable'),
    (RuntimeError('net'), 'positions_unreadable'),
])
def test_close_position_target_missing(h, positions, reason):
    order_id = started(h, direction='down', action=CLOSE_ONE, first_price=94000.0)
    h.positions = positions
    h.price(93500.0)
    assert h.order(order_id)['trigger']['final']['reason'] == reason
    assert h.signal.sent == []


# --- the live switch ------------------------------------------------------------------------------------------------
def test_live_allowed_is_on_since_c14():
    # C14 (owner's approval 2026-11-22). An order is still a rehearsal unless the page's 实盘 switch was on.
    assert ce.LIVE_ALLOWED is True


def test_live_order_is_forced_to_dry_run(h, monkeypatch):
    # The emergency brake: with the master switch off, a live order is rehearsed, whatever it says.
    monkeypatch.setattr(ce, 'LIVE_ALLOWED', False)
    order_id = started(h, dry_run=False)
    assert h.order(order_id)['dry_run'] is False
    h.price(93500.0)
    assert h.signal.sent[0]['dry_run'] is True
    assert h.order(order_id)['trigger']['dry_run'] is True
    assert '演练' in h.notes[0]


def test_only_the_switch_lets_a_live_order_through(h, monkeypatch):
    monkeypatch.setattr(ce, 'LIVE_ALLOWED', True)
    started(h, dry_run=False)
    h.price(93500.0)
    assert h.signal.sent[0]['dry_run'] is False


# --- notifications, keep-awake, events ------------------------------------------------------------------------------
def test_one_voice_reminder_per_trigger(h):
    order_id = started(h)
    h.price(93500.0)
    h.price(93600.0)
    assert len(h.notes) == 1
    assert '条件单已触发' in h.notes[0] and '做多 0.05 BTC' in h.notes[0] and '演练' in h.notes[0]
    events = h.engine.events_since(0)
    assert [event['kind'] for event in events if event['id'] == order_id][:2] == ['triggering', 'sent']
    assert h.engine.events_since(h.engine.seq) == []


def test_notifier_failure_does_not_affect_the_order(h):
    def broken(_text):
        raise OSError('no mqtt')

    harness_engine = ce.CondEngine(h.store, ticker_factory=h._ticker, signal=h.signal, read_balance=h._balance,
                                   read_positions=h._positions, notify=broken, keep_awake=h.keep_awake,
                                   now_ms=h.clock.now_ms, monotonic=h.clock.monotonic, wait=h.clock.wait,
                                   threaded=False)
    order_id = h.create()
    h.clock.advance(1)
    h.engine = harness_engine
    harness_engine.start()
    h.price(93000.0)
    h.price(93500.0)
    assert h.status(order_id) == m.DONE


def test_keep_awake_follows_unfinished_orders(h):
    order_id = started(h)
    h.engine.housekeeping()
    assert h.keep_awake.calls[-1] is True
    h.store.cancel(order_id, h.clock.ms)
    h.engine.housekeeping()
    assert h.keep_awake.calls[-1] is False
    h.engine.stop(0.1)
    assert h.keep_awake.calls[-1] is False


def test_engine_goes_idle_without_orders(h):
    order_id = started(h)
    h.store.cancel(order_id, h.clock.ms)
    h.engine.housekeeping()
    assert not h.engine._idle_expired()
    h.clock.advance(ce.IDLE_STOP_SECONDS)
    assert h.engine._idle_expired()
    # An order created at the last moment keeps it running (the decision re-reads the file).
    h.create(n=2)
    assert h.engine._idle_exit() is False and h.engine.is_running()
    h.store.cancel(h.store.list_orders(include_closed=False)[0]['id'], h.clock.ms)
    assert h.engine._idle_exit() is True
    assert not h.engine.is_running() and h.ticker.stopped and h.keep_awake.calls[-1] is False
    probe = CondStore(h.store.storage_dir)
    assert probe.acquire_engine_lock() is True  # the file lock was released
    probe.release_engine_lock()
    # A new order restarts it.
    new_id = h.create(n=3)
    assert h.engine.start() is True and h.engine.is_running()
    h.price(93000.0)
    h.price(93500.0)
    assert h.status(new_id) == m.DONE


def test_mqtt_notify_passes_text_as_an_argument(monkeypatch, tmp_path):
    calls = []

    class FakeProcess:
        def wait(self, timeout=None):
            return 0

    def popen(args, **kwargs):
        calls.append((args, kwargs))
        return FakeProcess()

    monkeypatch.setattr(ce, 'MQTT_PYTHON', sys.executable)
    monkeypatch.setattr(ce, 'MQTT_MODULE_DIR', str(tmp_path))
    ce.mqtt_notify('条件单已触发："x"', popen=popen)
    args, kwargs = calls[0]
    assert args[:2] == [sys.executable, '-c'] and args[3] == '条件单已触发："x"'
    assert 'sys.argv[1]' in args[2] and '"source": "claude"' in args[2] and '"kind": "agent_status"' in args[2]
    assert 'shell' not in kwargs


def test_mqtt_notify_swallows_failures(monkeypatch, tmp_path):
    def popen(*_args, **_kwargs):
        raise OSError('missing')

    monkeypatch.setattr(ce, 'MQTT_PYTHON', sys.executable)
    monkeypatch.setattr(ce, 'MQTT_MODULE_DIR', str(tmp_path))
    ce.mqtt_notify('x', popen=popen)  # does not raise
    monkeypatch.setattr(ce, 'MQTT_MODULE_DIR', str(tmp_path / 'absent'))
    ce.mqtt_notify('x', popen=lambda *a, **k: pytest.fail('must not run without the publisher'))


def test_keep_awake_starts_and_stops_caffeinate(monkeypatch):
    started_args = []

    class FakeProcess:
        def __init__(self):
            self.alive = True

        def poll(self):
            return None if self.alive else 0

        def terminate(self):
            self.alive = False

        def wait(self, timeout=None):
            return 0

    process = FakeProcess()

    def popen(args, **_kwargs):
        started_args.append(args)
        return process

    monkeypatch.setattr(ce.sys, 'platform', 'darwin')
    keep = ce.KeepAwake(popen=popen, binary=sys.executable)
    keep.set(True)
    keep.set(True)  # already running: no second process
    assert started_args == [[sys.executable, '-i', '-w', str(os.getpid())]]
    keep.set(False)
    assert process.alive is False


# --- store damage and the single-instance lock ----------------------------------------------------------------------
def test_corrupt_orders_file_degrades_instead_of_crashing(h):
    order_id = started(h)
    with open(h.store.orders_path, encoding='utf-8') as file:
        good = file.read()
    with open(h.store.orders_path, 'w', encoding='utf-8') as file:
        file.write('{broken')
    h.price(93600.0)
    h.engine.housekeeping()
    assert h.engine.status()['state'] == 'store_error'
    assert h.signal.sent == []
    assert len(h.notes) == 1 and '条件单文件无法读取' in h.notes[0]
    with open(h.store.orders_path, 'w', encoding='utf-8') as file:
        file.write(good)
    h.price(93400.0, after=2)  # short blind period: judged normally again
    assert h.engine.status()['state'] == 'running'
    assert h.status(order_id) == m.ACTIVE


def test_crossing_during_a_long_store_outage_is_missed(h):
    order_id = started(h)
    with open(h.store.orders_path, encoding='utf-8') as file:
        good = file.read()
    with open(h.store.orders_path, 'w', encoding='utf-8') as file:
        file.write('{broken')
    for _ in range(10):
        h.price(93450.0, after=10)
    with open(h.store.orders_path, 'w', encoding='utf-8') as file:
        file.write(good)
    h.price(93600.0, after=1)
    assert h.status(order_id) == m.MISSED
    assert h.signal.sent == []


def test_start_if_needed_survives_a_corrupt_file(h, monkeypatch):
    os.makedirs(h.store.storage_dir, exist_ok=True)
    with open(h.store.orders_path, 'w', encoding='utf-8') as file:
        file.write('not json')
    engine = h.make_engine()
    monkeypatch.setattr(ce, '_ENGINE', engine)
    assert ce.start_if_needed() is False
    assert engine.status()['state'] == 'store_error'
    assert not engine.is_running()
    assert h.notes and '条件单文件无法读取' in h.notes[0]
    ce.shutdown()  # nothing to stop


def test_start_if_needed_without_orders_does_nothing(h, monkeypatch):
    engine = h.make_engine()
    monkeypatch.setattr(ce, '_ENGINE', engine)
    assert ce.start_if_needed() is False
    assert not os.path.exists(h.store.folder)  # no lock file, no journal
    ce.shutdown()


def test_second_engine_on_the_same_storage_does_not_run(h):
    started(h)
    feeds = []
    second = ce.CondEngine(CondStore(h.store.storage_dir), ticker_factory=lambda cb: feeds.append(cb) or FakeTicker(cb),
                           signal=h.signal, notify=h.notes.append, keep_awake=FakeKeepAwake(),
                           now_ms=h.clock.now_ms, threaded=False)
    assert second.start() is False
    assert second.status()['state'] == 'locked_by_other'
    assert not second.is_running() and feeds == []  # no price feed without the lock
    h.engine.stop(0.1)
    assert second.start() is True
    second.stop(0.1)


# --- threaded shutdown ----------------------------------------------------------------------------------------------
class SlowTicker(FakeTicker):
    def tick(self):
        time.sleep(0.05)


def test_shutdown_returns_within_three_seconds(tmp_path):
    store = CondStore(str(tmp_path / 'storage'))
    store.create({'client_id': 'c1', 'condition': {'kind': 'price', 'direction': 'up', 'price': '93500'},
                  'action': {'type': 'close_all'}})
    order_id = store.list_orders()[0]['id']
    trigger = {'at_ms': int(time.time() * 1000), 'price': '93500', 'target': '93500'}
    store.transition(order_id, m.TRIGGERING, detail='x', trigger=trigger)  # forces a tracking loop on start
    signal = FakeSignal()
    signal.statuses = [{'status': 'running'}]
    keep_awake = FakeKeepAwake()
    engine = ce.CondEngine(store, ticker_factory=SlowTicker, signal=signal, notify=lambda _t: None,
                           keep_awake=keep_awake)
    assert engine.start()
    deadline = time.monotonic() + 2
    while not signal.status_calls and time.monotonic() < deadline:
        time.sleep(0.02)
    assert signal.status_calls  # the tracker is inside its 60-second loop
    began = time.monotonic()
    engine.stop()
    assert time.monotonic() - began < ce.SHUTDOWN_SECONDS
    assert not engine.is_running()
    assert keep_awake.calls[-1] is False
    assert store.get(order_id)['status'] == m.SENT  # left for the next start to query, never resent
    assert signal.sent == []
    assert CondStore(store.storage_dir).acquire_engine_lock()  # lock released


# --- indicator orders (C8) --------------------------------------------------------------------------------------------
# Fake Deepcoin 15m history at 90000, so the line the engine follows is SMA20 of the last 20 closed bars (= 90000) and it
# does not include the forming bar's close, whatever the price is. T0 is 700 s into a 15m bar: it closes at BAR_CLOSE_MS.
BAR_OPEN_S = T0 // 1000 - (T0 // 1000) % 900
BAR_CLOSE_MS = (BAR_OPEN_S + 900) * 1000
# The line once the bar now forming closes at 91000: (19 * 90000 + 91000) / 20.
ROLLED_LINE = (19 * 90000.0 + 91000.0) / 20


def indicator_condition(direction='up', indicator=None, offset=None, timeframe='15m'):
    indicator = indicator or {'type': 'SMA', 'period': 20}
    _, _, tail = m.indicator_calc(m._validate_indicator(indicator))
    return {'kind': 'indicator', 'direction': direction, 'source': 'deepcoin', 'timeframe': timeframe,
            'indicator': indicator, 'tail_bars': tail, 'offset': offset or {'mode': 'touch'}}


@pytest.fixture
def hi(tmp_path):
    harness = Harness(tmp_path)
    harness.venue = FakeDeepcoin(lambda: harness.clock.ms / 1000)
    harness.kwargs['candles'] = CondCandles(fetch=harness.venue.fetch)
    yield harness
    if harness.engine is not None:
        harness.engine.stop(0.1)


def create_indicator(h, n=1, action=None, **condition):
    body = {'client_id': f'ind-{n:04d}', 'condition': indicator_condition(**condition),
            'action': action or {'type': 'open', 'side': 'long', 'qty_mode': 'fixed', 'qty': '0.05'},
            'dry_run': True}
    result = h.store.create(body, h.clock.ms)
    assert result['ok'], result
    return result['order']['id']


def started_indicator(h, first_price, **condition):
    """Create an indicator order, start the engine, load its candles, judge a first price on the before side."""
    order_id = create_indicator(h, **condition)
    h.clock.advance(1)
    h.start()
    h.engine.housekeeping()  # the candle thread's first refresh: history read
    h.price(first_price)
    assert h.status(order_id) == m.ACTIVE
    return order_id


def walk(h, price, until_ms, every=5.0):
    """Keep the feed alive at `price` (and the housekeeping/candle refresh running) until the clock reaches until_ms."""
    while h.clock.ms < until_ms:
        h.price(price, after=every)
        h.engine.housekeeping()


def test_indicator_order_fires_when_the_price_crosses_the_line(hi):
    order_id = started_indicator(hi, 89900.0)
    # The line is the last closed bar's SMA20: the price 89900 below it changes nothing.
    assert hi.engine.order_runtime(order_id)['line_value'] == 90000.0
    hi.price(89999.0)
    assert hi.status(order_id) == m.ACTIVE
    hi.price(90000.0)  # L = 90000 = p: touched
    order = hi.order(order_id)
    assert order['status'] == m.DONE
    trigger = order['trigger']
    assert trigger['cause'] == 'price' and trigger['line_value'] == '90000' and trigger['target'] == '90000'
    assert trigger['offset'] == {'mode': 'touch', 'unit': 'abs', 'value': '0'}
    assert trigger['line'] == 'SMA:20' and trigger['timeframe'] == '15m' and trigger['bars_used'] == 110
    assert trigger['forming_time'] == BAR_OPEN_S
    assert len(hi.signal.sent) == 1 and hi.signal.sent[0]['dry_run'] is True
    hi.price(90500.0)
    assert len(hi.signal.sent) == 1  # once only


def test_indicator_target_follows_the_offset(hi):
    order_id = started_indicator(hi, 90800.0, offset={'mode': 'above', 'unit': 'pct', 'value': '1'})
    hi.price(90850.0)
    assert hi.status(order_id) == m.ACTIVE
    assert hi.engine.order_runtime(order_id)['target'] == 90000.0 * (1 + 1.0 / 100)
    hi.price(90900.0)  # T = 90000 * 1.01: touched
    trigger = hi.order(order_id)['trigger']
    assert hi.status(order_id) == m.DONE
    assert float(trigger['target']) == 90000.0 * (1 + 1.0 / 100)
    assert float(trigger['line_value']) == 90000.0


def test_the_line_and_the_target_do_not_move_with_the_price(hi):
    """Owner's rule: inside one bar every price keeps L and T; the close moves both to the new closed bar's values."""
    hi.venue.closes[('15m', BAR_OPEN_S)] = 91000.0  # the bar forming now will close at 91000
    order_id = started_indicator(hi, 89900.0, offset={'mode': 'above', 'unit': 'abs', 'value': '100'})
    seen = set()
    for price in (89900.0, 85000.0, 89000.0, 90050.0):  # all below T = 90100, so the order keeps waiting
        hi.price(price)
        runtime = hi.engine.order_runtime(order_id)
        seen.add((runtime['line_value'], runtime['target'], runtime['forming_time']))
    assert seen == {(90000.0, 90100.0, BAR_OPEN_S)}  # a price dragged line would have given four different targets
    walk(hi, 85000.0, BAR_CLOSE_MS + 10_000)  # the bar closes at 91000 and its candle is filled
    runtime = hi.engine.order_runtime(order_id)
    assert hi.status(order_id) == m.ACTIVE  # 85000 is still below the new target
    assert runtime['forming_time'] == BAR_OPEN_S + 900
    assert runtime['line_value'] == pytest.approx(ROLLED_LINE, abs=1e-9)
    assert runtime['target'] == pytest.approx(ROLLED_LINE + 100, abs=1e-9)


def test_bar_roll_moves_the_line_over_a_still_price(hi):
    # The bar now forming closes at 91000: after the close the line jumps by (91000 - 90000) / 20 = +50.
    hi.venue.closes[('15m', BAR_OPEN_S)] = 91000.0
    order_id = started_indicator(hi, 90020.0, direction='down')  # L = 90000 < p: before side of a down cross
    walk(hi, 90020.0, BAR_CLOSE_MS + 1000)
    assert hi.status(order_id) == m.ACTIVE  # the bar closed, its fill is not in yet: the line is still 90000
    walk(hi, 90020.0, BAR_CLOSE_MS + 10_000)
    order = hi.order(order_id)
    assert order['status'] == m.DONE
    trigger = order['trigger']
    assert trigger['cause'] == 'bar_roll'
    assert float(trigger['line_value']) == pytest.approx(ROLLED_LINE, abs=1e-6)
    assert trigger['target'] == '90050'  # touch mode: the trigger price is the line itself
    assert trigger['forming_time'] == BAR_OPEN_S + 900 and 'late_ms' not in trigger


def test_price_cause_inside_one_bar(hi):
    order_id = started_indicator(hi, 90020.0, direction='down')
    hi.price(90000.5)
    assert hi.status(order_id) == m.ACTIVE
    hi.price(89990.0)
    trigger = hi.order(order_id)['trigger']
    assert trigger['cause'] == 'price' and float(trigger['line_value']) == 90000.0


def test_candle_failure_pauses_judging_with_a_reason(hi):
    order_id = started_indicator(hi, 89900.0)
    walk(hi, 89900.0, BAR_CLOSE_MS - 5000)
    hi.venue.fail = RuntimeError('从 Deepcoin 取数据失败（HTTP 502）')
    walk(hi, 89900.0, BAR_CLOSE_MS + 15_000)  # past the grace: paused
    runtime = hi.engine.order_runtime(order_id)
    assert runtime['paused']['reason'] == 'candles_failed' and 'HTTP 502' in runtime['paused']['message']
    hi.price(95000.0)  # far past the line: not judged while the candles cannot be trusted
    assert hi.status(order_id) == m.ACTIVE and hi.signal.sent == []
    assert 'candles_paused' in [row['event'] for row in hi.store.read_journal()]
    # Back within a minute: judged again; the crossing fires late.
    hi.venue.fail = None
    hi.clock.advance(cond_candles.RETRY_SECONDS)
    hi.engine.housekeeping()
    hi.price(90100.0, after=0.1)
    order = hi.order(order_id)
    assert order['status'] == m.DONE
    assert order['trigger']['late_ms'] > ce.LATE_SECONDS * 1000
    assert 'candles_resumed' in [row['event'] for row in hi.store.read_journal()]


def test_candle_failure_over_a_minute_then_crossed_is_missed(hi):
    order_id = started_indicator(hi, 89900.0)
    walk(hi, 89900.0, BAR_CLOSE_MS - 5000)
    hi.venue.fail = RuntimeError('timeout')
    walk(hi, 89900.0, BAR_CLOSE_MS + 90_000)
    hi.venue.fail = None
    hi.clock.advance(cond_candles.RETRY_SECONDS)
    hi.engine.housekeeping()
    hi.price(90100.0, after=0.1)
    assert hi.status(order_id) == m.MISSED and hi.signal.sent == []


def test_too_little_history_never_triggers(hi):
    hi.venue.history_bars = 50  # SMA20 needs a 110-bar window
    order_id = create_indicator(hi)
    hi.clock.advance(1)
    hi.start()
    hi.engine.housekeeping()
    hi.price(89900.0)
    hi.price(95000.0)
    assert hi.status(order_id) == m.ACTIVE and hi.signal.sent == []
    assert hi.engine.order_runtime(order_id)['paused']['reason'] == 'candles_short'


def test_price_and_indicator_orders_together(hi):
    ind = started_indicator(hi, 89900.0, action={'type': 'close_all'})
    price_id = hi.create(price='90010', n=2)
    hi.price(90005.0)  # crosses the line (L = 90000, fixed for this bar), not the 90010 price
    assert hi.status(ind) == m.DONE and hi.status(price_id) == m.ACTIVE
    hi.price(90010.0)
    assert hi.status(price_id) == m.DONE
    assert [intent['type'] for intent in hi.signal.sent] == ['close_all', 'open']


def test_both_kinds_on_one_price_send_closes_first(hi):
    ind = started_indicator(hi, 89900.0)  # open long on the line
    close_id = hi.create(price='90000', action={'type': 'close_all'}, n=2)
    hi.price(90050.0)
    assert hi.status(ind) == m.DONE and hi.status(close_id) == m.DONE
    assert [intent['type'] for intent in hi.signal.sent] == ['close_all', 'open']


def test_restart_with_the_line_already_crossed_is_missed(hi):
    order_id = started_indicator(hi, 89900.0)
    hi.engine.stop(0.1)
    hi.clock.advance(30)
    hi.start()  # a new run: the line state is memory only, so the restart rule applies
    hi.engine.housekeeping()
    hi.price(90100.0)
    order = hi.order(order_id)
    assert order['status'] == m.MISSED and order['status_detail'] == '重启期间价格已越过触发价，此单未执行'
    assert hi.signal.sent == []
    assert hi.notes == ['条件单已错过：做多 0.05 BTC，重启期间价格已越过触发价，此单未执行']


def test_restart_on_the_before_side_keeps_watching(hi):
    order_id = started_indicator(hi, 89900.0)
    hi.engine.stop(0.1)
    hi.kwargs['candles'] = CondCandles(fetch=hi.venue.fetch)  # a new process: empty cache
    hi.clock.advance(30)
    hi.start()
    hi.price(89950.0)  # candles not read yet: paused (loading), not judged
    assert hi.engine.order_runtime(order_id)['paused']['reason'] == 'candles_loading'
    hi.engine.housekeeping()
    hi.price(89950.0)
    assert hi.status(order_id) == m.ACTIVE
    hi.price(90001.0)
    assert hi.status(order_id) == m.DONE


def test_indicator_order_is_forced_to_dry_run(hi, monkeypatch):
    monkeypatch.setattr(ce, 'LIVE_ALLOWED', False)
    order_id = create_indicator(hi)
    with open(hi.store.orders_path, encoding='utf-8') as file:
        data = json.load(file)
    data['orders'][0]['dry_run'] = False  # a live order, as the page could send once LIVE_ALLOWED is on
    with open(hi.store.orders_path, 'w', encoding='utf-8') as file:
        json.dump(data, file)
    hi.clock.advance(1)
    hi.start()
    hi.engine.housekeeping()
    hi.price(89900.0)
    hi.price(90000.0)
    assert hi.status(order_id) == m.DONE and hi.signal.sent[0]['dry_run'] is True


def test_engine_status_reports_the_candle_series(hi):
    started_indicator(hi, 89900.0)
    series = hi.engine.status()['candles']['15m']
    assert series['bars'] == 120 and series['error'] is None and series['last_closed'] == BAR_OPEN_S - 900


# --- live orders and reconciliation (C14, design §6 step 9) ---------------------------------------------------------
def pos(*rows):
    return {'configured': True, 'positions': [{'symbol': 'BTCUSDT', 'side': side, 'qty': qty, 'avg_px_str': avg}
                                              for side, qty, avg in rows]}


def sequence(*answers):
    """Position answers in order; the last one repeats. An Exception instance is raised when its turn comes."""
    items = list(answers)
    return lambda: items.pop(0) if len(items) > 1 else items[0]


LONG_OLD = ('long', 0.1, '60000.1')
LONG_NEW = ('long', 0.05, '93500.2')


def reconcile_events(h, order_id):
    return [e for e in h.engine.events_since(0) if e['id'] == order_id and e['kind'] == 'reconcile']


def test_live_open_takes_the_snapshot_before_sending_and_reconciles_ok(h):
    order_id = started(h, dry_run=False, action={'type': 'open', 'side': 'long', 'qty_mode': 'fixed', 'qty': '0.05',
                                                 'max_positions': 3})
    reads_at_send = []
    real_send = h.signal.send_intent

    def send(intent):
        reads_at_send.append(h.position_reads)
        return real_send(intent)

    h.signal.send_intent = send
    # snapshot, first check (not there yet), second check (the new row appeared)
    h.positions = sequence(pos(LONG_OLD), pos(LONG_OLD), pos(LONG_OLD, LONG_NEW))
    h.price(93500.0)
    order = h.order(order_id)
    assert order['status'] == m.DONE
    assert reads_at_send == [1]  # the "before" picture is read before the signal goes out
    # Live goes through the one signal path, with the page's position cap for send_intent / the receiver to enforce.
    assert h.signal.sent == [{'type': 'open', 'id': f'co-{order_id}', 'seq': 0, 'clicked_ms': order['trigger']['at_ms'],
                              'symbol': 'BTCUSDT', 'dry_run': False, 'side': 'long', 'qty': '0.05',
                              'ref_price': 93500.0, 'max_positions': 3}]
    assert order['trigger']['dry_run'] is False
    assert order['trigger']['positions_before'] == [{'side': 'long', 'qty': '0.1', 'avg_px': '60000.1'}]
    assert order['reconcile']['status'] == 'ok' and order['reconcile']['reads'] == 2
    assert '0.05' in order['reconcile']['detail'] and '93500.2' in order['reconcile']['detail']
    journal = [e for e in h.store.read_journal() if e.get('id') == order_id and e['event'] == 'reconcile']
    assert journal[0]['status'] == 'ok'
    assert reconcile_events(h, order_id)[0]['text'].startswith('对账一致')
    assert not any(ce.RECONCILE_ALERT in note for note in h.notes)
    assert '实盘' in h.notes[0]


def test_live_open_mismatch_only_reports_and_never_sends_again(h):
    order_id = started(h, dry_run=False)
    h.positions = pos(LONG_OLD)  # the new position never shows up
    h.price(93500.0)
    order = h.order(order_id)
    assert order['status'] == m.DONE
    assert order['reconcile']['status'] == 'mismatch'
    assert order['reconcile']['reads'] == 11  # one read per second for 10 seconds
    assert '期望多仓多一张 0.05 BTC' in order['reconcile']['detail']
    assert reconcile_events(h, order_id)[0]['text'].endswith('请到 Deepcoin 确认')
    assert ce.RECONCILE_ALERT in h.notes[-1]
    status_calls = len(h.signal.status_calls)
    for value in (93600.0, 93400.0, 93700.0):
        h.price(value)
    h.engine.housekeeping()
    h.engine.drain()
    assert len(h.signal.sent) == 1 and len(h.signal.status_calls) == status_calls
    assert h.order(order_id)['status'] == m.DONE


def test_live_open_without_a_snapshot_is_unavailable_not_a_false_alarm(h):
    order_id = started(h, dry_run=False)
    h.positions = sequence(RuntimeError('net'), pos(LONG_OLD, LONG_NEW))
    h.price(93500.0)
    order = h.order(order_id)
    assert len(h.signal.sent) == 1 and h.signal.sent[0]['dry_run'] is False  # the order itself still goes
    assert order['trigger']['positions_before'] is None
    assert order['reconcile']['status'] == 'unavailable' and '触发前没读到持仓' in order['reconcile']['detail']
    assert h.position_reads == 1  # no point reading again without a "before" to compare with
    assert ce.RECONCILE_ALERT in h.notes[-1]


def test_live_open_with_positions_unreadable_afterwards_is_unavailable(h):
    order_id = started(h, dry_run=False)
    unknown_size = {'configured': True, 'positions': [{'symbol': 'BTCUSDT', 'side': 'long', 'qty': None,
                                                       'avg_px_str': '1'}]}
    h.positions = sequence(pos(LONG_OLD), unknown_size)
    h.price(93500.0)
    reconcile = h.order(order_id)['reconcile']
    assert reconcile['status'] == 'unavailable' and '10 秒内读不到持仓' in reconcile['detail']
    assert len(h.signal.sent) == 1


def test_live_close_position_reconciles_when_the_row_is_gone(h):
    target = ('long', 0.05, '60196.4')
    order_id = started(h, direction='down', action=CLOSE_ONE, first_price=94000.0, dry_run=False)
    # pre-send check, first reconcile read (still there), second (gone)
    h.positions = sequence(pos(target, LONG_OLD), pos(target, LONG_OLD), pos(LONG_OLD))
    h.price(93500.0)
    order = h.order(order_id)
    assert order['status'] == m.DONE and h.signal.sent[0]['dry_run'] is False
    assert order['reconcile']['status'] == 'ok' and order['reconcile']['reads'] == 2


def test_live_close_position_still_there_is_a_mismatch(h):
    target = ('long', 0.05, '60196.4')
    order_id = started(h, direction='down', action=CLOSE_ONE, first_price=94000.0, dry_run=False)
    h.positions = pos(target)
    h.price(93500.0)
    reconcile = h.order(order_id)['reconcile']
    assert reconcile['status'] == 'mismatch' and '还在' in reconcile['detail']
    assert len(h.signal.sent) == 1


def test_live_close_all_done_receipt_reconciles(h):
    order_id = started(h, direction='down', action={'type': 'close_all'}, first_price=94000.0, dry_run=False)
    h.signal.receipt = {'configured': True, 'ok': True, 'status': 'done', 'reason': ''}  # final in the receipt itself
    h.positions = sequence(pos(LONG_OLD), pos())
    h.price(93500.0)
    order = h.order(order_id)
    assert order['status'] == m.DONE and h.signal.status_calls == []
    assert order['reconcile']['status'] == 'ok' and order['reconcile']['detail'] == 'BTC 持仓已为 0'


def test_live_close_all_leftover_is_a_mismatch(h):
    order_id = started(h, direction='down', action={'type': 'close_all'}, first_price=94000.0, dry_run=False)
    h.positions = pos(LONG_OLD)
    h.price(93500.0)
    reconcile = h.order(order_id)['reconcile']
    assert reconcile['status'] == 'mismatch' and '仍有 1 张' in reconcile['detail']


def test_rehearsals_are_never_reconciled(h):
    order_id = started(h)  # dry_run: true, as every order made with the page's 实盘 switch off
    h.price(93500.0)
    order = h.order(order_id)
    assert order['status'] == m.DONE and 'reconcile' not in order
    assert 'positions_before' not in order['trigger']
    assert h.position_reads == 0


def test_brake_off_forces_rehearsal_and_skips_reconcile(h, monkeypatch):
    monkeypatch.setattr(ce, 'LIVE_ALLOWED', False)
    order_id = started(h, dry_run=False)
    h.price(93500.0)
    order = h.order(order_id)
    assert h.signal.sent[0]['dry_run'] is True and 'reconcile' not in order and h.position_reads == 0


@pytest.mark.parametrize('receipt,statuses,final', [
    ({'status': 'rejected', 'reason': 'max_positions'}, None, m.FAILED),
    ({'status': 'unknown', 'reason': 'timeout'}, [{'status': 'unknown'}], m.UNKNOWN),
])
def test_live_orders_that_do_not_end_done_are_not_reconciled_or_resent(h, receipt, statuses, final):
    """A pre-send refusal or an unknown outcome stays a plain failure; a receiver-reported failure is H2's check (below)."""
    order_id = started(h, dry_run=False)
    h.signal.receipt = {'configured': True, **receipt}
    if statuses:
        h.signal.statuses = statuses
    h.positions = pos(LONG_OLD)
    h.price(93500.0)
    order = h.order(order_id)
    assert order['status'] == final and 'reconcile' not in order
    assert len(h.signal.sent) == 1
    assert h.position_reads == 1  # the snapshot only


# --- a reported failure is checked against the positions (H2) -------------------------------------------------------
def test_fail_reconcile_check_compares_the_row_picture():
    rows = lambda items: ce.btc_rows(pos(*items))
    assert ce.fail_reconcile_check(rows([LONG_OLD]), rows([LONG_OLD])) == ('ok', '失败后核对持仓未变化')
    assert ce.fail_reconcile_check(rows([LONG_OLD, LONG_NEW]), rows([LONG_OLD, LONG_NEW])) == \
        ('ok', '失败后核对持仓未变化')
    added = ce.fail_reconcile_check(rows([LONG_OLD]), rows([LONG_OLD, LONG_NEW]))
    assert added == ('changed', '新增：多 0.05 BTC（均价 93500.2）')
    # Two rows of one side are told apart by qty + avg_px, so a split position is counted per row.
    assert ce.fail_reconcile_check(rows([LONG_OLD, LONG_OLD]), rows([LONG_OLD, LONG_OLD, LONG_NEW])) == \
        ('changed', '新增：多 0.05 BTC（均价 93500.2）')
    assert ce.fail_reconcile_check(rows([LONG_NEW, LONG_NEW]), rows([LONG_NEW])) == \
        ('changed', '减少：多 0.05 BTC（均价 93500.2）')
    both = ce.fail_reconcile_check(rows([LONG_OLD]), rows([('long', 0.07, '93000')]))
    assert both[0] == 'changed' and both[1].startswith('新增：') and '；减少：' in both[1]
    assert ce.fail_reconcile_check(None, rows([])) == ('unavailable', '触发前没读到持仓，无法确认是否已成交')
    assert ce.fail_reconcile_check(rows([]), None) == ('unavailable', '失败后读不到持仓，无法确认是否已成交')


def test_live_open_failed_in_the_receipt_with_a_new_position_needs_a_check(h):
    order_id = started(h, dry_run=False)
    h.signal.receipt = {'configured': True, 'status': 'failed', 'reason': 'click_timeout'}
    # the snapshot, then the single read after the failure: a position of the order's size appeared
    h.positions = sequence(pos(LONG_OLD), pos(LONG_OLD, ('long', 0.05, '93500.2')))
    h.price(93500.0)
    order = h.order(order_id)
    assert order['status'] == m.NEEDS_CHECK
    assert order['trigger']['final']['status'] == m.NEEDS_CHECK
    assert 'click_timeout' in order['status_detail'] and '切勿重复下单' in order['status_detail']
    assert order['reconcile']['status'] == 'mismatch' and order['reconcile']['reads'] == 1
    assert '新增' in order['reconcile']['detail'] and '0.05' in order['reconcile']['detail']
    journal = [e for e in h.store.read_journal() if e.get('id') == order_id and e['event'] == 'reconcile']
    assert journal[0]['status'] == 'mismatch'
    assert any(note.startswith('条件单需人工核对') for note in h.notes)
    # never resent, whatever the price does afterwards
    assert len(h.signal.sent) == 1
    for value in (93600.0, 93400.0, 93700.0):
        h.price(value)
    assert len(h.signal.sent) == 1 and h.order(order_id)['status'] == m.NEEDS_CHECK


def test_live_open_failed_while_tracking_with_a_new_position_needs_a_check(h):
    order_id = started(h, dry_run=False)
    h.signal.receipt = {'configured': True, 'status': 'queued'}
    h.signal.statuses = [{'status': 'queued'}, {'status': 'failed', 'detail': 'rejected:qty_over_limit'}]
    h.positions = sequence(pos(LONG_OLD), pos(LONG_OLD, ('long', 0.05, '93500.2')))
    h.price(93500.0)
    order = h.order(order_id)
    assert order['status'] == m.NEEDS_CHECK
    assert '持仓已变化' in order['status_detail']
    assert order['reconcile']['status'] == 'mismatch' and order['reconcile']['reads'] == 1
    assert any(note.startswith('条件单需人工核对') for note in h.notes)
    assert len(h.signal.sent) == 1


def test_live_open_failed_with_unchanged_positions_is_a_plain_failure(h):
    order_id = started(h, dry_run=False)
    h.signal.receipt = {'configured': True, 'status': 'failed', 'reason': 'click_timeout'}
    h.positions = pos(LONG_OLD)
    h.price(93500.0)
    order = h.order(order_id)
    assert order['status'] == m.FAILED and order['trigger']['final']['status'] == m.FAILED
    assert order['status_detail'] == '下单器执行失败：click_timeout'
    assert order['reconcile'] == {'status': 'ok', 'detail': '失败后核对持仓未变化',
                                  'at_ms': order['reconcile']['at_ms'], 'reads': 1}
    journal = [e for e in h.store.read_journal() if e.get('id') == order_id and e['event'] == 'reconcile']
    assert journal[0]['status'] == 'ok'
    assert not any('需人工核对' in note for note in h.notes)
    assert '下单器执行失败' in h.notes[-1] and '实盘' in h.notes[-1]
    assert len(h.signal.sent) == 1 and h.position_reads == 2  # the snapshot + this one check


CLOSE_TARGET = ('long', 0.05, '60196.4')


@pytest.mark.parametrize('action,answers', [
    ({'type': 'close_all'}, (pos(LONG_OLD), pos())),
    (CLOSE_ONE, (pos(CLOSE_TARGET, LONG_OLD), pos(LONG_OLD))),
])
def test_live_close_failed_with_a_reduced_position_needs_a_check(h, action, answers):
    order_id = started(h, direction='down', action=action, first_price=94000.0, dry_run=False)
    h.signal.receipt = {'configured': True, 'status': 'failed', 'reason': 'click_timeout'}
    h.positions = sequence(*answers)
    h.price(93500.0)
    order = h.order(order_id)
    assert order['status'] == m.NEEDS_CHECK
    assert order['reconcile']['status'] == 'mismatch' and '减少' in order['reconcile']['detail']
    assert any(note.startswith('条件单需人工核对') for note in h.notes)
    assert len(h.signal.sent) == 1 and h.position_reads == 2


def test_live_open_failed_without_a_snapshot_is_unavailable(h):
    order_id = started(h, dry_run=False)
    h.signal.receipt = {'configured': True, 'status': 'failed', 'reason': 'click_timeout'}
    h.positions = RuntimeError('net')
    h.price(93500.0)
    order = h.order(order_id)
    assert order['trigger']['positions_before'] is None
    assert order['status'] == m.FAILED
    assert order['reconcile']['status'] == 'unavailable' and order['reconcile']['reads'] == 0
    assert '触发前没读到持仓' in order['status_detail']
    assert ce.RECONCILE_ALERT in h.notes[-1]
    assert h.position_reads == 1  # the failed snapshot only: no point reading without a "before"
    assert len(h.signal.sent) == 1


def test_live_open_failed_with_positions_unreadable_afterwards_is_unavailable(h):
    order_id = started(h, dry_run=False)
    h.signal.receipt = {'configured': True, 'status': 'failed', 'reason': 'click_timeout'}
    h.positions = sequence(pos(LONG_OLD), RuntimeError('net'), RuntimeError('net'))
    h.price(93500.0)
    order = h.order(order_id)
    assert order['status'] == m.FAILED
    assert order['reconcile']['status'] == 'unavailable' and order['reconcile']['reads'] == 1
    assert '失败后读不到持仓' in order['status_detail']
    assert ce.RECONCILE_ALERT in h.notes[-1]
    assert len(h.signal.sent) == 1


@pytest.mark.parametrize('receipt,statuses', [
    ({'status': 'failed', 'reason': 'click_timeout'}, None),
    ({'status': 'queued'}, [{'status': 'failed', 'detail': 'rejected:qty_over_limit'}]),
])
def test_a_rehearsal_failure_reads_no_positions_and_records_no_reconcile(h, receipt, statuses):
    order_id = started(h)  # dry_run: a rehearsal cannot have moved the exchange
    h.signal.receipt = {'configured': True, **receipt}
    if statuses:
        h.signal.statuses = statuses
    h.price(93500.0)
    order = h.order(order_id)
    assert order['status'] == m.FAILED and 'reconcile' not in order
    assert 'positions_before' not in order['trigger']
    assert h.position_reads == 0
    assert not any('需人工核对' in note for note in h.notes)
    assert len(h.signal.sent) == 1


def live_crashed_mid_trigger(h, action=None):
    order_id = h.create(dry_run=False, action=action)
    trigger = {'at_ms': h.clock.ms, 'price': '93500', 'target': '93500', 'intent_id': f'co-{order_id}'}
    h.store.transition(order_id, m.TRIGGERING, h.clock.ms, '已触发，正在下单', trigger=trigger)
    h.clock.advance(30)
    return order_id


def test_live_open_recovered_after_a_crash_is_queried_not_resent(h):
    order_id = live_crashed_mid_trigger(h)
    h.signal.statuses = [{'status': 'done', 'detail': 'ok'}]
    h.start()
    h.engine.drain()
    order = h.order(order_id)
    assert order['status'] == m.DONE and h.signal.sent == []
    # The "before" picture died with the crash: unavailable, not a guess.
    assert order['reconcile']['status'] == 'unavailable' and h.position_reads == 0
    h.price(93600.0)
    assert h.signal.sent == []


def test_live_close_all_recovered_after_a_crash_still_reconciles(h):
    order_id = live_crashed_mid_trigger(h, action={'type': 'close_all'})
    h.signal.statuses = [{'status': 'done'}]
    h.positions = pos()
    h.start()
    h.engine.drain()
    order = h.order(order_id)
    assert h.signal.sent == [] and order['reconcile']['status'] == 'ok'


def test_reconcile_stops_at_shutdown_without_acting(h):
    order_id = started(h, dry_run=False)
    h.positions = pos(LONG_OLD)
    h.engine._wait = lambda _seconds: True  # the stop flag is set while the check waits
    h.price(93500.0)
    order = h.order(order_id)
    assert order['reconcile']['status'] == 'mismatch' and order['reconcile']['reads'] == 1
    assert len(h.signal.sent) == 1


def test_reconcile_runs_in_its_own_thread_and_never_blocks(tmp_path, monkeypatch):
    store = CondStore(str(tmp_path / 'storage'))
    engine = ce.CondEngine(store, ticker_factory=FakeTicker, signal=FakeSignal(), notify=lambda _t: None,
                           keep_awake=FakeKeepAwake())
    release = threading.Event()
    running = []

    def slow_reconcile(order_id):
        running.append(order_id)
        release.wait(5)

    monkeypatch.setattr(engine, 'reconcile', slow_reconcile)
    began = time.monotonic()
    engine._enqueue_reconcile('aaaaaaaaaaaa')
    engine._enqueue_reconcile('bbbbbbbbbbbb')
    assert time.monotonic() - began < 0.5  # the caller (dispatch / track thread) is never held up
    deadline = time.monotonic() + 2
    while len(running) < 2 and time.monotonic() < deadline:
        time.sleep(0.01)
    assert sorted(running) == ['aaaaaaaaaaaa', 'bbbbbbbbbbbb']  # both checks run at the same time
    assert engine._busy == 2
    release.set()
    for thread in engine._reconcile_threads:
        thread.join(2)
    assert engine._busy == 0


def test_a_slow_snapshot_read_does_not_hold_the_open_back(tmp_path, monkeypatch):
    monkeypatch.setattr(ce, 'RECONCILE_SNAPSHOT_SECONDS', 0.05)
    gate = threading.Event()

    def slow_positions():
        gate.wait(5)
        return pos(LONG_OLD)

    engine = ce.CondEngine(CondStore(str(tmp_path / 'storage')), ticker_factory=FakeTicker, signal=FakeSignal(),
                           read_positions=slow_positions, notify=lambda _t: None, keep_awake=FakeKeepAwake())
    began = time.monotonic()
    assert engine._snapshot_positions() is None
    assert time.monotonic() - began < 1
    gate.set()


@pytest.mark.parametrize('action,qty,before,after,status', [
    # open: exactly one new row of the order's size on that side
    ({'type': 'open', 'side': 'long'}, '0.05', [LONG_OLD], [LONG_OLD, LONG_NEW], 'ok'),
    ({'type': 'open', 'side': 'long'}, '0.050', [], [('long', 0.05, '93500')], 'ok'),
    ({'type': 'open', 'side': 'long'}, '0.05', [LONG_OLD], [LONG_OLD], 'mismatch'),
    ({'type': 'open', 'side': 'long'}, '0.05', [LONG_OLD], [LONG_OLD, ('long', 0.06, '93500')], 'mismatch'),
    # someone closed another long by hand at the same moment: count unchanged -> reported (false alarm, by design)
    ({'type': 'open', 'side': 'long'}, '0.05', [LONG_OLD], [LONG_NEW], 'mismatch'),
    # a short opened meanwhile does not disturb a long open
    ({'type': 'open', 'side': 'long'}, '0.05', [], [LONG_NEW, ('short', 0.2, '93000')], 'ok'),
    ({'type': 'open', 'side': 'long'}, '0.05', None, [LONG_NEW], 'unavailable'),
    ({'type': 'open', 'side': 'long'}, '0.05', [], None, 'unavailable'),
    ({'type': 'close_position', 'side': 'long', 'qty': '0.05', 'avg_px': '60196.4'}, None, None,
     [LONG_OLD], 'ok'),
    ({'type': 'close_position', 'side': 'long', 'qty': '0.050', 'avg_px': '60196.4'}, None, None,
     [('long', 0.05, '60196.4')], 'mismatch'),
    ({'type': 'close_all'}, None, None, [], 'ok'),
    ({'type': 'close_all'}, None, None, [('short', 0.01, '1')], 'mismatch'),
])
def test_reconcile_check(action, qty, before, after, status):
    def rows(items):
        return None if items is None else ce.btc_rows(pos(*items))

    assert ce.reconcile_check(action, qty, rows(before), rows(after))[0] == status


def test_btc_rows_ignores_other_symbols_and_refuses_unknown_sizes():
    answer = pos(LONG_OLD)
    answer['positions'].append({'symbol': 'ETHUSDT', 'side': 'long', 'qty': 1.0, 'avg_px_str': '3000'})
    assert ce.btc_rows(answer) == [{'side': 'long', 'qty': '0.1', 'avg_px': '60000.1'}]
    assert ce.btc_rows({'configured': False}) is None
    assert ce.btc_rows(pos(('long', None, '1'))) is None
