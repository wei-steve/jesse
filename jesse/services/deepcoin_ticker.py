"""
Deepcoin's public last-price feed for the backend (conditional orders, design §4.3): the same topic-bus socket the
market page's `live-price.mjs` reads, plus a REST fallback, plus a filter against one-off bad prints.

Why a filter: a conditional order fires on a single price, so one corrupt print must never be enough. A price that sits
more than `BAD_JUMP` away from the median of the last prices is held back; it is only accepted when the next price
agrees with it (a real gap), and dropped when the next one is back near the old level.

Feed policy (all times from the injected clock, so the tests never sleep):
- WebSocket first: subscribe frame, a text `ping` every 10 seconds, no message for 30 seconds means a dead link and a
  reconnect, retry delays 1 / 2 / 5 / 10 / 30 / 60 seconds (reset by the first message of a connection, not by the
  connect itself: an endpoint that accepts and stays silent must keep backing off).
- REST every 2 seconds while the socket has not produced a price for 5 seconds (also while it is reconnecting).
- No price from either path for 10 seconds: state `feed_down`, and the owner of this object must not decide anything.

One thread, one connection. `tick()` is one step (a socket read of at most `READ_TIMEOUT`, or one REST request), so the
tests drive it directly with a fake socket and a fake clock; `start()` only loops it in a daemon thread. Nothing here
reads credentials: the stream and the ticker list are public.
"""
import json
import math
import statistics
import threading
import time
from collections import deque
from typing import Callable, Optional

import websocket

import jesse.helpers as jh

WS_URL = 'wss://stream.deepcoin.com/streamlet/trade/public/swap?platform=api'
DEFAULT_SYMBOL = 'BTC-USDT-SWAP'
PING_SECONDS = 10.0
SILENCE_SECONDS = 30.0
BACKOFF = (1.0, 2.0, 5.0, 10.0, 30.0, 60.0)
READ_TIMEOUT = 1.0
CONNECT_TIMEOUT = 10.0
REST_INTERVAL = 2.0
# REST takes over when the socket has been silent this long, and the feed is down when nothing at all arrived this long.
WS_STALE_SECONDS = 5.0
FEED_DOWN_SECONDS = 10.0
# Bad-print filter: compared with the median of the last HISTORY accepted prices.
HISTORY = 20
BAD_JUMP = 0.03


def ws_filter(symbol: str) -> str:
    """`BTC-USDT-SWAP` -> `DeepCoin_BTCUSDT`, the topic filter the socket expects."""
    return 'DeepCoin_' + symbol.upper().removesuffix('-SWAP').replace('-', '')


def subscribe_frame(symbol: str) -> str:
    """Topic 7 is the ticker of one instrument; LocalNo / ResumeNo are the values the page has always used."""
    return json.dumps({'SendTopicAction': {'Action': '1', 'FilterValue': ws_filter(symbol), 'LocalNo': 111,
                                           'ResumeNo': -1, 'TopicID': '7'}})


def parse_price(raw, symbol: str = DEFAULT_SYMBOL) -> Optional[float]:
    """The last price (`N`) of `symbol` in a `PO` push, or None for acks, other topics, other instruments, bad numbers.

    A frame may carry several instruments, so the row is matched on `I`, never just taken from `r[0]`.
    """
    try:
        message = json.loads(raw) if isinstance(raw, (str, bytes, bytearray)) else raw
    except ValueError:
        return None
    if not isinstance(message, dict) or message.get('a') != 'PO' or not isinstance(message.get('r'), list):
        return None
    code = ws_filter(symbol).removeprefix('DeepCoin_')
    for row in message['r']:
        data = row.get('d') if isinstance(row, dict) else None
        if not isinstance(data, dict) or str(data.get('I', '')).upper() != code:
            continue
        try:
            price = float(data.get('N'))
        except (TypeError, ValueError):
            return None
        return price if math.isfinite(price) and price > 0 else None
    return None


def open_socket(url: str = WS_URL):
    """The public socket. Plain `create_connection` needs no browser Origin header."""
    return websocket.create_connection(url, timeout=CONNECT_TIMEOUT, enable_multithread=False)


def fetch_rest_price(symbol: str = DEFAULT_SYMBOL) -> Optional[float]:
    """The REST ticker's `last` of `symbol`, sharing the page's request path; None when it is not in the list."""
    from jesse.services import market_sources
    for row in market_sources.fetch_deepcoin_tickers('swap'):
        if row['symbol'] == symbol:
            return row['last']
    return None


class PriceFilter:
    """Accepts a price unless it is a lone jump away from the recent median (see the module docstring)."""

    def __init__(self, history: int = HISTORY, jump: float = BAD_JUMP):
        self._prices = deque(maxlen=history)
        self._jump = jump
        self._held: Optional[float] = None

    def _far(self, price: float, reference: float) -> bool:
        return abs(price - reference) / reference > self._jump

    def accept(self, price: float) -> bool:
        if not self._prices:
            self._prices.append(price)
            return True
        if not self._far(price, statistics.median(self._prices)):
            self._held = None
            self._prices.append(price)
            return True
        if self._held is not None and not self._far(price, self._held):
            # Two prints in a row at the new level: a real gap, so the old history no longer describes the market.
            self._held = None
            self._prices.clear()
            self._prices.append(price)
            return True
        self._held = price
        return False


class DeepcoinTicker:
    """Last-price feed with `on_price(price, source, at)` called for every accepted price (`source`: `ws` or `rest`)."""

    def __init__(self, on_price: Callable[[float, str, float], None], symbol: str = DEFAULT_SYMBOL,
                 connect: Callable[[], object] = open_socket,
                 rest_price: Callable[[str], Optional[float]] = fetch_rest_price,
                 clock: Callable[[], float] = time.monotonic):
        self._on_price = on_price
        self._symbol = symbol
        self._connect = connect
        self._rest_price = rest_price
        self._clock = clock
        self._filter = PriceFilter()
        self._socket = None
        self._failures = 0
        self._next_connect = 0.0
        self._next_rest = 0.0
        self._next_ping = 0.0
        self._last_message_at = 0.0
        self._last_ws_price_at: Optional[float] = None
        self._last_price_at: Optional[float] = None
        self._last_price: Optional[float] = None
        self._last_source: Optional[str] = None
        self._started_at = clock()
        self._stop = threading.Event()
        self._thread: Optional[threading.Thread] = None

    def latest(self) -> Optional[tuple]:
        """`(price, source, at)` of the last accepted price, or None before the first one."""
        if self._last_price is None:
            return None
        return self._last_price, self._last_source, self._last_price_at

    def state(self) -> str:
        """`starting` before the first price, then `ws` / `rest`; `feed_down` after FEED_DOWN_SECONDS without a price."""
        last = self._last_price_at if self._last_price_at is not None else self._started_at
        if self._clock() - last > FEED_DOWN_SECONDS:
            return 'feed_down'
        return 'starting' if self._last_price_at is None else self._last_source

    def _emit(self, price: float, source: str) -> None:
        if not self._filter.accept(price):
            jh.debug(f'Deepcoin ticker: held back {source} price {price} (more than {BAD_JUMP:.0%} off the recent median)')
            return
        now = self._clock()
        self._last_price, self._last_source, self._last_price_at = price, source, now
        if source == 'ws':
            self._last_ws_price_at = now
        self._on_price(price, source, now)

    def _schedule_retry(self) -> float:
        delay = BACKOFF[min(self._failures, len(BACKOFF) - 1)]
        self._failures += 1
        self._next_connect = self._clock() + delay
        return delay

    def _drop_socket(self, reason: str) -> None:
        socket, self._socket = self._socket, None
        if socket is not None:
            try:
                socket.close()
            except Exception:
                pass
        delay = self._schedule_retry()
        if not self._stop.is_set():  # stop() closes the socket itself; that is not a drop worth logging
            jh.debug(f'Deepcoin ticker: socket {reason}, reconnecting in {delay:g}s')

    def _open(self) -> None:
        try:
            socket = self._connect()
            socket.send(subscribe_frame(self._symbol))
        except Exception as error:
            # Only the exception type is logged: it is a public feed, but a library message may quote the URL.
            jh.debug(f'Deepcoin ticker: connect failed ({type(error).__name__}), retrying in {self._schedule_retry():g}s')
            return
        now = self._clock()
        self._socket = socket
        self._last_message_at = now
        self._next_ping = now + PING_SECONDS

    def _read(self) -> None:
        now = self._clock()
        if now - self._last_message_at > SILENCE_SECONDS:
            self._drop_socket('silent')
            return
        if now >= self._next_ping:
            try:
                self._socket.send('ping')
            except Exception:
                self._drop_socket('ping failed')
                return
            self._next_ping = now + PING_SECONDS
        try:
            raw = self._socket.recv()
        except websocket.WebSocketTimeoutException:
            return
        except Exception:
            self._drop_socket('read failed')
            return
        if not raw:
            self._drop_socket('closed')
            return
        self._last_message_at = self._clock()
        self._failures = 0
        price = parse_price(raw, self._symbol)
        if price is not None:
            self._emit(price, 'ws')

    def _poll_rest(self) -> None:
        now = self._clock()
        ws_since = self._last_ws_price_at if self._last_ws_price_at is not None else self._started_at
        if now < self._next_rest or now - ws_since <= WS_STALE_SECONDS:
            return
        self._next_rest = now + REST_INTERVAL
        try:
            price = self._rest_price(self._symbol)
        except Exception as error:
            jh.debug(f'Deepcoin ticker: REST fallback failed ({type(error).__name__})')
            return
        if price is not None and price > 0:
            self._emit(price, 'rest')

    def tick(self) -> None:
        """One step: connect when due, read one frame, and use REST when the socket has gone quiet."""
        if self._socket is None and self._clock() >= self._next_connect:
            self._open()
        if self._socket is not None:
            self._read()
        self._poll_rest()
        if self._socket is None:
            # No read blocked this round, so do not spin while waiting for the next connect / REST slot.
            self._stop.wait(0.2)

    def start(self) -> None:
        if self._thread is not None and self._thread.is_alive():
            return
        self._stop.clear()
        self._thread = threading.Thread(target=self._run, name='deepcoin-ticker', daemon=True)
        self._thread.start()

    def _run(self) -> None:
        while not self._stop.is_set():
            try:
                self.tick()
            except Exception as error:
                jh.debug(f'Deepcoin ticker: unexpected {type(error).__name__}')
                self._stop.wait(1.0)
        socket, self._socket = self._socket, None
        if socket is not None:
            try:
                socket.close()
            except Exception:
                pass

    def stop(self, timeout: float = 3.0) -> None:
        self._stop.set()
        socket = self._socket
        if socket is not None:
            try:
                socket.close()  # unblocks a read in progress
            except Exception:
                pass
        if self._thread is not None:
            self._thread.join(timeout)
