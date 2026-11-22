"""
Trade signal relay between the 看行情 page and the local `deepcoin-trade-tui` receiver (T-73).

The browser never talks to the receiver directly and never sees `TUI_SIGNAL_SECRET`. It posts intents, health checks,
status queries, and event long-polls to Jesse's authenticated `/review/market/trade/*` endpoints, and this module
validates inputs, applies Contract §2 HMAC-SHA256 signing, enforces Contract §5b clock/TTL rules, and forwards over
loopback HTTP.

Credentials live in `<cwd>/.env.tui-signal` (`TUI_SIGNAL_SECRET`, optional `TUI_SIGNAL_URL` defaulting to
`http://127.0.0.1:8768`), read per request just like `.env.deepcoin` in `deepcoin_private.py`. Nothing is ever written
to `os.environ`, logged, or included in exceptions or responses (`_scrub` is the last line of defence).
"""
from decimal import Decimal, InvalidOperation
import hashlib
import hmac
import json
import os
import re
import threading
import time
from typing import Optional
from urllib.parse import quote

import requests

from jesse.services import deepcoin_private

ENV_FILE = '.env.tui-signal'
DEFAULT_SIGNAL_URL = 'http://127.0.0.1:8768'

ALLOWED_SYMBOLS = frozenset({'BTCUSDT'})
SIGNAL_TYPES = frozenset({'set_qty', 'open', 'close_all', 'close_position', 'set_limit'})
OPEN_SIDES = frozenset({'long', 'short'})

TTL_BY_TYPE = {
    'open': 3000,
    'set_qty': 10000,
    'close_all': 5000,
    'close_position': 5000,
    'set_limit': 10000,
}

SIGNAL_TIMEOUT = 1.5
HEALTH_TIMEOUT = 1.0
STATUS_TIMEOUT = 1.5
EVENTS_TIMEOUT = 25.0
MAX_EVENTS_WAIT = 20
HEALTH_CACHE_TTL = 0.5
MAX_FUTURE_SKEW_MS = 1000

_HEALTH_LOCK = threading.Lock()
_HEALTH_CACHE: Optional[dict] = None


def parse_env(text) -> dict:
    """Parse `KEY=VALUE` lines of `.env.tui-signal`, matching `deepcoin_private.parse_env`."""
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
        if len(value) >= 2 and value[0] == value[-1] and value[0] in ('"', "'"):
            value = value[1:-1]
        values[key] = value
    return values


def read_config(folder: Optional[str] = None) -> Optional[dict]:
    """Read `{secret, url}` from `<cwd>/.env.tui-signal`, or None when missing/unconfigured."""
    path = os.path.join(folder or os.getcwd(), ENV_FILE)
    try:
        with open(path, encoding='utf-8') as file:
            values = parse_env(file.read())
    except OSError:
        return None
    secret = str(values.get('TUI_SIGNAL_SECRET') or '').strip()
    if not secret:
        return None
    url = str(values.get('TUI_SIGNAL_URL') or DEFAULT_SIGNAL_URL).strip().rstrip('/')
    if not url:
        url = DEFAULT_SIGNAL_URL
    return {'secret': secret, 'url': url}


def _scrub(text, config: Optional[dict]) -> str:
    """Replace any secret occurrence in `text` with `***`."""
    result = str(text)
    secret = (config or {}).get('secret')
    if secret:
        result = result.replace(str(secret), '***')
    return result


def _scrub_obj(obj, config: Optional[dict]):
    """Recursively scrub strings inside dicts/lists."""
    if isinstance(obj, str):
        return _scrub(obj, config)
    if isinstance(obj, list):
        return [_scrub_obj(item, config) for item in obj]
    if isinstance(obj, dict):
        return {k: _scrub_obj(v, config) for k, v in obj.items()}
    return obj


def clear_cache() -> None:
    """Clear the 1-second health cache (used by tests)."""
    global _HEALTH_CACHE
    with _HEALTH_LOCK:
        _HEALTH_CACHE = None


def sign(secret: str, ts: int, method: str, path: str, body: str = '') -> str:
    """Contract §2 HMAC-SHA256 signature: `hex(HMAC_SHA256(secret, f"{ts}.{METHOD}.{path}.{sha256_hex(body)}"))`."""
    body_hash = hashlib.sha256(body.encode('utf-8')).hexdigest()
    payload = f'{int(ts)}.{method.upper()}.{path}.{body_hash}'
    return hmac.new(secret.encode('utf-8'), payload.encode('utf-8'), hashlib.sha256).hexdigest()


def signed_headers(secret: str, method: str, path: str, body: str = '', now_ms: Optional[int] = None) -> dict:
    """Build `X-Signal-Ts` and `X-Signal-Sig` headers."""
    ts = int(time.time() * 1000) if now_ms is None else int(now_ms)
    return {
        'X-Signal-Ts': str(ts),
        'X-Signal-Sig': sign(secret, ts, method, path, body),
    }


def parse_decimal_str(value) -> Optional[str]:
    """Parse a positive finite decimal into a normalized plain string (never scientific notation), or None."""
    if value is None or isinstance(value, bool):
        return None
    raw = str(value).strip()
    if not raw:
        return None
    try:
        dec = Decimal(raw)
    except (InvalidOperation, ValueError):
        return None
    if not dec.is_finite() or dec <= 0:
        return None
    text = format(dec, 'f')
    if '.' in text:
        text = text.rstrip('0').rstrip('.')
    return text or None


def _reject(req_id: str, reason: str, status: str = 'rejected') -> dict:
    return {'configured': True, 'ok': False, 'id': req_id, 'status': status, 'reason': reason}


def build_signal_payload(intent: dict, now_ms: Optional[int] = None) -> tuple[Optional[dict], Optional[dict]]:
    """Validate an incoming intent and build the receiver `/signal` payload per Contract §3 & §5b.

    Returns `(payload, None)` on success or `(None, rejection_response)` on validation/timing failure.
    """
    req_id = str(intent.get('id') or '').strip()
    sig_type = str(intent.get('type') or '').strip()
    if sig_type not in SIGNAL_TYPES:
        return None, _reject(req_id, 'invalid_type')
    if not req_id:
        return None, _reject(req_id, 'invalid_id')

    symbol = str(intent.get('symbol') or '').strip().upper()
    if symbol not in ALLOWED_SYMBOLS:
        return None, _reject(req_id, 'symbol_not_allowed')

    now = int(time.time() * 1000) if now_ms is None else int(now_ms)
    raw_clicked = intent.get('clicked_ms')
    if raw_clicked is None or isinstance(raw_clicked, bool):
        return None, _reject(req_id, 'too_slow')
    try:
        clicked_ms = int(float(raw_clicked))
    except (TypeError, ValueError, OverflowError):
        return None, _reject(req_id, 'too_slow')

    if clicked_ms - now > MAX_FUTURE_SKEW_MS:
        return None, _reject(req_id, 'too_slow')

    ts = min(now, clicked_ms)
    ttl_ms = TTL_BY_TYPE[sig_type]
    if now - ts > ttl_ms:
        return None, _reject(req_id, 'too_slow')

    try:
        seq = int(intent.get('seq') or 0)
    except (TypeError, ValueError):
        seq = 0

    payload = {
        'type': sig_type,
        'id': req_id,
        'seq': seq,
        'ts': ts,
        'ttl_ms': ttl_ms,
        'symbol': symbol,
        'dry_run': bool(intent.get('dry_run', True)),
    }

    if sig_type in ('set_qty', 'open'):
        qty_str = parse_decimal_str(intent.get('qty'))
        if qty_str is None:
            return None, _reject(req_id, 'qty_invalid')
        payload['qty'] = qty_str
        payload['unit'] = 'coin'

    if sig_type == 'open':
        side = str(intent.get('side') or '').strip().lower()
        if side not in OPEN_SIDES:
            return None, _reject(req_id, 'invalid_side')
        payload['side'] = side
        ref_price = intent.get('ref_price')
        if ref_price is not None and not isinstance(ref_price, bool):
            try:
                num = float(ref_price)
                if num > 0:
                    payload['ref_price'] = num
            except (TypeError, ValueError):
                pass

    if sig_type == 'close_position':
        # Contract v1.3: close ONE split-position row. The receiver finds its card on the Deepcoin page by
        # symbol + side + qty + avg_px (+ liq_px) and clicks only that card's 市价全平; pos_id is for logs only.
        side = str(intent.get('side') or '').strip().lower()
        if side not in OPEN_SIDES:
            return None, _reject(req_id, 'invalid_side')
        qty_str = parse_decimal_str(intent.get('qty'))
        if qty_str is None:
            return None, _reject(req_id, 'qty_invalid')
        avg_px_str = parse_decimal_str(intent.get('avg_px'))
        if avg_px_str is None:
            return None, _reject(req_id, 'avg_px_invalid')
        payload.update({'side': side, 'qty': qty_str, 'unit': 'coin', 'avg_px': avg_px_str})
        if intent.get('liq_px') not in (None, ''):
            liq_px_str = parse_decimal_str(intent.get('liq_px'))
            if liq_px_str is None:
                return None, _reject(req_id, 'liq_px_invalid')
            payload['liq_px'] = liq_px_str
        pos_id = str(intent.get('pos_id') or '').strip()
        if pos_id and re.fullmatch(r'[A-Za-z0-9_-]{1,64}', pos_id):
            payload['pos_id'] = pos_id

    if sig_type == 'set_limit':
        max_qty_str = parse_decimal_str(intent.get('max_qty'))
        if max_qty_str is None:
            return None, _reject(req_id, 'qty_invalid')
        payload['max_qty'] = max_qty_str

    return payload, None


def get_health(folder: Optional[str] = None) -> dict:
    """Query receiver `GET /health` with 1s backend cache. Never raises 500 on offline."""
    global _HEALTH_CACHE
    config = read_config(folder)
    if config is None:
        return {'configured': False}

    now_mono = time.monotonic()
    with _HEALTH_LOCK:
        if _HEALTH_CACHE is not None and now_mono - _HEALTH_CACHE['at'] < HEALTH_CACHE_TTL:
            cached = dict(_HEALTH_CACHE['data'])
            cached['server_ms'] = int(time.time() * 1000)
            cached['cached'] = True
            return cached

    path = '/health'
    headers = signed_headers(config['secret'], 'GET', path, '')
    t0 = time.monotonic()
    try:
        resp = requests.get(f"{config['url']}{path}", headers=headers, timeout=HEALTH_TIMEOUT)
        rtt = int(round((time.monotonic() - t0) * 1000))
        if resp.status_code != 200:
            result = {
                'configured': True,
                'ok': False,
                'reason': 'offline',
                'server_ms': int(time.time() * 1000),
                'rtt': rtt,
            }
        else:
            data = resp.json()
            if not isinstance(data, dict):
                data = {}
            result = {
                **_scrub_obj(data, config),
                'configured': True,
                'server_ms': int(time.time() * 1000),
                'rtt': rtt,
                'cached': False,
            }
    except (requests.RequestException, ValueError):
        result = {
            'configured': True,
            'ok': False,
            'reason': 'offline',
            'server_ms': int(time.time() * 1000),
        }

    with _HEALTH_LOCK:
        _HEALTH_CACHE = {'at': time.monotonic(), 'data': dict(result)}
    return result


def max_positions_rejection(intent: dict, payload: dict) -> Optional[dict]:
    """Owner's 「同币种最多持仓数」, enforced here as well as on the page (the page's position list can be a few seconds old).

    Applies only to a LIVE `open` that carries `max_positions` > 0. Counts the Deepcoin position rows of the same symbol
    (split-position mode: every open is its own row, long and short alike) from a fresh read. If the positions cannot be
    read the open is refused: an unverifiable limit is treated as reached. Dry runs, closes and set_* are never blocked.
    """
    if payload['type'] != 'open' or payload['dry_run']:
        return None
    try:
        limit = int(intent.get('max_positions') or 0)
    except (TypeError, ValueError):
        return None
    if limit <= 0:
        return None
    try:
        answer = deepcoin_private.read_positions(fresh=True)
    except Exception:  # any failure to read means the limit cannot be checked
        answer = None
    if not isinstance(answer, dict) or not answer.get('configured'):
        return _reject(payload['id'], 'positions_unreadable')
    count = sum(1 for row in answer.get('positions') or [] if row.get('symbol') == payload['symbol'])
    if count >= limit:
        return {**_reject(payload['id'], 'max_positions'), 'count': count, 'limit': limit}
    return None


def send_intent(intent: dict, folder: Optional[str] = None, now_ms: Optional[int] = None) -> dict:
    """Validate and forward an intent to receiver `POST /signal`.

    `open` never auto-retries on timeout (returns `status: 'unknown'`); `set_qty` and `set_limit` retry once.
    """
    config = read_config(folder)
    if config is None:
        return {'configured': False}

    payload, rejection = build_signal_payload(intent, now_ms=now_ms)
    if rejection is not None:
        return rejection
    rejection = max_positions_rejection(intent, payload)
    if rejection is not None:
        return rejection

    path = '/signal'
    body = json.dumps(payload, separators=(',', ':'), ensure_ascii=False)
    sig_type = payload['type']
    max_attempts = 2 if sig_type in ('set_qty', 'set_limit') else 1

    last_timeout = False
    for attempt in range(max_attempts):
        headers = {
            'Content-Type': 'application/json',
            **signed_headers(config['secret'], 'POST', path, body),
        }
        try:
            resp = requests.post(
                f"{config['url']}{path}",
                data=body.encode('utf-8'),
                headers=headers,
                timeout=SIGNAL_TIMEOUT,
            )
            data = resp.json()
            if isinstance(data, dict):
                return {**_scrub_obj(data, config), 'configured': True}
            return _reject(payload['id'], 'offline')
        except requests.Timeout:
            last_timeout = True
            if attempt + 1 < max_attempts:
                continue
        except (requests.RequestException, ValueError):
            last_timeout = False
            if attempt + 1 < max_attempts:
                continue

    if last_timeout:
        return {'configured': True, 'ok': False, 'id': payload['id'], 'status': 'unknown', 'reason': 'timeout'}
    if sig_type in ('open', 'close_all', 'close_position'):
        # A connection that dropped or an unreadable answer after the request left is ambiguous: the receiver may well
        # have queued the order. Never tell the owner "not placed"; the page polls /signal/status by id instead.
        return {'configured': True, 'ok': False, 'id': payload['id'], 'status': 'unknown', 'reason': 'no_reply'}
    return {'configured': True, 'ok': False, 'id': payload['id'], 'status': 'rejected', 'reason': 'offline'}


def get_status(signal_id: str, folder: Optional[str] = None) -> dict:
    """Query receiver `GET /signal/status?id=...`."""
    config = read_config(folder)
    if config is None:
        return {'configured': False}

    req_id = str(signal_id or '').strip()
    if not req_id:
        return {'configured': True, 'id': '', 'status': 'unknown', 'reason': 'invalid_id'}

    path = f'/signal/status?id={quote(req_id, safe="")}'
    headers = signed_headers(config['secret'], 'GET', path, '')
    try:
        resp = requests.get(f"{config['url']}{path}", headers=headers, timeout=STATUS_TIMEOUT)
        if resp.status_code == 200:
            data = resp.json()
            if isinstance(data, dict):
                return {**_scrub_obj(data, config), 'configured': True}
    except (requests.RequestException, ValueError):
        pass
    return {'configured': True, 'id': req_id, 'status': 'unknown', 'reason': 'offline'}


def get_events(since: int = 0, wait: int = 20, folder: Optional[str] = None) -> dict:
    """Long-poll receiver `GET /signal/events?since=<eid>&wait=<sec>` (wait <= 20)."""
    config = read_config(folder)
    if config is None:
        return {'configured': False}

    try:
        since_val = max(0, int(since))
    except (TypeError, ValueError):
        since_val = 0
    try:
        wait_val = max(0, min(MAX_EVENTS_WAIT, int(wait)))
    except (TypeError, ValueError):
        wait_val = MAX_EVENTS_WAIT

    path = f'/signal/events?since={since_val}&wait={wait_val}'
    headers = signed_headers(config['secret'], 'GET', path, '')
    try:
        resp = requests.get(f"{config['url']}{path}", headers=headers, timeout=EVENTS_TIMEOUT)
        if resp.status_code == 200:
            data = resp.json()
            if isinstance(data, dict):
                return {**_scrub_obj(data, config), 'configured': True}
    except (requests.RequestException, ValueError):
        pass
    return {'configured': True, 'events': [], 'last_eid': since_val, 'offline': True}
