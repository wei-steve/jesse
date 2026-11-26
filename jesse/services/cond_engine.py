"""
Conditional order engine (C3, C8): watches the Deepcoin last price in the backend and fires each order once. A price
order (`kind == "price"`) has a fixed trigger price; an indicator order (`kind == "indicator"`, C8) follows a line of
the Deepcoin BTC perpetual chart plus an offset, recomputed on every price from the candle cache (`cond_candles`).

Design: `jesse-project/docs/DESIGN-conditional-orders.md` §4.2 (threads), §5 (crossing, gaps, restarts), §6 (dispatch),
§8 (failures) and the owner's decisions at its end. The rules that protect money, in the order they apply:

1. **Trigger at most once.** Before anything is sent the order is moved to `triggering` and saved (fsync). The signal id
   is derived from the order id (`co-<id>`), so the receiver deduplicates it, and an order found in `triggering` / `sent`
   after a restart is only *queried* at the receiver, never sent again.
2. **Never trade on a blind spot.** If no price was judged for more than `LONG_GAP_SECONDS` (restart, Mac sleep, feed
   outage, unreadable orders file), an order that existed through that blind period and is already past its trigger
   price on the first new price is marked `missed`, not fired. A shorter gap fires "late" (recorded as `late_ms`).
3. **Opening is bounded, closing is not.** An open whose actual price is more than `OPEN_GAP_LIMIT` away from its
   trigger price is abandoned (`gap_too_far`); closes always go.
4. **Live only when both switches say so.** `LIVE_ALLOWED` (on since task C14, owner's approval 2026-11-22) is the
   backend master switch: while it is False every intent carries `dry_run: true`, whatever the order says. With it on,
   an order is live only when it was created with the page's 实盘 switch on (`dry_run: false`); the switch is off on
   every page load, so an order the owner did not deliberately make live stays a rehearsal.
5. **No retries, no copies of the signal path.** Health, sending and status all go through `trade_signal`
   (`get_health` / `send_intent` / `get_status`), so its validation, TTL, position cap, signing and dry-run handling stay
   the only implementation. Any failure ends the order as `failed` with a Chinese reason; it is never resent.
6. **A reported failure is not proof of nothing.** A live order whose receiver said `failed` is read once against the
   positions: if they moved, the order ends `needs_check` with a voice reminder (the exchange may have filled what the
   receiver reported as failed, and a second order would double the position). Nothing is ever resent.
7. **Reconciliation only reports.** A live order that ends `done` is checked against the Deepcoin positions for up to
   `RECONCILE_SECONDS` (design §6 step 9). A mismatch or an unreadable answer adds a `reconcile` note, a journal line, a
   page event and a voice reminder - it never sends, retries or "repairs" anything.

Indicator orders (design §4.4, §5.4): the line value L is the indicator of the chart's newest **closed** bar, so the
trigger price T = L + offset stays fixed for the whole forming bar instead of being dragged along by the live price
(owner's rule: a forming-bar line runs away from the price it is supposed to be crossed by). Once the bar closes and
its candle is filled, L moves to that bar and T with it, which is what `cause: bar_roll` reports. Crossing is judged
like a price order (`armed` + "price on the after side"), the trigger records L and T, and `cause` says whether the
price crossed the line (`price`) or a new bar moved the line across a still price (`bar_roll`). While the candles of
that chart cannot be trusted (read failure, a close not yet filled, too little history) the order is not judged at
all; that time counts as a blind period per order, so the long-gap rule (`missed`) applies to it too.

Threads: one engine thread owns the price feed and judges every price; one dispatch thread sends (closes are queued
ahead of opens); one tracking thread polls `/signal/status`, so a 60-second status wait never delays another order's
send; one candle thread keeps the indicator charts current (network reads never block judging); each live `done`
order gets its own short-lived reconcile thread, so a 10-second position check never delays a send, a status poll or
another order's check. Every clock, the feed, the receiver, the balance/position reads, the voice notifier and `caffeinate` are injected,
which is how the tests run without a network, a real receiver, MQTT or `caffeinate`.
"""
import itertools
import os
import queue
import subprocess
import sys
import threading
import time
from collections import deque
from decimal import Decimal, InvalidOperation
from typing import Callable, Optional

import jesse.helpers as jh
from jesse.services import cond_candles, cond_model, deepcoin_ticker
from jesse.services.cond_candles import CondCandles
from jesse.services.cond_store import CondStore, CondStoreError

# Backend master switch (design §6 step 2, owner decision 6). False forces every trigger into a dry run. Turned on by
# task C14 after the owner's explicit approval (2026-11-22); an order is still a rehearsal unless the page's 实盘 switch
# was on when it was created. Setting it back to False is the emergency brake: it also covers orders already waiting.
LIVE_ALLOWED = True

# Owner decision 1: an open whose actual price is more than 0.5% from the trigger price is abandoned. Exactly 0.5% is
# still allowed ("超过" = strictly more). Closes have no limit: getting out matters more than the price.
OPEN_GAP_LIMIT = Decimal('0.005')
# Design §5.5: prices further apart than LATE_SECONDS are a short outage (fire late, record `late_ms`); more than
# LONG_GAP_SECONDS is a long one (owner decision 2: an order already past its price is `missed`).
LATE_SECONDS = 10
LONG_GAP_SECONDS = 60
# Expiry, orders-file reload and keep-awake are checked this often even when no price arrives.
HOUSEKEEPING_SECONDS = 1.0
# Design §6 step 8: poll `/signal/status` every second for at most a minute, then call it `unknown`.
STATUS_POLL_SECONDS = 1.0
STATUS_TRACK_SECONDS = 60.0
# With nothing to watch the engine lets go of the socket after this long (design §4.2 "no active order, no engine");
# a new order starts it again through `ensure_running()`. The delay avoids reconnect churn when orders come and go.
IDLE_STOP_SECONDS = 300.0
# `jesse run` shutdown budget (task C3): the engine is gone within this many seconds.
SHUTDOWN_SECONDS = 3.0
# The page long-poll (design §4.2) keeps this many recent events in memory.
MAX_EVENTS = 200
# The candle thread checks whether a chart bar closed (and needs its fill) this often.
CANDLE_REFRESH_SECONDS = 1.0
# Design §6 step 9: after a live `done`, read the positions every second for at most this long. The receiver reports
# `done` once its click went through; the exchange's position list can lag that by a moment, hence several reads.
RECONCILE_SECONDS = 10.0
RECONCILE_POLL_SECONDS = 1.0
# The "before" position snapshot of a live order is read right before sending. The intent's TTL is 3 s from the
# trigger, so the snapshot may take at most this long; a slower read sends without one (reconcile: unavailable)
# rather than letting a bookkeeping read make the order itself late.
RECONCILE_SNAPSHOT_SECONDS = 1.0
# After a live failure the order is no longer on the 3 s send TTL path, so give the one post-failure position read
# more headroom (3 s) and force-bypass the 1 s `read_positions` cache so a fast failure never compares against the
# pre-send cached answer.
FAIL_CHECK_TIMEOUT_SECONDS = 3.0
RECONCILE_ALERT = '条件单对账不一致，请到 Deepcoin 确认'

# Receiver `/signal/status` values (contract §3) and what they make of an order.
RECEIVER_FINAL = {'done': cond_model.DONE, 'failed': cond_model.FAILED, 'expired': cond_model.FAILED,
                  'cancelled': cond_model.FAILED}
RECEIVER_PENDING = frozenset({'queued', 'running'})
UNFINISHED = frozenset({cond_model.ACTIVE, cond_model.TRIGGERING, cond_model.SENT})
CLOSE_TYPES = frozenset({'close_all', 'close_position'})

# Voice reminder (owner decision 3): the owner's own publisher, called exactly as their global instructions give it.
# The text travels as argv[1], never spliced into the code string, and the publisher reads its own connection settings;
# this module never reads, prints or passes any MQTT configuration.
MQTT_PYTHON = '/opt/homebrew/bin/python3'
MQTT_MODULE_DIR = '/Users/steven/btc-mqtt-monitor'
MQTT_SCRIPT = ('import sys; sys.path.insert(0, "/Users/steven/btc-mqtt-monitor"); import btc_monitor; '
               'btc_monitor.publish({"text": sys.argv[1], "source": "claude", "kind": "agent_status"})')
MQTT_TIMEOUT_SECONDS = 30
CAFFEINATE = '/usr/bin/caffeinate'

REASON_TEXT = {
    'not_configured': '下单器未配置，条件单未执行',
    'offline': '下单器离线，条件单未执行',
    'chrome_down': '调试 Chrome 未连，条件单未执行',
    'balance_unreadable': '读不到钱包余额，算不出半量/全量，条件单未执行',
    'qty_too_small': '钱包余额算出的数量不足 0.01 BTC，条件单未执行',
    'positions_unreadable': '读不到持仓，无法确认要平的那张还在，条件单未执行',
    'position_gone': '要平的那张持仓已经不在了，条件单未执行',
    'shutdown': 'jesse 正在关闭，条件单未发出',
    'error': '条件单执行出错，未发出',
}


# --- pure helpers -------------------------------------------------------------------------------------------------
def price_text(price) -> str:
    """A feed price as a plain decimal string. `repr` of a float is its shortest round-trip form (93500.5 stays
    93500.5), so the Decimal comparison of design §5.1 sees exactly the number the exchange sent."""
    dec = Decimal(repr(float(price)))
    text = format(dec, 'f')
    if '.' in text:
        text = text.rstrip('0').rstrip('.')
    return text


def deviation(price, target) -> Decimal:
    """|price - target| / target as a Decimal (0.005 is 0.5%)."""
    p, t = Decimal(str(price)), Decimal(str(target))
    return abs(p - t) / t


def effective_receipt(receipt: dict) -> tuple:
    """`(status, reason)` of a `/signal` answer, reading a `duplicate` the way the page's `effectiveReceiptState` does:
    the receiver puts the id's previous state in `reason`, and an id it refused must never read as accepted."""
    status = str(receipt.get('status') or '')
    reason = str(receipt.get('reason') or '')
    if status != 'duplicate':
        return status, reason
    last = reason.strip()
    if last.startswith('rejected:'):
        return 'rejected', last
    if last in RECEIVER_PENDING or last in RECEIVER_FINAL:
        return last, ''
    return 'queued', ''


def health_rejection(health: dict, action_type: str) -> Optional[tuple]:
    """`(reason, detail)` when the receiver's `/health` does not allow this action, else None.

    Same rule as the page (contract v1.2, `computeTradeButtonStates`): an open needs `ok == true`; a close is stopped
    only by an unreachable receiver or a missing debug Chrome. The round-trip time is loopback here, so it is not judged.
    """
    if not isinstance(health, dict) or not health.get('configured'):
        return 'not_configured', REASON_TEXT['not_configured']
    if health.get('reason') == 'offline':
        return 'offline', REASON_TEXT['offline']
    blocking = [b for b in health.get('blocking') or [] if isinstance(b, dict)]
    if action_type == 'open':
        if health.get('ok') is not True:
            texts = '；'.join(str(b.get('text') or b.get('code') or '') for b in blocking) or '下单器未就绪'
            return 'unhealthy', f'下单器体检不过，条件单未执行：{texts}'
        return None
    if any(str(b.get('code') or '') == 'chrome_down' for b in blocking):
        return 'chrome_down', REASON_TEXT['chrome_down']
    return None


def position_exists(answer, action: dict) -> Optional[bool]:
    """Whether the split-position row an order wants to close is still open; None when positions are unreadable.

    Matched like the receiver matches the card: side + quantity (numerically) + the exchange's own `avg_px` text.
    """
    if not isinstance(answer, dict) or not answer.get('configured'):
        return None
    try:
        want_qty = Decimal(str(action.get('qty')))
    except InvalidOperation:
        return False
    for row in answer.get('positions') or []:
        if not isinstance(row, dict):
            continue
        if row.get('symbol') != cond_model.SYMBOL or row.get('side') != action.get('side'):
            continue
        if str(row.get('avg_px_str') or '').strip() != str(action.get('avg_px') or '').strip():
            continue
        try:
            if Decimal(str(row.get('qty'))) == want_qty:
                return True
        except InvalidOperation:
            continue
    return False


def action_text(order: dict) -> str:
    """Short Chinese action for voice reminders, e.g. `做多 0.05 BTC`, `做空 半量`, `全平`, `平指定多仓 0.05 BTC`."""
    action = order.get('action') or {}
    side = {'long': '多', 'short': '空'}.get(action.get('side'), '')
    if action.get('type') == 'open':
        qty = {'half': '半量', 'full': '全量'}.get(action.get('qty_mode')) or f"{action.get('qty')} BTC"
        return f'做{side} {qty}'
    if action.get('type') == 'close_position':
        return f"平指定{side}仓 {action.get('qty')} BTC"
    return '全平'


# --- reconciliation (design §6 step 9) ----------------------------------------------------------------------------
SIDE_TEXT = {'long': '多', 'short': '空'}


def _qty_text(value) -> Optional[str]:
    """A position or order quantity as a plain decimal string ('0.05'), or None when it is not a positive number.
    `parse_positions` gives floats rounded to 12 places; going through `repr` keeps 0.05 as 0.05, not 0.05000000001."""
    try:
        dec = Decimal(repr(value)) if isinstance(value, float) else Decimal(str(value))
    except (InvalidOperation, ValueError, TypeError):
        return None
    if not dec.is_finite() or dec <= 0:
        return None
    text = format(dec.normalize(), 'f')
    return text


def btc_rows(answer) -> Optional[list]:
    """The BTC perpetual rows of a `read_positions` answer as `[{side, qty, avg_px}]`, or None when the answer cannot be
    trusted for counting (not configured, malformed, or a row whose quantity is unknown because the contract size
    could not be read). Only these three fields are kept: they identify a split-position row, like the receiver does."""
    if not isinstance(answer, dict) or not answer.get('configured'):
        return None
    positions = answer.get('positions')
    if not isinstance(positions, list):
        return None
    rows = []
    for row in positions:
        if not isinstance(row, dict) or row.get('symbol') != cond_model.SYMBOL:
            continue
        if row.get('side') not in SIDE_TEXT:
            continue
        qty = _qty_text(row.get('qty'))
        if qty is None:
            return None
        rows.append({'side': row['side'], 'qty': qty, 'avg_px': str(row.get('avg_px_str') or '').strip()})
    return rows


def _row_key(row: dict) -> tuple:
    return row['side'], row['qty'], row['avg_px']


def _rows_text(rows: list) -> str:
    if not rows:
        return '无'
    return '、'.join(f"{SIDE_TEXT[r['side']]} {r['qty']} BTC（均价 {r['avg_px'] or '?'}）" for r in rows)


def fail_reconcile_check(before: Optional[list], after: Optional[list]) -> tuple:
    """`(status, detail)` of the one position read right after the receiver reported a failure: 'ok', 'changed' or
    'unavailable'.

    Multiset comparison of the whole BTC row picture (side + qty + avg_px, so split positions of one side are told
    apart): an added row and a removed row are reported separately, because either one means the exchange acted while
    the receiver claimed failure. Without both snapshots the answer is 'unavailable', never a guess.
    """
    if before is None:
        return 'unavailable', '触发前没读到持仓，无法确认是否已成交'
    if after is None:
        return 'unavailable', '失败后读不到持仓，无法确认是否已成交'
    pool = [_row_key(r) for r in before]
    added = []
    for row in after:
        key = _row_key(row)
        if key in pool:
            pool.remove(key)
        else:
            added.append(row)
    left = [_row_key(r) for r in after]
    removed = []
    for row in before:
        key = _row_key(row)
        if key in left:
            left.remove(key)
        else:
            removed.append(row)
    if not added and not removed:
        return 'ok', '失败后核对持仓未变化'
    parts = []
    if added:
        parts.append(f'新增：{_rows_text(added)}')
    if removed:
        parts.append(f'减少：{_rows_text(removed)}')
    return 'changed', '；'.join(parts)


def reconcile_check(action: dict, qty, before: Optional[list], after: Optional[list]) -> tuple:
    """`(status, detail)` of one position read after a live `done`: status is 'ok', 'mismatch' or 'unavailable'.

    - open: the side's row count went up by exactly one and the one new row (by side + qty + avg_px) has the order's
      quantity. Needs the snapshot taken right before sending; without it the answer is 'unavailable', never a guess.
    - close_position: the target row (side + qty + avg_px) is gone.
    - close_all: no BTC row is left.
    """
    action_type = action.get('type')
    if action_type == 'open' and before is None:
        return 'unavailable', '触发前没读到持仓，无法对账'
    if after is None:
        return 'unavailable', '读不到持仓，无法对账'
    if action_type == 'open':
        side = action.get('side')
        want = _qty_text(qty)
        old = [r for r in before if r['side'] == side]
        new = [r for r in after if r['side'] == side]
        remaining = [_row_key(r) for r in old]
        added = []
        for row in new:
            if _row_key(row) in remaining:
                remaining.remove(_row_key(row))
            else:
                added.append(row)
        if len(new) == len(old) + 1 and len(added) == 1 and added[0]['qty'] == want:
            return 'ok', f"新增{SIDE_TEXT[side]}仓 {added[0]['qty']} BTC（均价 {added[0]['avg_px'] or '?'}）"
        return 'mismatch', (f'期望{SIDE_TEXT.get(side, "")}仓多一张 {want} BTC，实际{SIDE_TEXT.get(side, "")}仓 '
                            f'{len(old)} 张 → {len(new)} 张，新出现：{_rows_text(added)}')
    if action_type == 'close_position':
        target = (action.get('side'), _qty_text(action.get('qty')), str(action.get('avg_px') or '').strip())
        if any(_row_key(r) == target for r in after):
            return 'mismatch', (f"要平的那张（{SIDE_TEXT.get(target[0], '')} {target[1]} BTC，均价 {target[2]}）"
                                f"还在")
        return 'ok', '要平的那张持仓已消失'
    if after:
        return 'mismatch', f'全平后 BTC 仍有 {len(after)} 张持仓：{_rows_text(after)}'
    return 'ok', 'BTC 持仓已为 0'


# --- side effects that are injected in tests ----------------------------------------------------------------------
def mqtt_notify(text: str, popen=subprocess.Popen) -> None:
    """Fire-and-forget voice reminder. Failures are swallowed (a reminder must never affect an order) and only the
    error type is logged; the child's output is discarded so nothing of the publisher's configuration can surface."""
    if not os.path.exists(MQTT_PYTHON) or not os.path.isdir(MQTT_MODULE_DIR):
        return
    try:
        process = popen([MQTT_PYTHON, '-c', MQTT_SCRIPT, text], stdin=subprocess.DEVNULL,
                        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
    except Exception as error:
        jh.debug(f'条件单：MQTT 语音提醒发送失败（{type(error).__name__}）')
        return

    def reap():
        try:
            process.wait(timeout=MQTT_TIMEOUT_SECONDS)
        except Exception:
            try:
                process.kill()
            except Exception:
                pass

    threading.Thread(target=reap, name='cond-mqtt-reap', daemon=True).start()


class KeepAwake:
    """`caffeinate -i` while there are unfinished orders (owner decision 5): it stops idle system sleep, not the screen
    lock or display sleep. `-w <pid>` makes caffeinate exit by itself when this process dies, so a crash cannot leave
    the Mac awake forever."""

    def __init__(self, popen=subprocess.Popen, binary: str = CAFFEINATE):
        self._popen = popen
        self._binary = binary
        self._process = None

    def set(self, on: bool) -> None:
        running = self._process is not None and self._process.poll() is None
        if on and not running:
            if sys.platform != 'darwin' or not os.path.exists(self._binary):
                return
            try:
                self._process = self._popen([self._binary, '-i', '-w', str(os.getpid())], stdin=subprocess.DEVNULL,
                                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                jh.debug('条件单：有有效条件单，已开启防睡眠（caffeinate -i）')
            except Exception as error:
                self._process = None
                jh.debug(f'条件单：防睡眠启动失败（{type(error).__name__}）')
        elif not on and self._process is not None:
            process, self._process = self._process, None
            try:
                process.terminate()
                process.wait(timeout=1)
            except Exception:
                try:
                    process.kill()
                except Exception:
                    pass
            jh.debug('条件单：没有有效条件单，已撤销防睡眠')


def _default_ticker(on_price):
    return deepcoin_ticker.DeepcoinTicker(on_price)


def _read_balance():
    from jesse.services import deepcoin_private
    return deepcoin_private.read_balance()


def _read_positions(force: bool = False):
    from jesse.services import deepcoin_private
    return deepcoin_private.read_positions(fresh=True, force=force)


def _signal_module():
    from jesse.services import trade_signal
    return trade_signal


# --- the engine ---------------------------------------------------------------------------------------------------
class CondEngine:
    def __init__(self, store: Optional[CondStore] = None, ticker_factory: Callable = _default_ticker, signal=None,
                 read_balance: Callable = _read_balance, read_positions: Callable = _read_positions,
                 notify: Callable[[str], None] = mqtt_notify, keep_awake=None,
                 now_ms: Callable[[], int] = None, monotonic: Callable[[], float] = time.monotonic,
                 wait: Optional[Callable[[float], bool]] = None, threaded: bool = True,
                 candles: Optional[CondCandles] = None):
        self.store = store or CondStore()
        self.candles = candles or CondCandles()
        self._ticker_factory = ticker_factory
        self._signal = signal or _signal_module()
        self._read_balance = read_balance
        self._read_positions = read_positions
        self._notify = notify
        self._keep_awake = keep_awake or KeepAwake()
        self._now_ms = now_ms or (lambda: int(time.time() * 1000))
        self._mono = monotonic
        self._stop = threading.Event()
        # `wait(seconds) -> stop requested`; tests pass one that advances their fake clock instead of sleeping.
        self._wait = wait or self._stop.wait
        self._threaded = threaded

        self._ticker = None
        self._thread: Optional[threading.Thread] = None
        self._workers: list = []
        self._dispatch_queue: queue.PriorityQueue = queue.PriorityQueue()
        self._track_queue: queue.Queue = queue.Queue()
        # Reconcile jobs: one thread each when threaded; `drain()` runs them in tests.
        self._reconcile_queue: queue.Queue = queue.Queue()
        self._reconcile_threads: list = []
        self._order_counter = itertools.count()
        self._busy = 0  # queued or running dispatch/track jobs; the engine never idles out while one is pending
        self._busy_lock = threading.Lock()

        self.state = 'stopped'
        self._active = False  # between a successful start() and stop() / idle stop
        self._life_lock = threading.RLock()  # start / idle stop decisions
        self._started_ms: Optional[int] = None
        # The last time prices were *judged* against the orders (not merely received): an unreadable orders file is
        # a blind period just like a feed outage, so it is measured from here.
        self._last_judged_ms: Optional[int] = None
        self._last_price: Optional[tuple] = None  # (price float, source, wall ms)
        self._last_housekeeping = None
        self._idle_since = None
        self._feed_was_down = False
        self._store_error: Optional[str] = None
        self._cache_key = None
        self._cache_orders: list = []
        # Indicator orders, memory only (design §3.2: never written per price). `_ind_state[id]` is the last judged
        # evaluation (wall ms, price, target, line, forming bar); `_ind_pause[id]` why the order is not judged now.
        self._ind_state: dict = {}
        self._ind_pause: dict = {}
        self._preexisting: set = set()  # ids of the unfinished orders found on disk when this run started

        self.seq = 0
        self._events: deque = deque(maxlen=MAX_EVENTS)
        self._events_lock = threading.Lock()

    # --- lifecycle ---------------------------------------------------------------------------------------------
    def start(self) -> bool:
        """Take the single-instance lock and start. False when another jesse process runs the engine."""
        with self._life_lock:
            if self._active and not self._stop.is_set():
                return True
            # A previous run may still be winding down after an idle stop: let it finish (it releases the file lock)
            # before this run takes the lock, so the two never overlap.
            for thread in [self._thread, *self._workers]:
                if thread is not None and thread is not threading.current_thread():
                    thread.join(SHUTDOWN_SECONDS)
            self._thread, self._workers = None, []
            if not self.store.acquire_engine_lock():
                self.state = 'locked_by_other'
                jh.debug('条件单引擎：另一个 jesse 进程正在运行引擎，本进程不运行')
                return False
            self._stop.clear()
            self._started_ms = self._now_ms()
            self._last_judged_ms = None
            self._last_housekeeping = None
            self._idle_since = None
            self._cache_key = None
            # A fresh start knows nothing about what the lines did meanwhile: every indicator order begins with the
            # restart rule, exactly like the price orders (`_last_judged_ms` above).
            self._ind_state, self._ind_pause = {}, {}
            self._ticker = self._ticker_factory(self._on_price)
            self.state = 'running'
            self._active = True
            self.store.journal('engine_started', self._started_ms, live_allowed=LIVE_ALLOWED)
            jh.debug(f'条件单引擎已启动（实盘总闸 LIVE_ALLOWED={LIVE_ALLOWED}）')
            self._recover()
            if self._threaded:
                self._workers = [threading.Thread(target=self._dispatch_worker, name='cond-dispatch', daemon=True),
                                 threading.Thread(target=self._track_worker, name='cond-track', daemon=True),
                                 threading.Thread(target=self._candle_worker, name='cond-candles', daemon=True)]
                for worker in self._workers:
                    worker.start()
                self._thread = threading.Thread(target=self._run, name='cond-engine', daemon=True)
                self._thread.start()
            return True

    def stop(self, timeout: float = SHUTDOWN_SECONDS) -> None:
        """Stop within `timeout` seconds. A `triggering` order is already on disk, so an interrupted dispatch is only
        ever queried after the next start, never resent."""
        deadline = time.monotonic() + timeout
        self._stop.set()
        ticker = self._ticker
        if ticker is not None:
            try:
                ticker.stop(timeout=0)  # closes the socket, which unblocks a read in progress
            except Exception:
                pass
        for thread in [self._thread, *self._workers, *self._reconcile_threads]:
            if thread is not None and thread is not threading.current_thread():
                thread.join(max(0.0, deadline - time.monotonic()))
        self._reconcile_threads = []
        self._ticker = None
        self._keep_awake.set(False)
        if self._active:
            self._active = False
            self.store.journal('engine_stopped', self._now_ms())
            self.store.release_engine_lock()
            self.state = 'stopped'

    def is_running(self) -> bool:
        return self._active and not self._stop.is_set()

    def _run(self) -> None:
        while not self._stop.is_set():
            try:
                self.step()
            except Exception as error:
                jh.debug(f'条件单引擎：意外错误 {type(error).__name__}: {error}')
                self._stop.wait(1.0)
            if self._idle_expired() and self._idle_exit():
                break

    def _idle_exit(self) -> bool:
        """Stop after IDLE_STOP_SECONDS with nothing to watch. Decided under the lifecycle lock with a fresh read of the
        file, so an order created at this moment either keeps the engine running or finds it stopped and restarts it
        (`ensure_running` -> `start`, which waits for this thread to finish)."""
        with self._life_lock:
            orders = self._unfinished(fresh=True)
            with self._busy_lock:
                busy = self._busy
            if orders is None or orders or busy or self._stop.is_set():
                self._idle_since = None
                return False
            self._active = False
            self._stop.set()
        jh.debug('条件单引擎：已没有条件单，停止盯价')
        ticker, self._ticker = self._ticker, None
        if ticker is not None:
            ticker.stop(timeout=0)
        self._keep_awake.set(False)
        self.store.journal('engine_idle_stop', self._now_ms())
        self.store.release_engine_lock()
        self.state = 'stopped'
        return True

    def step(self) -> None:
        """One engine step: one feed step (which may judge a price), then housekeeping when due."""
        self._ticker.tick()
        now = self._mono()
        if self._last_housekeeping is None or now - self._last_housekeeping >= HOUSEKEEPING_SECONDS:
            self._last_housekeeping = now
            self.housekeeping()

    def _idle_expired(self) -> bool:
        return self._idle_since is not None and self._mono() - self._idle_since >= IDLE_STOP_SECONDS

    # --- orders file -------------------------------------------------------------------------------------------
    def _unfinished(self, fresh: bool = False) -> Optional[list]:
        """Unfinished orders, or None while the orders file is unusable.

        Re-read only when the file changed (mtime/size) or `fresh`: prices arrive several times a second and the file
        may hold hundreds of finished orders. A stale cache is harmless because every state change goes through the
        store's check-and-set under its lock (a cancelled order cannot be moved to `triggering`).
        """
        try:
            stat = os.stat(self.store.orders_path)
            key = (stat.st_mtime_ns, stat.st_size)
        except FileNotFoundError:
            key = None
        except OSError:
            key = object()  # never equal: forces a read, which reports the problem
        try:
            if fresh or key != self._cache_key:
                self._cache_orders = self.store.list_orders(include_closed=False)
                self._cache_key = key
        except CondStoreError as error:
            self._store_failed(error)
            return None
        if self._store_error is not None:
            self._store_error = None
            self.state = 'running'
            self.store.journal('store_recovered', self._now_ms())
            jh.debug('条件单引擎：条件单文件已恢复可读，继续判定')
        return list(self._cache_orders)

    def _store_failed(self, error: CondStoreError) -> None:
        """Degrade instead of crashing: stop judging (nothing can be triggered without a saved `triggering` state),
        warn once, keep retrying every housekeeping round. The time without judging counts as a blind period."""
        self._cache_key = object()  # never equal to a file key: the next call reads (and re-checks) the file
        if self._store_error is None:
            self._store_error = str(error)
            self.state = 'store_error'
            jh.debug(f'条件单引擎：条件单文件损坏或无法读取，暂停判定（{error}）')
            self._safe_notify('条件单文件无法读取，条件单已暂停，请检查')

    # --- prices ------------------------------------------------------------------------------------------------
    def _on_price(self, price: float, source: str, _at=None) -> None:
        """Feed callback (engine thread). Judging errors are contained here so the feed keeps running."""
        now_ms = self._now_ms()
        self._last_price = (price, source, now_ms)
        try:
            self.judge(price, source, now_ms)
        except CondStoreError as error:
            self._store_failed(error)
        except Exception as error:
            jh.debug(f'条件单引擎：判定出错 {type(error).__name__}: {error}')

    def judge(self, price: float, source: str, now_ms: int) -> list:
        """Judge one accepted price against every active price order; returns the ids moved to `triggering`.

        Order of checks per design §5: expiry first (an order that expires at the same instant it crosses does not
        fire), then the blind-period rule, then arming, then crossing.
        """
        if self._stop.is_set():
            return []
        # Expiry itself is written by housekeeping (every second); here an order past `expires_ms` is simply skipped,
        # which is what makes expiry win over a crossing at the same instant without a file read per price.
        orders = self._unfinished()
        if orders is None:
            return []

        gap_start = self._last_judged_ms if self._last_judged_ms is not None else self._started_ms
        gap_ms = now_ms - gap_start if gap_start is not None else 0
        restart = self._last_judged_ms is None
        long_gap = restart or gap_ms > LONG_GAP_SECONDS * 1000
        late_ms = gap_ms if not long_gap and gap_ms > LATE_SECONDS * 1000 else None
        self._last_judged_ms = now_ms

        text = price_text(price)
        fired = []
        # Orders written off in this round, notified once at its end (a restart can write off many at once).
        missed = []
        try:
            for order in orders:
                if order.get('status') != cond_model.ACTIVE:
                    continue
                condition = order.get('condition') or {}
                if now_ms >= order.get('expires_ms', 0):
                    continue
                if condition.get('kind') == 'indicator':
                    try:
                        trigger, written_off = self._judge_indicator(order, float(price), text, source, now_ms)
                    except CondStoreError:
                        raise
                    except Exception as error:  # one bad row must not stop the others; logged once, not per price
                        self._note_pause(order.get('id'), {'reason': 'error', 'message':
                                         f'指标线判定出错（{type(error).__name__}: {error}），此单暂停判定'}, now_ms)
                        continue
                    if written_off is not None:
                        missed.append(written_off)
                    if trigger is not None and self._transition(order['id'], cond_model.TRIGGERING, now_ms,
                                                                '已触发，正在下单', trigger=trigger):
                        fired.append(order)
                    continue
                if condition.get('kind') != 'price':
                    continue
                try:
                    crossed = cond_model.is_crossed(condition.get('direction'), text, condition.get('price'))
                except (ArithmeticError, TypeError, ValueError):
                    jh.debug(f"条件单 {order.get('id')}：触发价无法比较，跳过")  # one bad row must not stop the others
                    continue
                if long_gap and order.get('created_ms', 0) < gap_start:
                    # The order existed through the whole blind period: a crossing now may be hours old (owner
                    # decision 2), so it is written off instead of fired.
                    if crossed:
                        detail = ('重启期间价格已越过触发价，此单未执行' if restart
                                  else f'行情中断超过 {LONG_GAP_SECONDS} 秒，期间价格已越过触发价，此单未执行')
                        written_off = self._transition(order['id'], cond_model.MISSED, now_ms, detail)
                        if written_off is not None:
                            missed.append(written_off)
                    elif not order.get('armed'):
                        self.store.patch(order['id'], now_ms, armed=True)
                    continue
                if not order.get('armed'):
                    # Arms only after seeing the "before crossing" side (design §5.1); phase 1 creates orders armed.
                    if not crossed:
                        self.store.patch(order['id'], now_ms, armed=True)
                    continue
                if crossed:
                    trigger = {'at_ms': now_ms, 'price': text, 'target': condition.get('price'), 'line_value': None,
                               'feed': source, 'cause': 'price', 'intent_id': cond_model.signal_id(order['id']),
                               'intent_type': (order.get('action') or {}).get('type')}
                    if late_ms is not None:
                        trigger['late_ms'] = late_ms
                    # Saved (fsync) before anything is queued: from here on the order can only be queried, never
                    # fired a second time.
                    if self._transition(order['id'], cond_model.TRIGGERING, now_ms, '已触发，正在下单',
                                        trigger=trigger):
                        fired.append(order)
        finally:
            # Queued even when a later order of this price hit a file error: an order saved as `triggering` must be
            # dispatched now, not left until the next restart. Closes before opens (design §4.2).
            for order in sorted(fired, key=lambda o: 0 if (o.get('action') or {}).get('type') in CLOSE_TYPES else 1):
                self._enqueue_dispatch(order)
            # Also on the error path: an order already written off is forgotten by the next start, so it must be
            # announced now (counting only transitions that really happened keeps it to one reminder per order).
            self._notify_missed(missed)
        return [order['id'] for order in fired]

    # --- indicator orders (C8) -----------------------------------------------------------------------------------
    def evaluate_condition(self, condition: dict, price: float, now_ms: int, load: bool = False) -> dict:
        """Line value and trigger price of a validated indicator condition when `price` is judged, or why it cannot be
        judged.

        L is the line of the newest closed bar of the condition's chart, so it does not depend on `price` (which is
        only the price to compare with the target); inside one bar the same L and T come back for every price.

        `{'ok': True, 'line_value', 'target', 'forming_time', 'closed_time', 'bars_used', 'series'}` or
        `{'ok': False, 'reason', 'message', 'series'}`. `load=True` (create / preview, run in a worker thread) reads the
        chart first when it is not cached or not current; the engine thread never does (no network on the judging
        path).
        """
        config, line, tail = cond_model.indicator_calc(condition['indicator'])
        key = cond_candles.series_key(condition['timeframe'], condition.get('day_boundary', 'utc8'))
        if load:
            self.candles.ensure(key, tail, now_ms)
        answer = self.candles.evaluate(key, tail, config, line, price, now_ms)
        answer['series'] = key
        if answer['ok']:
            answer['target'] = cond_model.indicator_target(condition['offset'], answer['line_value'])
        return answer

    def _judge_indicator(self, order: dict, price: float, text: str, source: str, now_ms: int) -> tuple:
        """One price against one active indicator order as `(trigger, written_off)`: the trigger record when it fires
        and the updated order when the restart rule writes it off; both None otherwise.

        The line is the last closed bar's indicator, so between closes the same target is compared with every price; a
        new closed bar can move the target across a still price (that is the `bar_roll` cause below).

        Same rules as a price order (design §5.1, §5.5), with the blind period measured per order: since its last
        judged price, or since its creation when it has never been judged (an order created before this engine
        started gets the restart rule). Time spent paused on unusable candles therefore counts as blind time.
        """
        order_id = order['id']
        condition = order['condition']
        direction = condition.get('direction')
        answer = self.evaluate_condition(condition, price, now_ms)
        if not answer['ok']:
            self._note_pause(order_id, answer, now_ms)
            return None, None
        self._note_pause(order_id, None, now_ms)
        target = answer['target']
        crossed = cond_model.is_crossed_float(direction, price, target)
        previous = self._ind_state.get(order_id)
        self._ind_state[order_id] = {'at_ms': now_ms, 'price': price, 'target': target,
                                     'line_value': answer['line_value'], 'forming_time': answer['forming_time'],
                                     'bars_used': answer['bars_used']}
        # Restart rule only for orders that were already on disk when this run started (`_recover`). An order created
        # through the route right after the route started the engine has a `created_ms` before the start too, but it
        # was checked against a fresh price at creation, so its blind time is measured from its creation instead.
        restart = previous is None and order_id in self._preexisting
        since = previous['at_ms'] if previous is not None else order.get('created_ms', now_ms)
        gap_ms = max(0, now_ms - since)
        if restart or gap_ms > LONG_GAP_SECONDS * 1000:
            # Owner decision 2: after a restart or a blind period of more than a minute, an order already past its
            # trigger is written off, never fired.
            if crossed:
                detail = ('重启期间价格已越过触发价，此单未执行' if restart
                          else f'行情或 K 线中断超过 {LONG_GAP_SECONDS} 秒，期间价格已越过触发价，此单未执行')
                return None, self._transition(order_id, cond_model.MISSED, now_ms, detail)
            if not order.get('armed'):
                self.store.patch(order_id, now_ms, armed=True)
            return None, None
        if not order.get('armed'):
            if not crossed:
                self.store.patch(order_id, now_ms, armed=True)
            return None, None
        if not crossed:
            return None, None
        # bar_roll: a new bar moved the line across the price - the previous price is already past the *new*
        # target (design §5.4). Otherwise the price itself crossed the line.
        rolled = (previous is not None and previous['forming_time'] != answer['forming_time']
                  and cond_model.is_crossed_float(direction, previous['price'], target))
        trigger = {'at_ms': now_ms, 'price': text, 'target': price_text(target),
                   'line_value': price_text(answer['line_value']), 'offset': dict(condition.get('offset') or {}),
                   'line': condition.get('line'), 'timeframe': condition.get('timeframe'),
                   'forming_time': answer['forming_time'], 'bars_used': answer['bars_used'], 'feed': source,
                   'cause': 'bar_roll' if rolled else 'price', 'intent_id': cond_model.signal_id(order_id),
                   'intent_type': (order.get('action') or {}).get('type')}
        if gap_ms > LATE_SECONDS * 1000:
            trigger['late_ms'] = gap_ms
        return trigger, None

    def _note_pause(self, order_id: str, answer: Optional[dict], now_ms: int) -> None:
        """Remember (and journal on change) why an indicator order is not judged; None = judged again."""
        current = self._ind_pause.get(order_id)
        if answer is None:
            if current is not None:
                del self._ind_pause[order_id]
                self.store.journal('candles_resumed', now_ms, id=order_id)
                jh.debug(f'条件单 {order_id}：K 线恢复，继续判定')
            return
        if current is not None and current['reason'] == answer['reason']:
            return
        self._ind_pause[order_id] = {'reason': answer['reason'], 'message': answer['message'], 'since_ms': now_ms}
        # Loading right after a start is routine; every other pause is worth a journal line.
        if answer['reason'] != 'candles_loading':
            self.store.journal('candles_paused', now_ms, id=order_id, reason=answer['reason'],
                               detail=answer['message'])
            jh.debug(f"条件单 {order_id}：{answer['message']}")

    def order_runtime(self, order_id: str) -> Optional[dict]:
        """What the engine currently knows of an indicator order (memory only), for the order list."""
        state = self._ind_state.get(order_id)
        pause = self._ind_pause.get(order_id)
        if state is None and pause is None:
            return None
        out = {'paused': dict(pause) if pause else None}
        if state is not None:
            out.update({'line_value': state['line_value'], 'target': state['target'], 'price': state['price'],
                        'at_ms': state['at_ms'], 'forming_time': state['forming_time'],
                        'bars_used': state['bars_used']})
        return out

    @staticmethod
    def _indicator_needs(orders: list) -> dict:
        """Chart series -> longest window of the active indicator orders on it."""
        needs = {}
        for order in orders:
            condition = order.get('condition') or {}
            if order.get('status') != cond_model.ACTIVE or condition.get('kind') != 'indicator':
                continue
            try:
                _, _, tail = cond_model.indicator_calc(condition['indicator'])
                key = cond_candles.series_key(condition['timeframe'], condition.get('day_boundary', 'utc8'))
            except Exception:
                continue  # a damaged row is reported when it is judged
            needs[key] = max(needs.get(key, 0), tail)
        return needs

    def _refresh_candles(self, now_ms: int) -> None:
        try:
            self.candles.refresh(now_ms)
        except Exception as error:
            jh.debug(f'条件单 K 线刷新出错 {type(error).__name__}: {error}')

    def _candle_worker(self) -> None:
        while not self._stop.is_set():
            self._refresh_candles(self._now_ms())
            if self._stop.wait(CANDLE_REFRESH_SECONDS):
                break

    def _transition(self, order_id: str, status: str, now_ms: int, detail: str, **fields) -> Optional[dict]:
        """Store transition that treats a lost race (the order was cancelled/expired meanwhile) as "not moved"."""
        try:
            updated = self.store.transition(order_id, status, now_ms, detail, **fields)
        except ValueError:
            jh.debug(f'条件单 {order_id}：状态已变，跳过 {status}')
            return None
        if updated is not None:
            self._event(updated, status, detail)
        return updated

    # --- housekeeping ------------------------------------------------------------------------------------------
    def housekeeping(self) -> None:
        """Every second: expire orders, reload the file, keep the Mac awake, note feed outages, decide idling."""
        now_ms = self._now_ms()
        try:
            expired = self.store.expire_due(now_ms)
            for order in expired:
                self._event(order, cond_model.EXPIRED, order.get('status_detail', ''))
        except CondStoreError as error:
            self._store_failed(error)
        else:
            self._notify_expired(expired)
        orders = self._unfinished(fresh=True)
        if orders is not None:
            self._keep_awake.set(bool(orders))
            self.candles.want(self._indicator_needs(orders), now_ms)
            active = {order.get('id') for order in orders if order.get('status') == cond_model.ACTIVE}
            for memory in (self._ind_state, self._ind_pause):
                for order_id in [key for key in memory if key not in active]:
                    memory.pop(order_id, None)
            if not self._threaded:
                self._refresh_candles(now_ms)  # tests: the candle thread's work, done in this thread
        feed_down = self._ticker is not None and self._ticker.state() == 'feed_down'
        if feed_down != self._feed_was_down:
            self._feed_was_down = feed_down
            self.store.journal('feed_down' if feed_down else 'feed_up', now_ms)
            jh.debug('条件单引擎：行情中断，暂停判定' if feed_down else '条件单引擎：行情恢复')
        with self._busy_lock:
            busy = self._busy
        if orders is not None and not orders and not busy:
            if self._idle_since is None:
                self._idle_since = self._mono()
        else:
            self._idle_since = None

    # --- recovery ----------------------------------------------------------------------------------------------
    def _recover(self) -> None:
        """Orders left in `triggering` / `sent` by a previous process: query the receiver only (design §3.3)."""
        orders = self._unfinished(fresh=True)
        self._preexisting = {order.get('id') for order in orders or []}
        for order in orders or []:
            if order.get('status') in (cond_model.TRIGGERING, cond_model.SENT):
                jh.debug(f"条件单 {order['id']}：上次停在 {order['status']}，只查回执，不重发")
                self._enqueue_track(order['id'], recovered=True)

    # --- queues ------------------------------------------------------------------------------------------------
    def _enqueue_dispatch(self, order: dict) -> None:
        with self._busy_lock:
            self._busy += 1
        priority = 0 if (order.get('action') or {}).get('type') in CLOSE_TYPES else 1
        self._dispatch_queue.put((priority, next(self._order_counter), order['id']))

    def _enqueue_track(self, order_id: str, recovered: bool = False) -> None:
        with self._busy_lock:
            self._busy += 1
        self._track_queue.put((order_id, recovered))

    def _done_job(self) -> None:
        with self._busy_lock:
            self._busy -= 1

    def _dispatch_worker(self) -> None:
        while not self._stop.is_set():
            try:
                _, _, order_id = self._dispatch_queue.get(timeout=0.2)
            except queue.Empty:
                continue
            try:
                self.dispatch(order_id)
            finally:
                self._done_job()

    def _track_worker(self) -> None:
        while not self._stop.is_set():
            try:
                order_id, recovered = self._track_queue.get(timeout=0.2)
            except queue.Empty:
                continue
            try:
                self.track(order_id, recovered)
            finally:
                self._done_job()

    def _enqueue_reconcile(self, order_id: str) -> None:
        """Check a live `done` order's positions. Its own thread when threaded: the check waits up to
        RECONCILE_SECONDS and must delay neither the dispatch/track threads nor another order's check."""
        with self._busy_lock:
            self._busy += 1
        if not self._threaded:
            self._reconcile_queue.put(order_id)
            return
        self._reconcile_threads = [t for t in self._reconcile_threads if t.is_alive()]
        thread = threading.Thread(target=self._reconcile_job, args=(order_id,), name=f'cond-reconcile-{order_id}',
                                  daemon=True)
        self._reconcile_threads.append(thread)
        thread.start()

    def _reconcile_job(self, order_id: str) -> None:
        try:
            self.reconcile(order_id)
        finally:
            self._done_job()

    def drain(self) -> None:
        """Run queued dispatch, tracking and reconcile jobs in the calling thread (tests, `threaded=False`)."""
        while True:
            try:
                _, _, order_id = self._dispatch_queue.get_nowait()
            except queue.Empty:
                break
            try:
                self.dispatch(order_id)
            finally:
                self._done_job()
        while True:
            try:
                order_id, recovered = self._track_queue.get_nowait()
            except queue.Empty:
                break
            try:
                self.track(order_id, recovered)
            finally:
                self._done_job()
        while True:
            try:
                order_id = self._reconcile_queue.get_nowait()
            except queue.Empty:
                break
            self._reconcile_job(order_id)

    # --- dispatch (design §6) ----------------------------------------------------------------------------------
    def dispatch(self, order_id: str) -> None:
        try:
            self._dispatch(order_id)
        except CondStoreError as error:
            # The order stays `triggering` on disk; the next start only queries its id.
            self._store_failed(error)
        except Exception as error:
            jh.debug(f'条件单 {order_id}：派发出错 {type(error).__name__}: {error}')

    def _dispatch(self, order_id: str) -> None:
        order = self.store.get(order_id)
        if order is None or order.get('status') != cond_model.TRIGGERING or not order.get('trigger'):
            return
        trigger = dict(order['trigger'])
        action = order.get('action') or {}
        action_type = action.get('type')
        dry_run = bool(order.get('dry_run', True)) or not LIVE_ALLOWED
        trigger['dry_run'] = dry_run
        sid = cond_model.signal_id(order_id)

        def fail(reason: str, detail: str) -> None:
            trigger['final'] = {'status': cond_model.FAILED, 'reason': reason, 'detail': detail}
            self._transition(order_id, cond_model.FAILED, self._now_ms(), detail, trigger=trigger)
            self._safe_notify(f'条件单已触发：{action_text(order)}，{"演练" if dry_run else "实盘"}，未执行：{detail}')

        pre_positions = None  # raw `read_positions` answer kept for a live close_position's "before" picture
        try:
            if action_type == 'open':
                gap = deviation(trigger['price'], trigger['target'])
                trigger['deviation_pct'] = format((gap * 100).quantize(Decimal('0.001')), 'f')
                if gap > OPEN_GAP_LIMIT:
                    return fail('gap_too_far', f"开仓偏离过大：触发价 {trigger['target']}，实际价 {trigger['price']}，"
                                               f"偏离 {trigger['deviation_pct']}%（上限 {OPEN_GAP_LIMIT * 100}%），放弃开仓")

            health = self._signal.get_health()
            rejection = health_rejection(health, action_type)
            if rejection is not None:
                return fail(*rejection)

            qty = action.get('qty')
            if action_type == 'open' and action.get('qty_mode') in ('half', 'full'):
                # Owner decision 4: sized from the wallet balance at the moment of triggering (read_balance caches 5 s
                # at most). The balance itself is never stored in the order or the journal.
                try:
                    answer = self._read_balance()
                except Exception:
                    answer = None
                balance = (answer or {}).get('balance') if isinstance(answer, dict) and answer.get('configured') else None
                bal = balance.get('bal') if isinstance(balance, dict) else None
                if bal is None:
                    return fail('balance_unreadable', REASON_TEXT['balance_unreadable'])
                qty = cond_model.ratio_qty(bal, action['qty_mode'])
                if not qty:
                    return fail('qty_too_small', REASON_TEXT['qty_too_small'])
            if action_type == 'close_position':
                try:
                    pre_positions = self._read_positions()
                    exists = position_exists(pre_positions, action)
                except Exception:
                    exists = None
                if exists is None:
                    return fail('positions_unreadable', REASON_TEXT['positions_unreadable'])
                if not exists:
                    return fail('position_gone', REASON_TEXT['position_gone'])
        except CondStoreError:
            raise
        except Exception as error:
            jh.debug(f'条件单 {order_id}：发送前检查出错 {type(error).__name__}')
            return fail('error', REASON_TEXT['error'])

        if self._stop.is_set():
            return fail('shutdown', REASON_TEXT['shutdown'])

        intent = {'type': action_type, 'id': sid, 'seq': 0, 'clicked_ms': trigger['at_ms'],
                  'symbol': cond_model.SYMBOL, 'dry_run': dry_run}
        if action_type == 'open':
            intent.update({'side': action.get('side'), 'qty': qty, 'ref_price': float(trigger['price'])})
            if action.get('max_positions') is not None:
                intent['max_positions'] = action['max_positions']
        elif action_type == 'close_position':
            intent.update({'side': action.get('side'), 'qty': action.get('qty'), 'avg_px': action.get('avg_px')})
        if qty is not None:
            trigger['qty'] = qty
        if not dry_run:
            # Design §6 step 9 needs the "before" picture, taken before the signal goes out, and a reported failure is
            # compared against it. Saved in the trigger (with the receipt) so a check after a restart can still use it;
            # None = could not be read. A close_position reuses the pre-send "is that row still open" answer (the same
            # request, a moment earlier) instead of paying for a second read.
            trigger['positions_before'] = (btc_rows(pre_positions) if action_type == 'close_position'
                                           else self._snapshot_positions())

        sent_at = self._now_ms()
        try:
            receipt = self._signal.send_intent(intent)
        except Exception as error:
            # The request may have left: never call it "not placed", find out by id instead.
            jh.debug(f'条件单 {order_id}：发送异常 {type(error).__name__}，改为查回执')
            receipt = {'configured': True, 'status': 'unknown', 'reason': 'error'}
        receipt = receipt if isinstance(receipt, dict) else {'configured': True, 'status': 'unknown'}
        trigger['latency_ms'] = {'to_send': sent_at - trigger['at_ms'], 'to_receipt': self._now_ms() - trigger['at_ms']}
        if not receipt.get('configured', True):
            return fail('not_configured', REASON_TEXT['not_configured'])

        status, reason = effective_receipt(receipt)
        trigger['receipt'] = {'status': str(receipt.get('status') or ''), 'reason': str(receipt.get('reason') or '')}
        mode = '演练' if dry_run else '实盘'
        if status == 'rejected':
            return fail(reason or 'rejected', f'下单器拒绝：{reason or "未说明原因"}')
        if status in RECEIVER_FINAL:
            final = RECEIVER_FINAL[status]
            if final == cond_model.FAILED:
                # The receiver says it failed, but a live order may already have moved the exchange: check, never resend.
                return self._finalize_receiver_failure(order_id, order, trigger, reason or status, from_dispatch=True)
            detail = '下单器已完成'
            trigger['final'] = {'status': final, 'detail': detail}
            updated = self._transition(order_id, final, self._now_ms(), detail, trigger=trigger)
            self._safe_notify(f'条件单已触发：{action_text(order)}，{mode}，{detail}')
            if updated is not None and final == cond_model.DONE and not dry_run:
                self._enqueue_reconcile(order_id)
            return
        if status in RECEIVER_PENDING:
            self._transition(order_id, cond_model.SENT, self._now_ms(), '已发给下单器，等待结果', trigger=trigger)
            self._safe_notify(f'条件单已触发：{action_text(order)}，{mode}，已发给下单器')
        else:
            # `unknown` (timeout / no reply) or anything unexpected: stay `triggering` and ask the receiver by id.
            self.store.patch(order_id, self._now_ms(), trigger=trigger, status_detail='未收到回执，正在查询结果')
            self._safe_notify(f'条件单已触发：{action_text(order)}，{mode}，未收到回执，正在查询')
        self._enqueue_track(order_id)

    # --- tracking (design §6 step 8, §3.3 crash recovery) ------------------------------------------------------
    def track(self, order_id: str, recovered: bool = False) -> None:
        try:
            self._track(order_id, recovered)
        except CondStoreError as error:
            self._store_failed(error)
        except Exception as error:
            jh.debug(f'条件单 {order_id}：查回执出错 {type(error).__name__}: {error}')

    def _track(self, order_id: str, recovered: bool) -> None:
        sid = cond_model.signal_id(order_id)
        deadline = self._mono() + STATUS_TRACK_SECONDS
        while True:
            order = self.store.get(order_id)
            if order is None or order.get('status') not in (cond_model.TRIGGERING, cond_model.SENT):
                return
            try:
                answer = self._signal.get_status(sid)
            except Exception:
                answer = {}
            status = str((answer or {}).get('status') or '')
            detail = str((answer or {}).get('detail') or '')
            trigger = dict(order.get('trigger') or {})
            if status in RECEIVER_FINAL:
                final = RECEIVER_FINAL[status]
                if final == cond_model.FAILED:
                    # Same check as in `_dispatch`: a failure reported later may still have filled at the exchange.
                    return self._finalize_receiver_failure(order_id, order, trigger, detail or status,
                                                           from_dispatch=False)
                text = f'下单器已完成{"：" + detail if detail else ""}'
                trigger['final'] = {'status': final, 'detail': detail or status}
                updated = self._transition(order_id, final, self._now_ms(), text, trigger=trigger)
                if updated is not None and final == cond_model.DONE and self._is_live(updated):
                    self._enqueue_reconcile(order_id)
                return
            if status in RECEIVER_PENDING and order.get('status') == cond_model.TRIGGERING:
                self._transition(order_id, cond_model.SENT, self._now_ms(), '已发给下单器，等待结果')
            if self._mono() >= deadline:
                text = ('触发时进程中断，状态未知，请到 Deepcoin 确认' if recovered
                        else '状态未知，请到 Deepcoin 确认')
                trigger['final'] = {'status': cond_model.UNKNOWN, 'detail': text}
                self._transition(order_id, cond_model.UNKNOWN, self._now_ms(), text, trigger=trigger)
                self._safe_notify(f'条件单{action_text(order)}{text}')
                return
            if self._wait(STATUS_POLL_SECONDS):
                return  # shutting down: the order stays on disk as it is and is queried after the next start

    # --- reconciliation (design §6 step 9) ----------------------------------------------------------------------
    @staticmethod
    def _is_live(order: dict) -> bool:
        """Whether the signal of this order went out live. The trigger records the decision made at send time; an order
        recovered from a crash before that was saved falls back to the same rule `_dispatch` applies."""
        trigger = order.get('trigger') or {}
        if 'dry_run' in trigger:
            return trigger['dry_run'] is False
        return order.get('dry_run', True) is False and LIVE_ALLOWED

    def _snapshot_positions(self, timeout: Optional[float] = None, force: bool = False) -> Optional[list]:
        """BTC rows right before a live order is sent (and once right after a live failure), or None. Bounded by
        `timeout` (defaulting to `RECONCILE_SNAPSHOT_SECONDS`) in threaded mode (a read still running after that is
        abandoned and its late answer never used). Pre-send reads keep the 1 s `read_positions(fresh=True)` cache so
        `send_intent`'s own max_positions check reuses them; post-failure checks pass `force=True` so a fast failure
        (<1 s after trigger) cannot read back the pre-send cached snapshot."""
        box = {}
        wait_s = RECONCILE_SNAPSHOT_SECONDS if timeout is None else timeout

        def read():
            try:
                if force and self._read_positions is _read_positions:
                    box['answer'] = _read_positions(force=True)
                else:
                    box['answer'] = self._read_positions()
            except Exception as error:
                box['error'] = type(error).__name__

        if not self._threaded:
            read()
        else:
            thread = threading.Thread(target=read, name='cond-snapshot', daemon=True)
            thread.start()
            thread.join(wait_s)
            if thread.is_alive():
                return None
        return btc_rows(box.get('answer'))

    def _finalize_receiver_failure(self, order_id: str, order: dict, trigger: dict, raw_detail: str,
                                   from_dispatch: bool) -> None:
        """End an order the receiver reported as failed, first checking a live order's positions once (H2).

        A receiver can report a failure after the click went through. Reading the positions once (no polling: the
        intent may still be running, so a changed picture is what matters, not a predicted one) tells the two cases
        apart: changed -> `needs_check` with a voice reminder, unchanged -> `failed`, unreadable -> `failed` with the
        alert. Whatever comes out, the signal is never sent again - a second order on top of a filled one is exactly
        the risk this check exists for.
        """
        is_live = trigger.get('dry_run') is False if 'dry_run' in trigger else self._is_live(order)
        if not is_live:
            # A rehearsal cannot have moved the exchange: the original failure path, unchanged.
            detail = f'下单器执行失败：{raw_detail}'
            trigger['final'] = {'status': cond_model.FAILED, 'detail': detail}
            self._transition(order_id, cond_model.FAILED, self._now_ms(), detail, trigger=trigger)
            if from_dispatch:
                self._safe_notify(f'条件单已触发：{action_text(order)}，演练，{detail}')
            return

        before = trigger.get('positions_before')
        reads = 0
        after = None
        if before is not None:
            # One forced read (bypassing the 1 s cache), and only when there is a "before" to compare it with.
            reads = 1
            after = self._snapshot_positions(timeout=FAIL_CHECK_TIMEOUT_SECONDS, force=True)
        check_status, check_detail = fail_reconcile_check(before, after)
        now_ms = self._now_ms()
        record = {'status': 'mismatch' if check_status == 'changed' else check_status,
                  'detail': check_detail, 'at_ms': now_ms, 'reads': reads}

        if check_status == 'changed':
            detail = (f'下单器报失败（{raw_detail}），但持仓已变化（{check_detail}），请到 Deepcoin 人工核对，'
                      f'切勿重复下单')
            trigger['final'] = {'status': cond_model.NEEDS_CHECK, 'detail': detail}
            self._transition(order_id, cond_model.NEEDS_CHECK, now_ms, detail, trigger=trigger, reconcile=record)
            self.store.journal('reconcile', now_ms, id=order_id, status='mismatch', detail=check_detail)
            jh.debug(f'条件单 {order_id}：{detail}')
            self._safe_notify(f'条件单需人工核对：{action_text(order)}，下单器报失败但持仓已变化（{check_detail}），'
                              f'请立刻到 Deepcoin 确认')
            return

        if check_status == 'ok':
            detail = f'下单器执行失败：{raw_detail}'
            trigger['final'] = {'status': cond_model.FAILED, 'detail': detail}
            self._transition(order_id, cond_model.FAILED, now_ms, detail, trigger=trigger, reconcile=record)
            self.store.journal('reconcile', now_ms, id=order_id, status='ok', detail=check_detail)
            if from_dispatch:
                self._safe_notify(f'条件单已触发：{action_text(order)}，实盘，{detail}')
            return

        detail = f'下单器执行失败：{raw_detail}（{check_detail}）'
        trigger['final'] = {'status': cond_model.FAILED, 'detail': detail}
        self._transition(order_id, cond_model.FAILED, now_ms, detail, trigger=trigger, reconcile=record)
        self.store.journal('reconcile', now_ms, id=order_id, status='unavailable', detail=check_detail)
        self._safe_notify(f'{RECONCILE_ALERT}：{action_text(order)}，下单器报失败且{check_detail}')

    def reconcile(self, order_id: str) -> None:
        try:
            self._reconcile(order_id)
        except CondStoreError as error:
            self._store_failed(error)
        except Exception as error:
            jh.debug(f'条件单 {order_id}：对账出错 {type(error).__name__}: {error}')

    def _reconcile(self, order_id: str) -> None:
        """Read the positions every RECONCILE_POLL_SECONDS until they match or RECONCILE_SECONDS pass, then record the
        result. Whatever comes out, nothing is sent: a mismatch is the owner's to look at on Deepcoin."""
        order = self.store.get(order_id)
        if order is None or order.get('status') != cond_model.DONE or not self._is_live(order):
            return
        trigger = order.get('trigger') or {}
        action = order.get('action') or {}
        before = trigger.get('positions_before')
        qty = trigger.get('qty', action.get('qty'))
        deadline = self._mono() + RECONCILE_SECONDS
        reads = 0
        last_readable = None  # (status, detail) of the last position answer that could be judged
        result = None
        while True:
            if action.get('type') == 'open' and before is None:
                result = reconcile_check(action, qty, before, None)  # no snapshot: more reads cannot help
                break
            try:
                after = btc_rows(self._read_positions())
            except Exception:
                after = None
            reads += 1
            status, detail = reconcile_check(action, qty, before, after)
            if status == 'ok':
                result = (status, detail)
                break
            if after is not None:
                last_readable = (status, detail)
            if self._mono() >= deadline:
                break
            if self._wait(RECONCILE_POLL_SECONDS):
                result = last_readable or ('unavailable', 'jesse 正在关闭，对账未完成')
                break
        if result is None:
            result = last_readable or ('unavailable', f'{int(RECONCILE_SECONDS)} 秒内读不到持仓，无法对账')
        status, detail = result
        now_ms = self._now_ms()
        record = {'status': status, 'detail': detail, 'at_ms': now_ms, 'reads': reads}
        updated = self.store.patch(order_id, now_ms, reconcile=record)
        self.store.journal('reconcile', now_ms, id=order_id, status=status, detail=detail)
        if status == 'ok':
            text = f'对账一致：{detail}'
        elif status == 'mismatch':
            text = f'对账不一致：{detail}，请到 Deepcoin 确认'
        else:
            text = f'无法对账：{detail}，请到 Deepcoin 确认'
        jh.debug(f'条件单 {order_id}：{text}')
        self._event(updated or order, 'reconcile', text, reconcile=status)
        if status != 'ok':
            self._safe_notify(f'{RECONCILE_ALERT}：{action_text(order)}，{detail}')

    # --- notifications and page events -------------------------------------------------------------------------
    def _notify_expired(self, expired: list) -> None:
        """One voice reminder per housekeeping round: a batch (e.g. after a long stop) is merged into one line so a
        mass expiry cannot flood the voice channel."""
        if not expired:
            return
        if len(expired) == 1:
            self._safe_notify(f'条件单已过期：{action_text(expired[0])}')
        else:
            self._safe_notify(f'有 {len(expired)} 张条件单已过期，请查看列表')

    def _notify_missed(self, missed: list) -> None:
        """Same merging rule for orders written off because their price was crossed while we were not watching: the
        owner would otherwise never learn that an order silently stopped waiting."""
        if not missed:
            return
        if len(missed) == 1:
            self._safe_notify(f"条件单已错过：{action_text(missed[0])}，{missed[0].get('status_detail', '')}")
        else:
            self._safe_notify(f'有 {len(missed)} 张条件单已错过，请查看列表')

    def _safe_notify(self, text: str) -> None:
        try:
            self._notify(text)
        except Exception as error:
            jh.debug(f'条件单：MQTT 语音提醒发送失败（{type(error).__name__}）')

    def _event(self, order: dict, kind: str, text: str, **extra) -> None:
        with self._events_lock:
            self.seq += 1
            self._events.append({'seq': self.seq, 'id': order.get('id'), 'kind': kind,
                                 'status': order.get('status'), 'text': text, 'ts': self._now_ms(), **extra})

    def events_since(self, seq: int) -> list:
        with self._events_lock:
            return [event for event in self._events if event['seq'] > seq]

    def latest_price(self) -> Optional[dict]:
        """The last accepted price for create-time arming (C4), or None when the feed is down or not started."""
        if self._ticker is None or self._last_price is None or self._ticker.state() == 'feed_down':
            return None
        price, source, at_ms = self._last_price
        return {'price': price, 'source': source, 'age_ms': self._now_ms() - at_ms}

    def status(self) -> dict:
        feed = self._ticker.state() if self._ticker is not None else 'off'
        state = self.state
        if state == 'running' and feed == 'feed_down':
            state = 'feed_down'
        price = self._last_price
        return {'state': state, 'feed': 'down' if feed == 'feed_down' else feed,
                'price': price[0] if price else None,
                'price_age_ms': self._now_ms() - price[2] if price else None,
                'live_allowed': LIVE_ALLOWED, 'seq': self.seq,
                'store_error': self._store_error, 'candles': self.candles.snapshot()}


# --- process-wide engine (used by app.py lifespan and, in C4, by the routes) ---------------------------------------
_ENGINE: Optional[CondEngine] = None
_ENGINE_LOCK = threading.Lock()


def get_engine() -> CondEngine:
    global _ENGINE
    with _ENGINE_LOCK:
        if _ENGINE is None:
            _ENGINE = CondEngine()
        return _ENGINE


def ensure_running() -> bool:
    """Start the engine if it is not running (after an order is created). False when another process holds the lock."""
    return get_engine().start()


def start_if_needed() -> bool:
    """App startup: run the engine only when there is something to watch or to recover. Never raises: a damaged
    orders file must not stop `jesse run`; it is reported (log + voice reminder) and the engine stays off."""
    engine = get_engine()
    try:
        orders = engine.store.list_orders(include_closed=False)
    except CondStoreError as error:
        engine.state = 'store_error'
        engine._store_error = str(error)
        jh.debug(f'条件单引擎：条件单文件损坏或无法读取，引擎未启动（{error}）')
        engine._safe_notify('条件单文件无法读取，条件单引擎未启动，请检查')
        return False
    except Exception as error:
        jh.debug(f'条件单引擎：启动检查出错 {type(error).__name__}: {error}')
        return False
    if not any(order.get('status') in UNFINISHED for order in orders):
        return False
    try:
        return ensure_running()
    except Exception as error:
        jh.debug(f'条件单引擎：启动失败 {type(error).__name__}: {error}')
        return False


def shutdown(timeout: float = SHUTDOWN_SECONDS) -> None:
    """App shutdown: stop the engine within `timeout` seconds (no-op when it never started)."""
    with _ENGINE_LOCK:
        engine = _ENGINE
    if engine is None or not engine.is_running():
        return
    engine.stop(timeout)
