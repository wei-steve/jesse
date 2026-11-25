"""
Conditional order storage (C2): the orders file, an append-only journal, and a single-instance engine lock.

Layout under the storage folder of the project `jesse run` was started in (design §3.1):

    storage/conditional-orders.json            every order's current state, replaced atomically
    storage/conditional-orders/journal.jsonl   append-only event log
    storage/conditional-orders/engine.lock     exclusive lock held by the one process running the engine

The folder is injectable so tests (and a future second consumer) never touch the real project.
No secrets, balances or account details are ever written here.
"""
import json
import os
import tempfile
import threading
import time
from typing import Optional

from jesse import helpers as jh
from jesse.services import cond_model

try:  # POSIX
    import fcntl
except ImportError:  # Windows: CI runs the suite there too
    fcntl = None
    import msvcrt

ORDERS_FILE = 'conditional-orders.json'
SUB_FOLDER = 'conditional-orders'
JOURNAL_FILE = 'journal.jsonl'
LOCK_FILE = 'engine.lock'
FILE_VERSION = 1

# Finished orders are history only; the file would otherwise grow forever. Active/triggering/sent orders are never
# dropped, whatever their number.
MAX_CLOSED_ORDERS = 500

# Fields a caller may change without a state change (`patch`). Everything else only moves through `transition`.
# `reconcile` is the live-order position check written after `done` (design §6 step 9); it never changes the status.
PATCHABLE_FIELDS = frozenset({'armed', 'status_detail', 'trigger', 'warning', 'reconcile'})


def default_storage_dir() -> str:
    """`<cwd>/storage`, the same project-relative folder the screenshots, labels and review-prefs use."""
    return os.path.join(os.getcwd(), 'storage')


def _now_ms() -> int:
    return int(time.time() * 1000)


class CondStoreError(Exception):
    """The orders file exists but cannot be used. Raised instead of starting from empty: overwriting an unreadable
    file would silently destroy orders the person still thinks are live."""


class CondStore:
    def __init__(self, storage_dir: Optional[str] = None):
        self.storage_dir = storage_dir or default_storage_dir()
        self.orders_path = os.path.join(self.storage_dir, ORDERS_FILE)
        self.folder = os.path.join(self.storage_dir, SUB_FOLDER)
        self.journal_path = os.path.join(self.folder, JOURNAL_FILE)
        self.lock_path = os.path.join(self.folder, LOCK_FILE)
        # The read-modify-write of the file must not interleave (engine thread, dispatcher thread, request threads).
        self._lock = threading.RLock()
        self._lock_handle = None

    # --- file IO -----------------------------------------------------------------------------------------------
    def _load(self) -> list:
        try:
            with open(self.orders_path, encoding='utf-8') as file:
                data = json.load(file)
        except FileNotFoundError:
            return []
        except (OSError, ValueError) as error:
            raise CondStoreError(f'条件单文件无法读取：{error}') from error
        orders = data.get('orders') if isinstance(data, dict) else None
        if not isinstance(orders, list):
            raise CondStoreError('条件单文件格式不对')
        return [order for order in orders if isinstance(order, dict)]

    def _write(self, orders: list) -> None:
        """Replace the file atomically: temp file in the same folder, fsync, `os.replace`.

        A crash or a full disk leaves the old file or the new one, never a half-written JSON; the temp file is removed
        when the write fails.
        """
        os.makedirs(self.storage_dir, exist_ok=True)
        handle, temp_path = tempfile.mkstemp(prefix='conditional-orders-', suffix='.tmp', dir=self.storage_dir)
        try:
            with os.fdopen(handle, 'w', encoding='utf-8') as file:
                json.dump({'version': FILE_VERSION, 'orders': orders}, file, ensure_ascii=False, indent=1)
                file.flush()
                os.fsync(file.fileno())
            os.replace(temp_path, self.orders_path)
        except BaseException:
            try:
                os.remove(temp_path)
            except OSError:
                pass
            raise

    @staticmethod
    def _prune(orders: list) -> list:
        """Keep every unfinished order and only the most recent `MAX_CLOSED_ORDERS` finished ones."""
        closed = [o for o in orders if cond_model.is_terminal(o.get('status'))]
        if len(closed) <= MAX_CLOSED_ORDERS:
            return orders
        closed.sort(key=lambda o: o.get('updated_ms', 0), reverse=True)
        drop = {id(o) for o in closed[MAX_CLOSED_ORDERS:]}
        return [o for o in orders if id(o) not in drop]

    def _save(self, orders: list) -> None:
        self._write(self._prune(orders))

    # --- journal -----------------------------------------------------------------------------------------------
    def journal(self, event: str, now_ms: Optional[int] = None, **data) -> None:
        """Append one JSON line (`ts_ms`, `event`, ...) and fsync it. Append-only: nothing ever rewrites this file.

        The orders file is the source of truth, so a journal failure is logged and swallowed instead of undoing or
        blocking a state change that already happened.
        """
        line = json.dumps({'ts_ms': _now_ms() if now_ms is None else now_ms, 'event': event, **data},
                          ensure_ascii=False, separators=(',', ':'))
        try:
            with self._lock:
                os.makedirs(self.folder, exist_ok=True)
                with open(self.journal_path, 'a', encoding='utf-8') as file:
                    file.write(line + '\n')
                    file.flush()
                    os.fsync(file.fileno())
        except OSError as error:
            jh.debug(f'条件单 journal 写入失败：{error}')

    def read_journal(self, limit: Optional[int] = None) -> list:
        """Journal entries oldest first (the last `limit` when given). Unparsable lines (a torn last line after a
        crash) are skipped."""
        try:
            with open(self.journal_path, encoding='utf-8') as file:
                lines = file.read().splitlines()
        except OSError:
            return []
        entries = []
        for line in lines:
            try:
                entries.append(json.loads(line))
            except ValueError:
                continue
        return entries[-limit:] if limit else entries

    # --- reads -------------------------------------------------------------------------------------------------
    def list_orders(self, include_closed: bool = True, limit: Optional[int] = None) -> list:
        """Orders newest first; unfinished ones only when `include_closed` is false."""
        with self._lock:
            orders = self._load()
        if not include_closed:
            orders = [o for o in orders if not cond_model.is_terminal(o.get('status'))]
        orders.sort(key=lambda o: o.get('created_ms', 0), reverse=True)
        return orders[:limit] if limit else orders

    def get(self, order_id: str) -> Optional[dict]:
        with self._lock:
            return next((o for o in self._load() if o.get('id') == order_id), None)

    def count_active(self) -> int:
        with self._lock:
            return sum(1 for o in self._load() if o.get('status') == cond_model.ACTIVE)

    # --- writes ------------------------------------------------------------------------------------------------
    def create(self, request, now_ms: Optional[int] = None) -> dict:
        """Validate and store a new order.

        Returns `{ok: True, order, existing}` or `{ok: False, reason, message}`. A repeated `client_id` returns the
        order that already exists (`existing: True`) so a retry over a weak network cannot create a second one.
        """
        now_ms = _now_ms() if now_ms is None else now_ms
        with self._lock:
            orders = self._load()
            client_id = request.get('client_id') if isinstance(request, dict) else None
            if isinstance(client_id, str):
                same = next((o for o in orders if o.get('client_id') == client_id), None)
                if same is not None:
                    return {'ok': True, 'order': same, 'existing': True}

            used = {o.get('id') for o in orders}
            order_id = cond_model.new_order_id()
            while order_id in used:
                order_id = cond_model.new_order_id()
            try:
                order = cond_model.validate_create(request, now_ms, order_id)
            except cond_model.CondValidationError as error:
                return {'ok': False, 'reason': error.reason, 'message': error.message}

            active = sum(1 for o in orders if o.get('status') == cond_model.ACTIVE)
            if active >= cond_model.MAX_ACTIVE_ORDERS:
                return {'ok': False, 'reason': 'too_many',
                        'message': f'同时有效的条件单最多 {cond_model.MAX_ACTIVE_ORDERS} 张，请先撤销不用的'}

            orders.append(order)
            self._save(orders)
        self.journal('created', now_ms, id=order['id'], summary=cond_model.describe_order(order))
        return {'ok': True, 'order': order, 'existing': False}

    def _update(self, order_id: str, change, now_ms: int):
        """Load, apply `change(order) -> order` to the one order, save. Returns the new order or None (not found)."""
        with self._lock:
            orders = self._load()
            for index, order in enumerate(orders):
                if order.get('id') == order_id:
                    updated = change(order)
                    orders[index] = updated
                    self._save(orders)
                    return updated
        return None

    def transition(self, order_id: str, new_status: str, now_ms: Optional[int] = None, detail: str = '',
                   **fields) -> Optional[dict]:
        """Move an order along the state machine and persist it (with optional patchable `fields`, e.g. `trigger`).

        Raises ValueError for an edge the state machine does not have (including any move out of a terminal state);
        returns None when the id does not exist.
        """
        now_ms = _now_ms() if now_ms is None else now_ms
        bad = set(fields) - PATCHABLE_FIELDS
        if bad:
            raise ValueError(f'fields not allowed in a transition: {sorted(bad)}')

        def change(order):
            updated = cond_model.transition(order, new_status, now_ms, detail)
            updated.update(fields)
            return updated

        updated = self._update(order_id, change, now_ms)
        if updated is not None:
            self.journal(new_status, now_ms, id=order_id, detail=detail)
        return updated

    def patch(self, order_id: str, now_ms: Optional[int] = None, **fields) -> Optional[dict]:
        """Change patchable fields (armed, a reconciliation `warning`, ...) without a state change."""
        now_ms = _now_ms() if now_ms is None else now_ms
        bad = set(fields) - PATCHABLE_FIELDS
        if bad:
            raise ValueError(f'fields not patchable: {sorted(bad)}')

        def change(order):
            updated = dict(order)
            updated.update(fields)
            updated['updated_ms'] = now_ms
            return updated

        return self._update(order_id, change, now_ms)

    def cancel(self, order_id: str, now_ms: Optional[int] = None) -> dict:
        """Cancel an `active` order. Anything that already triggered (or ended) cannot be cancelled: by then a signal
        may be on its way, and pretending otherwise would mislead."""
        now_ms = _now_ms() if now_ms is None else now_ms
        with self._lock:
            order = self.get(order_id)
            if order is None:
                return {'ok': False, 'reason': 'not_found', 'message': '没有这张条件单'}
            if order.get('status') != cond_model.ACTIVE:
                return {'ok': False, 'reason': 'not_active', 'message': '这张条件单已经不是等待触发状态，不能撤销'}
            updated = self.transition(order_id, cond_model.CANCELLED, now_ms, '主人撤销')
        return {'ok': True, 'order': updated}

    def update_condition(self, order_id: str, new_condition: dict, now_ms: Optional[int] = None) -> dict:
        """Replace the trigger of a still-waiting order (the person dragged its line) and re-arm it.

        Read, check and write all happen under the lock, so no cancel or trigger can slip between them: either the
        order was `active` when the new trigger was saved, or nothing changed. `armed` goes back to true because the
        caller has just verified the new trigger is still uncrossed (a fresh line must not stay disarmed by a blind
        period that belonged to the old one). Returns `{ok: True, order}` or `{ok: False, reason, message}`.
        """
        now_ms = _now_ms() if now_ms is None else now_ms
        with self._lock:
            orders = self._load()
            index = next((i for i, o in enumerate(orders) if o.get('id') == order_id), None)
            if index is None:
                return {'ok': False, 'reason': 'not_found', 'message': '没有这张条件单'}
            order = orders[index]
            if order.get('status') != cond_model.ACTIVE:
                return {'ok': False, 'reason': 'not_active',
                        'message': '这张条件单已经不是等待触发状态，不能修改'}
            old_condition = dict(order.get('condition') or {})
            updated = dict(order)
            updated['condition'] = dict(new_condition)
            updated['armed'] = True
            updated['updated_ms'] = now_ms
            orders[index] = updated
            self._save(orders)
        # `old` is the pre-update snapshot: the journal keeps what the trigger was, not a reference the caller mutates.
        self.journal('updated', now_ms, id=order_id, old=old_condition, new=dict(new_condition))
        return {'ok': True, 'order': updated}

    def expire_due(self, now_ms: Optional[int] = None) -> list:
        """Mark every `active` order whose `expires_ms` has passed as `expired`; returns the changed orders.

        The engine calls this before judging a price, so an order that expires at the same instant it crosses does not
        trigger (design §5.5).
        """
        now_ms = _now_ms() if now_ms is None else now_ms
        expired = []
        with self._lock:
            for order in self._load():
                if order.get('status') == cond_model.ACTIVE and now_ms >= order.get('expires_ms', 0):
                    updated = self.transition(order['id'], cond_model.EXPIRED, now_ms, '已到有效期')
                    if updated is not None:
                        expired.append(updated)
        return expired

    # --- single-instance lock ----------------------------------------------------------------------------------
    def acquire_engine_lock(self) -> bool:
        """Take the exclusive engine lock without blocking. False means another process (or store) holds it.

        The OS releases the lock when the process dies, so a crash never leaves a stale lock behind.
        """
        with self._lock:
            if self._lock_handle is not None:
                return True
            os.makedirs(self.folder, exist_ok=True)
            handle = open(self.lock_path, 'a+b')
            try:
                if fcntl is not None:
                    fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
                else:
                    handle.seek(0)
                    msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
            except OSError:
                handle.close()
                return False
            self._lock_handle = handle
            return True

    def release_engine_lock(self) -> None:
        with self._lock:
            handle, self._lock_handle = self._lock_handle, None
            if handle is None:
                return
            try:
                if fcntl is not None:
                    fcntl.flock(handle, fcntl.LOCK_UN)
                else:
                    handle.seek(0)
                    msvcrt.locking(handle.fileno(), msvcrt.LK_UNLCK, 1)
            except OSError:
                pass
            handle.close()
