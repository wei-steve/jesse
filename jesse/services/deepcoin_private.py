"""
The owner's own Deepcoin trades, for the 看行情 page's 「我的成交」 markers (T-59).

Deepcoin's trade endpoints are private (signed with an API key) and send no CORS headers, so the browser can never call
them itself: the page asks Jesse (`POST /review/market/fills`) and this module does the signing, the request and the
paging. Only read endpoints are ever called — `GET /deepcoin/trade/fills` and nothing else: no order, no cancel, no
amend.

The three credentials live in `.env.deepcoin` in the project folder (`jesse run`'s cwd) and are read on every request,
so the owner can paste them in without restarting Jesse. The file is parsed here instead of by dotenv, and nothing is
written into `os.environ` or into a module-level variable: the values exist only while one request is being built, and
they never reach the browser, a log line or an exception message (`_scrub` is the last line of defence).

The fills are kept on disk, one JSON file per instrument in `<cwd>/storage/deepcoin-fills/`, and a request only pulls
what the store does not have yet: the fills newer than the newest stored bill first (usually a single page), then a
little of the history when the chart's window reaches further back than the oldest stored fill. A store that is still
walking backwards answers with `complete: false` and the oldest fill it has (`covered_from`), so the page can say where
it is while it keeps drawing what is already there.

A page that already drew a range sends it back as `have_from` / `have_to` and gets only the increment (the fills newer
than that edge, plus the older ones the backfill has just added), flagged `partial: true`: a 13,000-fill history is one
large first answer, not one per 30-second poll. A sync that changes nothing leaves the file untouched.

Everything that decides what a request means and what comes back is a pure function (`parse_env`, `sign`,
`resolve_request`, `fills_query`, `parse_fills`, `page_oldest_bill`, `merge_fills`, `store_signature`, `store_answer`), so
`tests/test_deepcoin_private.py` runs without a network and without any real key. `fetch_page` is the only function that
goes out; a sync within 5 seconds of the previous one answers from the store alone, because the page polls every 30
seconds, asks again when its window grows left, and two tabs must not double the venue's load.
"""
import base64
import hmac
import json
import math
import os
import threading
import time
from datetime import datetime, timezone
from hashlib import sha256
from typing import Optional

import requests

from jesse.services import market_sources

BASE = 'https://api.deepcoin.com'
FILLS_PATH = '/deepcoin/trade/fills'
POSITIONS_PATH = '/deepcoin/account/positions'
INSTRUMENTS_PATH = '/deepcoin/market/instruments'
BALANCES_PATH = '/deepcoin/account/balances'
# Whitelist of read-only GET endpoints this module may ever call: no order, no cancel, no amend.
READ_PATHS = frozenset({FILLS_PATH, POSITIONS_PATH, INSTRUMENTS_PATH, BALANCES_PATH})
BALANCE_CACHE_TTL = 5.0
POSITIONS_CACHE_TTL = 3.0
POSITIONS_FRESH_MIN_INTERVAL = 1.0
INSTRUMENTS_CACHE_TTL = 3600.0
# The file the owner fills in, in the project folder. Relative to the cwd of `jesse run`, like storage/ and factors/.
ENV_FILE = '.env.deepcoin'
ENV_KEYS = ('DEEPCOIN_API_KEY', 'DEEPCOIN_API_SECRET', 'DEEPCOIN_API_PASSPHRASE')
# `instType` of the venue, per market of the page.
MARKET_TYPES = {'swap': 'SWAP', 'spot': 'SPOT'}
# Where the store lives, relative to the cwd of `jesse run` like storage/labels and storage/screenshots. One file per
# instrument: `resolve_request` has already forced the id through the symbol whitelist, so it is a plain file name.
STORE_FOLDER = os.path.join('storage', 'deepcoin-fills')
# The venue's own page size (its maximum).
PAGE_LIMIT = 100
# How far one sync may walk towards the newest stored fill: 20 pages of 100 fills is more than a day of active trading
# on one instrument, and it bounds the work a single request can cause. It is also where a store too old to be joined up
# is started over (see sync_store).
MAX_PAGES = 20
# How much history one request adds: 10 pages per poll, so a months-old chart fills in over the next few polls instead
# of in one slow request the venue might rate-limit.
BACKFILL_PAGES = 10
# A sync this soon after the previous one is answered from the store: the page polls every 30 seconds and asks again
# when its window grows left, so this only ever merges callers (two tabs, a reload) into one venue request.
SYNC_TTL = 5.0
# The page already has the fills up to `have_to`, so a fill 2 minutes before that edge is sent again (T-61): the venue's
# clock and the page's own last read can disagree by a little, and a fill that lands in the overlap is deduplicated by
# the page anyway — a missed one would stay missing until the page was reloaded.
HAVE_OVERLAP = 120
TIMEOUT = 10
# Deepcoin's edge refuses requests' own User-Agent the way its public endpoints do (see market_sources), so the private
# calls go out with the bare browser token. It says nothing about the owner; the key is in the headers.
USER_AGENT = market_sources.DEEPCOIN_FALLBACK_USER_AGENT


class DeepcoinError(Exception):
    """A readable reason for a bad request (400) or an unusable upstream / missing key (502)."""

    def __init__(self, message: str, status_code: int = 400):
        super().__init__(message)
        self.status_code = status_code


# --- Credentials --------------------------------------------------------------------------------------------------

def parse_env(text) -> dict:
    """`KEY=VALUE` lines of `.env.deepcoin` as a dict: comments and blank lines skipped, spaces and quotes trimmed.

    A value is kept verbatim (an inline `#` is part of a secret, not a comment); a line without `=` or with an empty
    key is not a setting and is dropped. The reader is deliberately as forgiving as a person pasting into a text
    editor expects, and nothing is ever logged.
    """
    values = {}
    for line in str(text or '').splitlines():
        line = line.strip()
        if not line or line.startswith('#'):
            continue
        key, separator, value = line.partition('=')
        key = key.strip()
        if not separator or not key:
            continue
        value = value.strip()
        # A quoted value is the same value: people quote keys that contain '#' or spaces.
        if len(value) >= 2 and value[0] == value[-1] and value[0] in ('"', "'"):
            value = value[1:-1]
        values[key] = value
    return values


def read_credentials(folder: Optional[str] = None) -> Optional[dict]:
    """The three credentials of `<cwd>/.env.deepcoin`, or None when the file or one of the three is missing.

    Read on every call (not cached, not loaded into `os.environ`) so filling the file in takes effect on the page's
    next 30-second poll, without restarting Jesse. A missing / unreadable file is not an error: it means 「未配置」.
    """
    path = os.path.join(folder or os.getcwd(), ENV_FILE)
    try:
        with open(path, encoding='utf-8') as file:
            values = parse_env(file.read())
    except OSError:
        return None
    credentials = {name: str(values.get(name) or '').strip() for name in ENV_KEYS}
    return credentials if all(credentials.values()) else None


def is_configured(folder: Optional[str] = None) -> bool:
    """Whether `.env.deepcoin` holds all three values (the page only needs to know yes / no)."""
    return read_credentials(folder) is not None


def _scrub(text, credentials: Optional[dict]) -> str:
    """`text` with every credential value replaced by `***`: the upstream's own message can quote anything."""
    result = str(text)
    for name in ENV_KEYS:
        value = (credentials or {}).get(name)
        if value:
            result = result.replace(str(value), '***')
    return result


# --- Signing ------------------------------------------------------------------------------------------------------
# Deepcoin signs like OKX: base64(HMAC_SHA256(secret, timestamp + METHOD + requestPath + body)). For a GET the query
# string is part of requestPath and the body is empty, so the cheapest request is still unambiguous.

def timestamp_text(now_ms: Optional[float] = None) -> str:
    """UTC ISO with milliseconds, the shape the venue wants: `2020-12-08T09:08:57.715Z`."""
    millis = int(time.time() * 1000) if now_ms is None else int(now_ms)
    stamp = datetime.fromtimestamp(millis / 1000, tz=timezone.utc)
    return stamp.strftime('%Y-%m-%dT%H:%M:%S.') + f'{millis % 1000:03d}Z'


def sign(secret: str, timestamp: str, method: str, request_path: str, body: str = '') -> str:
    """The `DC-ACCESS-SIGN` of one request: base64 of the HMAC-SHA256 over `timestamp + METHOD + path + body`."""
    message = f'{timestamp}{str(method).upper()}{request_path}{body}'.encode('utf-8')
    digest = hmac.new(str(secret).encode('utf-8'), message, sha256).digest()
    return base64.b64encode(digest).decode('ascii')


# --- One fills request --------------------------------------------------------------------------------------------

def resolve_request(market, symbol, begin, end=None, have_from=None, have_to=None) -> dict:
    """The `instType` / `instId` / range of one fills request, or DeepcoinError(400) for anything else.

    The page names the instrument the way the market list does (`BTC-USDT`) and the market separately; `swap` maps to
    the perpetual (`BTC-USDT-SWAP`). The result has to pass the same whitelist as the public Deepcoin proxy, so nothing
    but a USDT pair of that market can reach the signed endpoint.

    `have_from` / `have_to` (T-61) are the seconds the page already has fills for: both or neither, because an answer is
    only an increment when there is an edge to cut it against on both sides.
    """
    market = str(market or '').strip().lower()
    if market not in MARKET_TYPES:
        raise DeepcoinError(f'market 只能是 {" / ".join(MARKET_TYPES)}')
    code = str(symbol or '').strip().upper()
    base = code[: -len('-SWAP')] if code.endswith('-SWAP') else code
    instrument = base if market == 'spot' else f'{base}-SWAP'
    if not market_sources.DEEPCOIN_SYMBOL.match(instrument) or \
            instrument.endswith('-SWAP') != (market == 'swap'):
        raise DeepcoinError(f'不支持的 Deepcoin 品种：{symbol or "空"}（形如 BTC-USDT）')
    start = _seconds(begin, 'begin')
    finish = None if end is None else _seconds(end, 'end')
    if finish is not None and finish < start:
        raise DeepcoinError('end 不能早于 begin')
    held_from = None if have_from is None else _seconds(have_from, 'have_from')
    held_to = None if have_to is None else _seconds(have_to, 'have_to')
    if (held_from is None) != (held_to is None):
        raise DeepcoinError('have_from 和 have_to 要一起给（页面已有的成交时间范围）')
    return {'market': market, 'instType': MARKET_TYPES[market], 'symbol': base, 'instId': instrument,
            'begin': start, 'end': finish, 'have_from': held_from, 'have_to': held_to}


def _seconds(value, name: str) -> int:
    """A positive whole second from an int / float / numeric string."""
    if isinstance(value, bool) or value is None:
        raise DeepcoinError(f'{name} 必须是秒数（正整数）')
    try:
        number = int(float(value))
    except (TypeError, ValueError):
        raise DeepcoinError(f'{name} 必须是秒数（正整数）')
    if number <= 0:
        raise DeepcoinError(f'{name} 必须是正数（秒）')
    return number


def fills_query(inst_type: str, inst_id: str, begin: Optional[int] = None, end: Optional[int] = None,
                older_than: Optional[str] = None, limit: int = PAGE_LIMIT) -> str:
    """The query string of one page (without `?`). The venue counts milliseconds, the page seconds.

    Without `older_than` and without `begin` this is the newest page of the instrument, which is what a sync starts
    from: the store wants every fill since the last poll, not only the part of the history the chart shows. An older
    page is asked for by `after` (the oldest billId already loaded) alone, so the venue never has to combine the two
    filters.
    """
    params = [('instType', inst_type), ('instId', inst_id)]
    if older_than:
        # Deepcoin's docs say `before` pages to older fills, but the venue behaves like OKX (probed 2026-11-17 with a
        # real read-only key): `before=<billId>` returns the newest page again, `after=<billId>` returns the fills
        # older than that bill. So the older-page cursor goes out as `after`.
        params.append(('after', str(older_than)))
    elif begin is not None:
        params.append(('begin', str(int(begin) * 1000)))
        if end:
            params.append(('end', str(int(end) * 1000)))
    params.append(('limit', str(int(limit))))
    return '&'.join(f'{key}={value}' for key, value in params)


def parse_fills(rows, inst_id: Optional[str] = None, begin: Optional[int] = None,
                end: Optional[int] = None) -> list:
    """The venue's `data` rows as fills, oldest first, one row per trade.

    A row that is not a sane fill (no price / size / time, a side that is neither buy nor sell) is dropped instead of
    drawn, and the window is enforced here: paging can only ever add rows, and the page draws what it asked for.
    `instId` rows of another instrument are dropped too, so a venue that ignores the filter cannot put another pair's
    trades on this chart.
    """
    fills = {}
    for row in rows if isinstance(rows, list) else []:
        if not isinstance(row, dict):
            continue
        code = str(row.get('instId') or '').strip().upper()
        if inst_id and code and code != inst_id:
            continue
        price = _number(row.get('fillPx'))
        size = _number(row.get('fillSz'))
        time_ms = _number(row.get('ts'))
        side = str(row.get('side') or '').strip().lower()
        if price is None or size is None or time_ms is None:
            continue
        if price <= 0 or size <= 0 or time_ms <= 0 or side not in ('buy', 'sell'):
            continue
        time_ = int(time_ms // 1000)
        if begin is not None and time_ < begin:
            continue
        if end is not None and time_ > end:
            continue
        pos_side = str(row.get('posSide') or '').strip().lower()
        fee = _number(row.get('fee'))
        trade_id = str(row.get('tradeId') or '').strip()
        ord_id = str(row.get('ordId') or '').strip()
        fill = {'time': time_, 'price': price, 'size': size, 'side': side,
                'posSide': pos_side if pos_side in ('long', 'short') else '',
                'execType': str(row.get('execType') or '').strip().upper(),
                'fee': fee if fee is not None else 0.0,
                'feeCcy': str(row.get('feeCcy') or '').strip().upper(),
                'ordId': ord_id, 'tradeId': trade_id}
        # The trade id is the identity of one fill; a venue without one still gets a key from what it sent.
        key = trade_id or '|'.join([ord_id, str(row.get('billId') or ''), str(time_ms), str(price), str(size)])
        fills[key] = fill
    return sorted(fills.values(), key=lambda fill: (fill['time'], fill['tradeId'], fill['price']))


def _number(value) -> Optional[float]:
    """A finite float, or None for null / '' / text / NaN. Booleans are refused: `float(True)` is not a price."""
    if isinstance(value, bool) or value is None:
        return None
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    return number if math.isfinite(number) else None


def page_oldest_bill(rows) -> Optional[str]:
    """The smallest `billId` of one page: the cursor of the page before it (sent as `after`), or None when there is none.

    The venue lists the newest fill first, so this is the last row's id; taking the smallest of the page is the same
    answer without trusting that order, and billIds that are not numbers fall back to the last row that has one.
    """
    bills = []
    for row in rows if isinstance(rows, list) else []:
        if not isinstance(row, dict):
            continue
        bill = str(row.get('billId') or '').strip()
        if bill:
            bills.append(bill)
    if not bills:
        return None
    try:
        return str(min(int(bill) for bill in bills))
    except ValueError:
        return bills[-1]


def page_bills(rows) -> list:
    """The numeric `billId`s of one page: the only ids that can page (`after=`) and be compared as cursors."""
    return [number for number in (_bill_number((row or {}).get('billId'))
                                  for row in rows if isinstance(row, dict)) if number is not None]


def _bill_number(value) -> Optional[int]:
    """A bill id as a comparable integer, or None for null / '' / text."""
    text = str(value).strip() if value is not None and not isinstance(value, bool) else ''
    return int(text) if text.isdigit() else None


def _bill_text(value) -> Optional[str]:
    """A bill cursor as text (`after=` value), or None when it is not a number."""
    number = _bill_number(value)
    return None if number is None else str(number)


def bill_cursor(values, pick) -> Optional[str]:
    """The highest / lowest numeric bill id of `values` (each may be None or garbage), as text, or None for none."""
    numbers = [number for number in (_bill_number(value) for value in values) if number is not None]
    return str(pick(numbers)) if numbers else None


# --- The requests -------------------------------------------------------------------------------------------------

def check_read_path(path: str) -> str:
    """Whitelist gate: only the known read-only GET endpoints may be requested."""
    base = str(path or '').split('?', 1)[0]
    if base not in READ_PATHS:
        raise DeepcoinError(f'拒绝：路径不在只读白名单里（{base}）', status_code=400)
    return base


def _get_json(path: str, query: str = '', credentials: Optional[dict] = None) -> list:
    """One whitelisted read-only GET request (signed when `credentials` is given), returning `payload['data']`."""
    base = check_read_path(path)
    request_path = f'{base}?{query}' if query else base
    headers = {'Content-Type': 'application/json', 'User-Agent': USER_AGENT}
    if credentials is not None:
        timestamp = timestamp_text()
        headers.update({
            'DC-ACCESS-KEY': credentials['DEEPCOIN_API_KEY'],
            'DC-ACCESS-SIGN': sign(credentials['DEEPCOIN_API_SECRET'], timestamp, 'GET', request_path),
            'DC-ACCESS-TIMESTAMP': timestamp,
            'DC-ACCESS-PASSPHRASE': credentials['DEEPCOIN_API_PASSPHRASE'],
        })
    try:
        response = requests.get(f'{BASE}{request_path}', headers=headers, timeout=TIMEOUT)
    except requests.RequestException as error:
        raise DeepcoinError(f'Deepcoin 请求失败（{type(error).__name__}），稍后再试', status_code=502)
    if response.status_code in (401, 403):
        raise DeepcoinError('Deepcoin 拒绝了这个 API 密钥（HTTP '
                            f'{response.status_code}），检查 .env.deepcoin 的三个值是否属于同一个只读 APIKey',
                            status_code=502)
    if not response.ok:
        raise DeepcoinError(f'Deepcoin 请求失败（HTTP {response.status_code}），稍后再试', status_code=502)
    try:
        payload = response.json()
    except ValueError:
        raise DeepcoinError('Deepcoin 返回的不是 JSON，稍后再试', status_code=502)
    if not isinstance(payload, dict):
        raise DeepcoinError('Deepcoin 返回的不是 JSON 对象，稍后再试', status_code=502)
    code = str(payload.get('code', '')).strip()
    if code != '0':
        message = str(payload.get('msg') or '').strip()
        raise DeepcoinError(_scrub(f'Deepcoin 返回错误：{code} {message}'.strip(), credentials), status_code=502)
    data = payload.get('data')
    return data if isinstance(data, list) else []


def fetch_page(credentials: dict, query: str) -> list:
    """One signed `GET /deepcoin/trade/fills` page (`query` without the `?`), as the venue's raw `data` rows.

    The credentials go into headers only; a failure never carries them (the venue's own message is scrubbed, and a
    transport error is reported by its type, not by its text). Raises DeepcoinError(502) with a Chinese reason.
    """
    return _get_json(FILLS_PATH, query, credentials=credentials)


# --- The local store ----------------------------------------------------------------------------------------------
# The fills live in the project folder (`<cwd>/storage/deepcoin-fills/<instId>.json`), one JSON object per instrument:
# `{fills: [parsed fills, oldest first], newest_bill, oldest_bill, history_end, updated}`. The two bill cursors are the
# paging anchors of that file: `newest_bill` is where a sync of the new fills can stop, `oldest_bill` where the next walk
# into the past starts. They are kept beside the fills because a fill (the parsed row the page draws) carries no billId.
# A sync writes the file through a temp file + os.replace, so a reader never sees half a store.


def store_path(inst_id: str, folder: Optional[str] = None) -> str:
    """`<folder>/storage/deepcoin-fills/<instId>.json` of one instrument."""
    return os.path.join(folder or os.getcwd(), STORE_FOLDER, f'{inst_id}.json')


def empty_store() -> dict:
    """A store of an instrument nothing was read for yet."""
    return {'fills': [], 'newest_bill': None, 'oldest_bill': None, 'history_end': False, 'updated': 0}


# One lock per instrument: two instruments sync in parallel, one instrument never does in two threads at once.
_LOCKS = {}
_LOCKS_GUARD = threading.Lock()


def store_lock(inst_id: str) -> threading.Lock:
    """The one lock of one instrument (created on first use; the whitelist bounds how many there can be)."""
    with _LOCKS_GUARD:
        return _LOCKS.setdefault(inst_id, threading.Lock())


# instId -> monotonic stamp of the last attempt to reach the venue (a failed one too: a rate-limited venue is not
# hammered). See SYNC_TTL.
_SYNCED = {}


def clear_cache() -> None:
    """Forget the recent-sync marks (tests, and a manual retry that must not wait out the 5 seconds)."""
    _SYNCED.clear()
    _POSITIONS_CACHE['at'] = -POSITIONS_CACHE_TTL
    _POSITIONS_CACHE['data'] = None
    _POSITIONS_CACHE['pos_ids'] = []
    _INSTRUMENTS_CACHE['at'] = -INSTRUMENTS_CACHE_TTL
    _INSTRUMENTS_CACHE['ct_vals'] = {}
    _BALANCE_CACHE['data'] = None


def read_store(inst_id: str, folder: Optional[str] = None) -> dict:
    """The store of one instrument, or an empty one when the file is missing / unreadable / edited into nonsense.

    A broken file is the same answer as no file: the next sync starts over instead of failing the page, and a hand-edited
    row that cannot be drawn is dropped one by one (the rest of the file is still good).
    """
    try:
        with open(store_path(inst_id, folder), encoding='utf-8') as file:
            data = json.load(file)
    except (OSError, ValueError):
        return empty_store()
    if not isinstance(data, dict):
        return empty_store()
    store = empty_store()
    store['fills'] = merge_fills(stored_fills(data.get('fills')))
    store['newest_bill'] = _bill_text(data.get('newest_bill'))
    store['oldest_bill'] = _bill_text(data.get('oldest_bill'))
    store['history_end'] = data.get('history_end') is True
    store['updated'] = data.get('updated') if isinstance(data.get('updated'), int) \
        and not isinstance(data.get('updated'), bool) else 0
    return store


def stored_fills(fills) -> list:
    """The fills of a store file that can still be drawn: a hand-edited row without numbers or a side is dropped."""
    rows = []
    for fill in fills if isinstance(fills, list) else []:
        if not isinstance(fill, dict):
            continue
        time_, price, size = _number(fill.get('time')), _number(fill.get('price')), _number(fill.get('size'))
        side = str(fill.get('side') or '').strip().lower()
        if time_ is None or price is None or size is None:
            continue
        if time_ <= 0 or price <= 0 or size <= 0 or side not in ('buy', 'sell'):
            continue
        rows.append({**fill, 'time': int(time_), 'price': price, 'size': size, 'side': side,
                     'tradeId': str(fill.get('tradeId') or '')})
    return rows


def write_store(inst_id: str, store: dict, folder: Optional[str] = None) -> None:
    """The store as one JSON file: a temp file in the same folder, then `os.replace`, so the file is never half-written."""
    path = store_path(inst_id, folder)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    temp = f'{path}.{os.getpid()}-{threading.get_ident()}.tmp'
    try:
        with open(temp, 'w', encoding='utf-8') as file:
            json.dump(store, file, ensure_ascii=False, sort_keys=True)
        os.replace(temp, path)
    finally:
        # A failed json.dump / replace leaves the temp file behind; the real file is untouched either way.
        if os.path.exists(temp):
            try:
                os.remove(temp)
            except OSError:
                pass


def store_signature(store: dict) -> tuple:
    """What a rewrite of the store has to change to be worth making: the fills (one key each, oldest first) and the
    three markers beside them. `updated` is deliberately left out — a sync that found nothing new may keep the stamp of
    the last real change, which is what the file's mtime then still says."""
    return (tuple(fill_key(fill) for fill in store.get('fills') or []), store.get('newest_bill'),
            store.get('oldest_bill'), store.get('history_end') is True)


def fill_key(fill: dict) -> str:
    """The identity of one fill in the store: its trade id, or the row's own numbers when the venue sent none."""
    trade_id = str(fill.get('tradeId') or '').strip()
    if trade_id:
        return trade_id
    return '|'.join(str(fill.get(name) or '') for name in ('ordId', 'time', 'price', 'size', 'side'))


def merge_fills(*lists) -> list:
    """Every fill once (by `fill_key`), oldest first: the store's own history and whatever a sync just pulled."""
    merged = {}
    for fills in lists:
        for fill in fills if isinstance(fills, list) else []:
            if isinstance(fill, dict):
                merged[fill_key(fill)] = fill
    return sorted(merged.values(),
                  key=lambda fill: (_number(fill.get('time')) or 0, str(fill.get('tradeId') or ''),
                                    _number(fill.get('price')) or 0))


# --- Pulling what the store misses ---------------------------------------------------------------------------------

def pull_newest(inst_type: str, inst_id: str, credentials: dict, newest_bill: Optional[str],
                pages: int = MAX_PAGES) -> dict:
    """Walk from the newest page towards older fills until it meets `newest_bill` (the newest bill the store has).

    `{'rows': [...], 'bills': [...], 'caught_up': bool, 'reached_end': bool}`: `caught_up` says the pulled fills touch
    what the store already had — either the walk met a fill the store knows (a bill id ≤ `newest_bill`), or the venue
    itself ran out (`reached_end`, a page shorter than the page size) — so nothing in between is missing. The first page
    is asked for without a window: the store wants every fill since the last poll, not only the chart's candles.
    """
    rows, bills = [], []
    anchor = _bill_number(newest_bill)
    older_than = None
    caught_up = reached_end = False
    for _ in range(max(1, int(pages))):
        page = fetch_page(credentials, fills_query(inst_type, inst_id, older_than=older_than))
        rows.extend(page)
        bills.extend(page_bills(page))
        oldest = _bill_number(page_oldest_bill(page))
        if len(page) < PAGE_LIMIT:
            # The venue has nothing older to give: the account's fills start here.
            caught_up = reached_end = True
            break
        if anchor is not None and oldest is not None and oldest <= anchor:
            caught_up = True
            break
        oldest_bill = page_oldest_bill(page)
        if not oldest_bill or oldest_bill == older_than:
            # A full page without bill ids (or one that does not move the cursor): asking again repeats it.
            break
        older_than = oldest_bill
    return {'rows': rows, 'bills': bills, 'caught_up': caught_up, 'reached_end': reached_end}


def pull_older(inst_type: str, inst_id: str, credentials: dict, oldest_bill: Optional[str],
               pages: int = BACKFILL_PAGES) -> dict:
    """Walk further into the past from `oldest_bill` (the oldest bill the store has), at most `pages` pages.

    `{'rows', 'bills', 'reached_end'}`: `reached_end` is the venue saying nothing older exists (a short or empty page),
    which is what turns the store's `history_end` on. A slow walk is the point — an old chart is filled in over the next
    few polls instead of in one request that the venue might rate-limit.
    """
    rows, bills = [], []
    cursor = _bill_text(oldest_bill)
    reached_end = False
    for _ in range(max(1, int(pages))):
        if not cursor:
            break
        page = fetch_page(credentials, fills_query(inst_type, inst_id, older_than=cursor))
        rows.extend(page)
        bills.extend(page_bills(page))
        if len(page) < PAGE_LIMIT:
            reached_end = True
            break
        oldest = page_oldest_bill(page)
        if not oldest or oldest == cursor:
            break
        cursor = oldest
    return {'rows': rows, 'bills': bills, 'reached_end': reached_end}


def sync_store(store: dict, request: dict, credentials: dict) -> dict:
    """The store after one sync: what is new since the last poll, then a little of the history the chart asked for.

    Raises DeepcoinError when the venue refuses (a rate limit, a refused key). The caller answers with the store it
    already had, so the markers of earlier reads stay on the chart; nothing is written on a failure.
    """
    inst_type, inst_id = request['instType'], request['instId']
    newest = pull_newest(inst_type, inst_id, credentials, store['newest_bill'])
    pulled = parse_fills(newest['rows'], inst_id)
    if newest['caught_up']:
        store['fills'] = merge_fills(store['fills'], pulled)
        # A walk that ran into the venue's own start means the whole account history is here: nothing left to backfill.
        store['history_end'] = store['history_end'] or newest['reached_end']
    else:
        # The walk did not connect to the store: MAX_PAGES pages of 100 fills and still no fill the store already had
        # (the owner was away longer than one sync can walk), or a full page without bill ids that cannot be paged past.
        # The pulled range then does not touch the stored one, and two disjoint ranges drawn as one continuous block of
        # fills is worse than starting over — so the stored fills are dropped and the store becomes this walk.
        # `history_end` starts False again: only a walk that reaches the venue's own end can turn it on.
        store = empty_store()
        store['fills'] = pulled
    store['newest_bill'] = bill_cursor([store['newest_bill']] + newest['bills'], max)
    store['oldest_bill'] = bill_cursor([store['oldest_bill']] + newest['bills'], min)
    oldest_time = store['fills'][0]['time'] if store['fills'] else None
    if not store['history_end'] and oldest_time is not None and request['begin'] < oldest_time:
        older = pull_older(inst_type, inst_id, credentials, store['oldest_bill'])
        store['fills'] = merge_fills(store['fills'], parse_fills(older['rows'], inst_id))
        store['oldest_bill'] = bill_cursor([store['oldest_bill']] + older['bills'], min)
        store['history_end'] = store['history_end'] or older['reached_end']
    store['updated'] = int(time.time())
    return store


def store_answer(store: dict, request: dict, cached: bool = False, error: Optional[str] = None) -> dict:
    """The answer built from the store: the fills of the requested window, and how much of that window is covered.

    `covered_from` is the oldest fill the store has (seconds) — and None once `history_end` says nothing older exists, so
    the page only shows a 「正在补历史」 line while a region really is still missing. `complete` says the window's own
    `begin` is inside what the store has, or that no older fill exists at all.

    With `have_from` / `have_to` the answer is the increment of a page that already drew that range (T-61): the fills
    newer than `have_to` (with HAVE_OVERLAP of slack) plus the ones older than `have_from` (history the backfill has just
    pulled). Everything still has to be inside `[begin, end]`, so a wider chart window returns the older part too.
    """
    begin, end = request['begin'], request['end']
    fills = [fill for fill in store['fills']
             if fill['time'] >= begin and (end is None or fill['time'] <= end)]
    partial = request.get('have_from') is not None and request.get('have_to') is not None
    if partial:
        newer_than = request['have_to'] - HAVE_OVERLAP
        fills = [fill for fill in fills if fill['time'] > newer_than or fill['time'] < request['have_from']]
    oldest = store['fills'][0]['time'] if store['fills'] else None
    covered_from = None if store['history_end'] or oldest is None else oldest
    complete = bool(store['history_end'] or (covered_from is not None and covered_from <= begin))
    answer = {'configured': True, 'fills': fills, 'market': request['market'], 'symbol': request['symbol'],
              'begin': begin, 'covered_from': covered_from, 'complete': complete, 'partial': partial,
              'history_end': store['history_end'], 'fetched_at': int(time.time()), 'cached': cached}
    if error:
        answer['error'] = error
    return answer


def read_fills(market, symbol, begin, end=None, have_from=None, have_to=None) -> dict:
    """The answer of `POST /review/market/fills`: `{configured, fills, covered_from, complete, partial}` (plus what
    was asked).

    An unconfigured project answers `{configured: False, fills: []}` — nothing to explain to a reader, and nothing to
    request. The credentials are read here (every call), so a filled-in file works on the next poll. A venue that refuses
    the request is not a failed route: the stored fills are still returned, with an `error` saying why.
    """
    request = resolve_request(market, symbol, begin, end, have_from, have_to)
    credentials = read_credentials()
    if credentials is None:
        return {'configured': False, 'fills': []}
    inst_id = request['instId']
    with store_lock(inst_id):
        store = read_store(inst_id)
        cached = time.monotonic() - _SYNCED.get(inst_id, -SYNC_TTL) < SYNC_TTL
        error = None
        if not cached:
            before = store_signature(store)
            try:
                store = sync_store(store, request, credentials)
            except DeepcoinError as failure:
                error = str(failure)
            else:
                # A poll that brought no new fill and no older one (most of the page's 30-second reads) leaves the file
                # alone: rewriting it every time is the slow part of a large store, and nothing in it would change.
                if store_signature(store) != before:
                    try:
                        write_store(inst_id, store)
                    except OSError:
                        # A project folder this process cannot write still draws this answer; the next sync starts from
                        # whatever is on disk (a read-only volume is not a reason to lose the markers already read).
                        pass
            _SYNCED[inst_id] = time.monotonic()
        return store_answer(store, request, cached=cached, error=error)


# --- Swap positions (T-70) ----------------------------------------------------------------------------------------

_POSITIONS_LOCK = threading.Lock()
# `pos_ids` is a side channel, never part of the answer read_positions() returns: it holds the exchange's `posId` of
# every kept row (same order, same length) so the private push can match a Position frame to a snapshot row.
_POSITIONS_CACHE = {'at': -POSITIONS_CACHE_TTL, 'data': None, 'pos_ids': []}
_INSTRUMENTS_LOCK = threading.Lock()
_INSTRUMENTS_CACHE = {'at': -INSTRUMENTS_CACHE_TTL, 'ct_vals': {}}


def inst_id_to_symbol(inst_id: str) -> str:
    """`BTC-USDT-SWAP` / `BTC-USDT` -> `BTCUSDT`."""
    code = str(inst_id or '').strip().upper()
    if code.endswith('-SWAP'):
        code = code[:-len('-SWAP')]
    return code.replace('-', '')


def parse_instruments_ct_val(rows) -> dict:
    """`{instId: ctVal}` from `/deepcoin/market/instruments?instType=SWAP`."""
    ct_vals = {}
    for row in rows if isinstance(rows, list) else []:
        if not isinstance(row, dict):
            continue
        inst_id = str(row.get('instId') or '').strip().upper()
        ct_val = _number(row.get('ctVal'))
        if inst_id and ct_val is not None and ct_val > 0:
            ct_vals[inst_id] = ct_val
    return ct_vals


def _kept_position_row(row) -> bool:
    """Whether a raw positions row survives `parse_positions`: an `instId`, a `long`/`short` side, positive `pos`.

    The one place that filter lives, so `parse_position_ids` lines up with `parse_positions` field for field.
    """
    if not isinstance(row, dict):
        return False
    inst_id = str(row.get('instId') or '').strip().upper()
    side = str(row.get('posSide') or '').strip().lower()
    contracts = _number(row.get('pos'))
    return bool(inst_id) and side in ('long', 'short') and contracts is not None and contracts > 0


def parse_position_ids(rows) -> list:
    """The `posId` of every row `parse_positions` keeps, index for index (a kept row without one gets `''`)."""
    if not isinstance(rows, list):
        return []
    return [str(row.get('posId') or '').strip() for row in rows if _kept_position_row(row)]


def parse_positions(rows, ct_vals: Optional[dict] = None) -> list:
    """Normalize Deepcoin swap position rows to a whitelisted field list.

    Each item: `{inst_id, symbol, side, contracts, qty, avg_px, ct_val, lever, margin, mark_px, avg_px_str, liq_px_str}`.
    The two strings identify one split-position row for 「平指定持仓」: the receiver matches the card on the Deepcoin page
    by side + qty + avg_px (+ liq_px), so the exchange's own decimal strings are passed through untouched. The exchange's
    `posId` stays out of this whitelist on purpose (tests/test_deepcoin_positions.py pins that).
    Rows without a valid `instId`, positive `pos` contracts, or `posSide` in `('long', 'short')` are dropped.
    """
    ct_map = ct_vals if isinstance(ct_vals, dict) else {}
    positions = []
    for row in rows if isinstance(rows, list) else []:
        if not _kept_position_row(row):
            continue
        inst_id = str(row.get('instId') or '').strip().upper()
        side = str(row.get('posSide') or '').strip().lower()
        contracts = _number(row.get('pos'))
        ct_val = _number(ct_map.get(inst_id))
        if ct_val is not None and ct_val <= 0:
            ct_val = None
        qty = round(contracts * ct_val, 12) if ct_val is not None else None
        avg_px = _number(row.get('avgPx'))
        lever = _number(row.get('lever'))
        margin_raw = row.get('margin') if row.get('margin') is not None else row.get('useMargin')
        margin = _number(margin_raw)
        mark_raw = row.get('markPx') if row.get('markPx') is not None else row.get('lastPx')
        mark_px = _number(mark_raw)
        positions.append({
            'inst_id': inst_id,
            'symbol': inst_id_to_symbol(inst_id),
            'side': side,
            'contracts': contracts,
            'qty': qty,
            'avg_px': avg_px,
            'ct_val': ct_val,
            'lever': lever,
            'margin': margin,
            'mark_px': mark_px,
            'avg_px_str': str(row.get('avgPx') or ''),
            'liq_px_str': str(row.get('liqPx') or ''),
        })
        # Optional: the exchange's own open time when the row carries one (not confirmed for every account);
        # read_positions fills the rest from first-seen times.
        opened_ms = _opened_ms(row)
        if opened_ms is not None:
            positions[-1]['opened_ms'] = opened_ms
    return positions


def _opened_ms(row: dict) -> Optional[int]:
    """Open time in ms from a raw row's `cTime` / `createTime`, or None. Seconds (< 1e11) are converted to ms."""
    for key in ('cTime', 'createTime'):
        value = _number(row.get(key))
        if value is not None and value > 0:
            return int(value * 1000) if value < 1e11 else int(value)
    return None


SEEN_FILE = os.path.join('storage', 'deepcoin-positions-seen.json')
_SEEN_LOCK = threading.Lock()


def stamp_opened_ms(positions: list, folder: Optional[str] = None, now_ms: Optional[int] = None) -> list:
    """Give every position without an exchange open time its first-seen time (`opened_ms`).

    Key is side|contracts|avg_px_str (the identity 「平指定持仓」 uses). Keys no longer open are dropped; a position
    already open at the first start gets the time it was first seen. The file is written through a temp file +
    os.replace and a missing / corrupt file reads as empty, so this never breaks the positions read.
    """
    path = os.path.join(folder or os.getcwd(), SEEN_FILE)
    now_ms = int(time.time() * 1000) if now_ms is None else now_ms
    with _SEEN_LOCK:
        try:
            with open(path, encoding='utf-8') as handle:
                seen = json.load(handle)
            if not isinstance(seen, dict):
                seen = {}
        except (OSError, ValueError):
            seen = {}
        kept = {}
        for item in positions:
            key = f"{item['side']}|{item['contracts']}|{item['avg_px_str']}"
            first = seen.get(key)
            kept[key] = first if isinstance(first, (int, float)) and first > 0 else now_ms
            if 'opened_ms' not in item:
                item['opened_ms'] = int(kept[key])
        if kept != seen:
            try:
                os.makedirs(os.path.dirname(path), exist_ok=True)
                tmp = f'{path}.tmp'
                with open(tmp, 'w', encoding='utf-8') as handle:
                    json.dump(kept, handle)
                os.replace(tmp, path)
            except OSError:
                pass  # read-only volume: this read's times are still right, only the memory across restarts is lost
    return positions


def cached_ct_vals() -> dict:
    """The `{instId: ctVal}` map already in memory, or `{}` when none was fetched yet.

    The private push's hot path uses this instead of `fetch_swap_ct_vals`: applying a pushed frame must never wait on an
    HTTP request, so it settles for the map the last REST read left behind (and only when it has one).
    """
    with _INSTRUMENTS_LOCK:
        return dict(_INSTRUMENTS_CACHE['ct_vals'])


def cached_position_ids(answer=None) -> list:
    """A copy of the `posId` list aligned with the cached `read_positions()` rows (never part of its answer).

    `answer` is the answer those rows came from: the list is handed back only while that answer is still the cached
    one, so a read that replaced the cache in between can never return ids that belong to different rows (the caller
    then falls back to the instrument + side + price match instead of touching the wrong row).
    """
    with _POSITIONS_LOCK:
        if answer is not None and _POSITIONS_CACHE['data'] is not answer:
            return []
        return list(_POSITIONS_CACHE['pos_ids'])


def fetch_swap_ct_vals() -> dict:
    """Cached `{instId: ctVal}` map for Deepcoin SWAP contracts (refreshed hourly)."""
    now = time.monotonic()
    with _INSTRUMENTS_LOCK:
        if _INSTRUMENTS_CACHE['ct_vals'] and now - _INSTRUMENTS_CACHE['at'] < INSTRUMENTS_CACHE_TTL:
            return dict(_INSTRUMENTS_CACHE['ct_vals'])
        try:
            rows = _get_json(INSTRUMENTS_PATH, 'instType=SWAP')
        except DeepcoinError:
            # Keep stale map on transient public-endpoint errors so positions can still be shown.
            return dict(_INSTRUMENTS_CACHE['ct_vals'])
        parsed = parse_instruments_ct_val(rows)
        if parsed:
            _INSTRUMENTS_CACHE['ct_vals'] = parsed
            _INSTRUMENTS_CACHE['at'] = time.monotonic()
        return dict(_INSTRUMENTS_CACHE['ct_vals'])


def fetch_positions(credentials: dict) -> list:
    """One signed `GET /deepcoin/account/positions?instType=SWAP`, returning raw `data` rows."""
    return _get_json(POSITIONS_PATH, 'instType=SWAP', credentials=credentials)


def positions_age() -> Optional[float]:
    """Seconds since the last REST positions read (monotonic), or None when nothing was read yet.

    The private push (deepcoin_stream) uses it to keep its own forced reads at least POSITIONS_FRESH_MIN_INTERVAL
    after any other read, the page's included, so push + page together never read faster than once a second.
    """
    with _POSITIONS_LOCK:
        if _POSITIONS_CACHE['data'] is None:
            return None
        return time.monotonic() - _POSITIONS_CACHE['at']


def read_positions(fresh: bool = False, force: bool = False) -> dict:
    """Normalized Deepcoin swap positions for `POST /review/market/positions`, cached for 3s (1s min interval on fresh).

    `force` skips the cache entirely (the push's trigger: a Position / Trade frame said the set changed). The caller owns
    the 1-second minimum interval then (see `positions_age`); the result replaces the cache, so the page's own reads
    answer with it too.
    """
    credentials = read_credentials()
    if credentials is None:
        return {'configured': False}
    with _POSITIONS_LOCK:
        now = time.monotonic()
        if _POSITIONS_CACHE['data'] is not None and not force:
            age = now - _POSITIONS_CACHE['at']
            ttl = POSITIONS_FRESH_MIN_INTERVAL if fresh else POSITIONS_CACHE_TTL
            if age < ttl:
                return {**_POSITIONS_CACHE['data'], 'cached': True}
        rows = fetch_positions(credentials)
        ct_vals = fetch_swap_ct_vals()
        positions = stamp_opened_ms(parse_positions(rows, ct_vals))
        answer = {'configured': True, 'positions': positions, 'fetched_at': int(time.time()), 'cached': False}
        _POSITIONS_CACHE['data'] = answer
        _POSITIONS_CACHE['pos_ids'] = parse_position_ids(rows)
        _POSITIONS_CACHE['at'] = time.monotonic()
        return answer


_BALANCE_LOCK = threading.Lock()
_BALANCE_CACHE = {'data': None, 'at': 0.0}


def parse_balance(rows) -> Optional[dict]:
    """The USDT row of `GET /deepcoin/account/balances?instType=SWAP`, numbers kept as the exchange's exact strings.

    Measured 2026-11-20 on the owner's account: `bal` is the wallet balance WITHOUT floating profit (it does not move
    when a position is opened or marked to market; only fees, realized P&L and deposits change it), while
    `equity = bal + unrealizedProfit`. The ratio-quantity panel sizes orders from `bal`, so a floating loss does not
    shrink the next order."""
    for row in rows or []:
        if isinstance(row, dict) and str(row.get('ccy') or '').upper() == 'USDT':
            def text(key):
                value = row.get(key)
                return None if value in (None, '') else str(value)
            return {'ccy': 'USDT', 'bal': text('bal'), 'avail': text('availBal'), 'unrealized': text('unrealizedProfit'),
                    'equity': text('equity')}
    return None


def read_balance() -> dict:
    """Account balance for `POST /review/market/balance`, cached 5s (it only changes on fees / realized P&L / transfers)."""
    credentials = read_credentials()
    if credentials is None:
        return {'configured': False}
    with _BALANCE_LOCK:
        now = time.monotonic()
        if _BALANCE_CACHE['data'] is not None and now - _BALANCE_CACHE['at'] < BALANCE_CACHE_TTL:
            return {**_BALANCE_CACHE['data'], 'cached': True}
        balance = parse_balance(_get_json(BALANCES_PATH, 'instType=SWAP', credentials=credentials))
        answer = {'configured': True, 'balance': balance, 'fetched_at': int(time.time()), 'cached': False}
        _BALANCE_CACHE['data'] = answer
        _BALANCE_CACHE['at'] = time.monotonic()
        return answer
