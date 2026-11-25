import json
import os

import pytest

from jesse.services import cond_model as m
from jesse.services import cond_store
from jesse.services.cond_store import CondStore, CondStoreError

NOW = 1_763_800_000_000


def request(n=1, **over):
    body = {
        'client_id': f'client-{n:04d}',
        'condition': {'kind': 'price', 'direction': 'up', 'price': '93500'},
        'action': {'type': 'open', 'side': 'long', 'qty_mode': 'fixed', 'qty': '0.05'},
    }
    body.update(over)
    return body


def tmp_files(store):
    return [f for f in os.listdir(store.storage_dir) if f.endswith('.tmp')]


@pytest.fixture
def store(tmp_path):
    return CondStore(str(tmp_path / 'storage'))


def test_default_paths_follow_cwd(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    s = CondStore()
    assert s.orders_path == os.path.join(os.getcwd(), 'storage', 'conditional-orders.json')
    assert s.journal_path.endswith(os.path.join('conditional-orders', 'journal.jsonl'))
    assert s.lock_path.endswith(os.path.join('conditional-orders', 'engine.lock'))


def test_create_persists_and_reads_back(store):
    result = store.create(request(), NOW)
    assert result['ok'] and not result['existing']
    order = result['order']
    assert store.get(order['id']) == order
    assert CondStore(store.storage_dir).list_orders() == [order]  # a fresh instance reads the same file
    assert store.count_active() == 1
    assert not tmp_files(store)


def test_create_validation_error_and_missing_file(store):
    assert store.list_orders() == []
    result = store.create(request(condition={'kind': 'price', 'direction': 'up', 'price': '-1'}), NOW)
    assert result['ok'] is False and result['reason'] == 'invalid_price'
    assert store.list_orders() == []
    assert store.create('nonsense', NOW)['reason'] == 'invalid_request'


def test_client_id_is_idempotent(store):
    first = store.create(request(), NOW)['order']
    again = store.create(request(), NOW + 5000)
    assert again['ok'] and again['existing'] and again['order']['id'] == first['id']
    assert len(store.list_orders()) == 1


def test_max_20_active_orders(store):
    for n in range(20):
        assert store.create(request(n), NOW)['ok']
    result = store.create(request(99), NOW)
    assert not result['ok'] and result['reason'] == 'too_many'
    # a cancelled order frees a slot
    first = store.list_orders()[-1]
    assert store.cancel(first['id'], NOW)['ok']
    assert store.create(request(99), NOW)['ok']


def test_cancel_rules(store):
    order = store.create(request(), NOW)['order']
    assert store.cancel('nosuchid0000', NOW)['reason'] == 'not_found'
    done = store.cancel(order['id'], NOW + 1)
    assert done['ok'] and done['order']['status'] == 'cancelled'
    assert store.cancel(order['id'], NOW + 2)['reason'] == 'not_active'
    other = store.create(request(2), NOW)['order']
    store.transition(other['id'], 'triggering', NOW)
    assert store.cancel(other['id'], NOW)['reason'] == 'not_active'


def test_transition_persists_and_rejects_illegal(store):
    order = store.create(request(), NOW)['order']
    trigger = {'at_ms': NOW + 1, 'price': '93501', 'intent_id': m.signal_id(order['id'])}
    updated = store.transition(order['id'], 'triggering', NOW + 1, '穿越', trigger=trigger, armed=False)
    assert updated['status'] == 'triggering' and updated['trigger'] == trigger and updated['armed'] is False
    assert store.get(order['id'])['status'] == 'triggering'
    with pytest.raises(ValueError):
        store.transition(order['id'], 'cancelled', NOW + 2)
    with pytest.raises(ValueError):
        store.transition(order['id'], 'sent', NOW + 2, status='done')  # not a patchable field
    store.transition(order['id'], 'sent', NOW + 2)
    store.transition(order['id'], 'done', NOW + 3, 'dry_run matches=1')
    with pytest.raises(ValueError):
        store.transition(order['id'], 'active', NOW + 4)  # terminal stays terminal
    assert store.transition('nosuchid0000', 'sent', NOW) is None


def test_trigger_at_most_once(store):
    order = store.create(request(), NOW)['order']
    store.transition(order['id'], 'triggering', NOW + 1)
    with pytest.raises(ValueError):
        store.transition(order['id'], 'triggering', NOW + 2)


def test_patch_fields_only(store):
    order = store.create(request(), NOW)['order']
    patched = store.patch(order['id'], NOW + 1, warning='对账不一致')
    assert patched['warning'] == '对账不一致' and patched['status'] == 'active' and patched['updated_ms'] == NOW + 1
    with pytest.raises(ValueError):
        store.patch(order['id'], NOW, status='done')


def test_update_condition_moves_the_trigger_and_journals(store):
    order = store.create(request(), NOW)['order']
    new_condition = {'kind': 'price', 'direction': 'down', 'price': '93600'}
    answer = store.update_condition(order['id'], new_condition, NOW + 5000)
    assert answer['ok'] is True
    updated = answer['order']
    assert updated['condition'] == new_condition and updated['armed'] is True
    assert updated['status'] == 'active' and updated['updated_ms'] == NOW + 5000
    assert updated['action'] == order['action'] and updated['client_id'] == order['client_id']
    assert store.get(order['id'])['condition']['price'] == '93600'  # persisted, not just returned
    assert not tmp_files(store)
    entry = store.read_journal()[-1]
    assert entry['event'] == 'updated' and entry['id'] == order['id'] and entry['ts_ms'] == NOW + 5000
    assert entry['old'] == {'kind': 'price', 'direction': 'up', 'price': '93500'}  # the pre-update snapshot
    assert entry['new'] == new_condition


def test_update_condition_re_arms_a_disarmed_order(store):
    order = store.create(request(), NOW)['order']
    store.patch(order['id'], NOW + 1, armed=False)
    updated = store.update_condition(order['id'], {'kind': 'price', 'direction': 'up', 'price': '94000'}, NOW + 2)
    assert updated['ok'] is True and updated['order']['armed'] is True
    assert store.get(order['id'])['armed'] is True


def test_update_condition_only_touches_an_active_order(store):
    missing = store.update_condition('nosuchid0000', {'kind': 'price', 'direction': 'up', 'price': '93600'}, NOW)
    assert missing == {'ok': False, 'reason': 'not_found', 'message': '没有这张条件单'}

    cancelled = store.create(request(1), NOW)['order']
    store.cancel(cancelled['id'], NOW + 1)
    refused = store.update_condition(cancelled['id'], {'kind': 'price', 'direction': 'up', 'price': '93600'}, NOW + 2)
    assert refused == {'ok': False, 'reason': 'not_active', 'message': '这张条件单已经不是等待触发状态，不能修改'}
    assert store.get(cancelled['id'])['condition']['price'] == '93500'  # untouched

    triggering = store.create(request(2), NOW)['order']
    store.transition(triggering['id'], 'triggering', NOW + 3, '穿越')
    running = store.update_condition(triggering['id'], {'kind': 'price', 'direction': 'up', 'price': '93600'}, NOW + 4)
    assert running['reason'] == 'not_active'
    assert store.get(triggering['id'])['condition']['price'] == '93500'
    assert [e['event'] for e in store.read_journal()].count('updated') == 0


def test_expire_due(store):
    fresh = store.create(request(1, expires_hours=2), NOW)['order']
    short = store.create(request(2, expires_hours=1), NOW)['order']
    assert store.expire_due(NOW + 3_599_999) == []
    expired = store.expire_due(NOW + 3_600_000)  # exactly at the deadline counts as expired
    assert [o['id'] for o in expired] == [short['id']]
    assert store.get(short['id'])['status'] == 'expired' and store.get(fresh['id'])['status'] == 'active'


def test_list_filters_and_order(store):
    a = store.create(request(1), NOW)['order']
    b = store.create(request(2), NOW + 10)['order']
    store.cancel(a['id'], NOW + 20)
    assert [o['id'] for o in store.list_orders()] == [b['id'], a['id']]
    assert [o['id'] for o in store.list_orders(include_closed=False)] == [b['id']]
    assert len(store.list_orders(limit=1)) == 1


def test_atomic_write_keeps_old_file_when_replace_fails(store, monkeypatch):
    first = store.create(request(1), NOW)['order']
    with open(store.orders_path, encoding='utf-8') as f:
        before = f.read()

    def boom(*args):
        raise OSError('disk full')

    monkeypatch.setattr(cond_store.os, 'replace', boom)
    with pytest.raises(OSError):
        store.create(request(2), NOW)
    monkeypatch.undo()
    with open(store.orders_path, encoding='utf-8') as f:
        assert f.read() == before
    assert [o['id'] for o in store.list_orders()] == [first['id']]
    assert not tmp_files(store)


def test_atomic_write_keeps_old_file_when_dump_fails(store, monkeypatch):
    store.create(request(1), NOW)
    with open(store.orders_path, encoding='utf-8') as f:
        before = f.read()

    def boom(*args, **kwargs):
        raise RuntimeError('half written')

    monkeypatch.setattr(cond_store.json, 'dump', boom)
    with pytest.raises(RuntimeError):
        store.create(request(2), NOW)
    monkeypatch.undo()
    with open(store.orders_path, encoding='utf-8') as f:
        assert f.read() == before
    assert not tmp_files(store)


def test_corrupt_file_is_never_overwritten(store):
    os.makedirs(store.storage_dir)
    with open(store.orders_path, 'w', encoding='utf-8') as f:
        f.write('{"orders": [')
    with pytest.raises(CondStoreError):
        store.list_orders()
    with pytest.raises(CondStoreError):
        store.create(request(), NOW)
    with open(store.orders_path, encoding='utf-8') as f:
        assert f.read() == '{"orders": ['
    with open(store.orders_path, 'w', encoding='utf-8') as f:
        json.dump({'orders': 'nope'}, f)
    with pytest.raises(CondStoreError):
        store.list_orders()


def test_closed_orders_truncated_but_unfinished_kept(store, monkeypatch):
    monkeypatch.setattr(cond_store, 'MAX_CLOSED_ORDERS', 5)
    keep = store.create(request(0), NOW)['order']
    ids = []
    for n in range(1, 9):
        order = store.create(request(n), NOW + n)['order']
        store.cancel(order['id'], NOW + 100 + n)
        ids.append(order['id'])
    remaining = {o['id'] for o in store.list_orders()}
    assert keep['id'] in remaining
    assert remaining - {keep['id']} == set(ids[-5:])  # the 5 most recently finished


def test_journal_is_append_only_and_records_changes(store):
    order = store.create(request(), NOW)['order']
    store.transition(order['id'], 'triggering', NOW + 1, '穿越')
    store.journal('engine_start', NOW + 2, note='x')
    entries = store.read_journal()
    assert [e['event'] for e in entries] == ['created', 'triggering', 'engine_start']
    assert entries[0]['id'] == order['id'] and entries[0]['ts_ms'] == NOW and '上穿' in entries[0]['summary']
    with open(store.journal_path, encoding='utf-8') as f:
        first_line = f.readline()
    store.journal('later', NOW + 3)
    with open(store.journal_path, encoding='utf-8') as f:
        assert f.readline() == first_line  # earlier lines untouched
    assert len(store.read_journal(limit=2)) == 2
    # a torn last line (crash mid-write) does not break reading
    with open(store.journal_path, 'a', encoding='utf-8') as f:
        f.write('{"event": "tor')
    assert len(store.read_journal()) == 4


def test_journal_failure_does_not_break_callers(store, monkeypatch):
    def boom(*args, **kwargs):
        raise OSError('read-only disk')

    monkeypatch.setattr(cond_store.os, 'makedirs', boom)
    store.journal('e', NOW)  # logged via jh.debug, must not raise


def test_engine_lock_is_exclusive(tmp_path):
    first = CondStore(str(tmp_path / 'storage'))
    second = CondStore(str(tmp_path / 'storage'))
    assert first.acquire_engine_lock() is True
    assert first.acquire_engine_lock() is True  # re-entrant for the holder
    assert second.acquire_engine_lock() is False
    first.release_engine_lock()
    assert second.acquire_engine_lock() is True
    assert first.acquire_engine_lock() is False
    second.release_engine_lock()
    first.release_engine_lock()  # releasing twice is harmless


def test_different_storage_dirs_do_not_share_the_lock(tmp_path):
    a, b = CondStore(str(tmp_path / 'a')), CondStore(str(tmp_path / 'b'))
    assert a.acquire_engine_lock() and b.acquire_engine_lock()
    a.release_engine_lock()
    b.release_engine_lock()
