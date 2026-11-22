"""
Conditional order ("条件单") data model: field validation, state machine, quantity formulas (C2).

Pure functions only (no I/O, no clock reads that tests cannot inject). The design lives in
`jesse-project/docs/DESIGN-conditional-orders.md` (§3 data model and state machine, §7 validation rules).

Phase 1 accepts `kind == "price"` only. The order dict already has the slots the indicator phase needs
(`condition.timeframe / indicator / tail_bars / offset / label`), so adding `kind == "indicator"` later does not change
the stored shape or the file version.
"""
from decimal import Decimal, InvalidOperation
import re
import secrets
import string
from typing import Optional

ORDER_VERSION = 1

# --- limits (design §3.2, §3.3, §7) -------------------------------------------------------------------------------
DEFAULT_EXPIRES_HOURS = 24
MIN_EXPIRES_HOURS = 1
MAX_EXPIRES_HOURS = 72
MAX_ACTIVE_ORDERS = 20
MAX_NOTE_CHARS = 60
MAX_CLIENT_ID_CHARS = 64
# Price: at most 10 integer digits and 2 decimals (Deepcoin BTC tick is 0.1; 2 leaves room for other tick sizes).
MAX_PRICE_INT_DIGITS = 10
MAX_PRICE_DECIMALS = 2
# Quantity: Deepcoin BTC-USDT-SWAP trades in 0.001 BTC steps with 0.001 as the minimum (same as `TRADE_QTY_STEP/MIN` in
# the page's market-trade.mjs).
QTY_STEP = Decimal('0.001')
QTY_MIN = Decimal('0.001')

SYMBOL = 'BTCUSDT'
INST_ID = 'BTC-USDT-SWAP'

KINDS = ('price', 'indicator')
SUPPORTED_KINDS = frozenset({'price'})  # phase 1
DIRECTIONS = ('up', 'down')
ACTION_TYPES = ('open', 'close_all', 'close_position')
SIDES = ('long', 'short')
QTY_MODES = ('fixed', 'half', 'full')

# --- state machine (design §3.3) ----------------------------------------------------------------------------------
ACTIVE = 'active'
TRIGGERING = 'triggering'
SENT = 'sent'
DONE = 'done'
FAILED = 'failed'
UNKNOWN = 'unknown'
CANCELLED = 'cancelled'
EXPIRED = 'expired'
MISSED = 'missed'

TERMINAL_STATUSES = frozenset({DONE, FAILED, UNKNOWN, CANCELLED, EXPIRED, MISSED})
# `triggering` may jump straight to done/unknown: after a crash the restart only queries `/signal/status` and records
# whatever it finds, it never passes through `sent`. Terminal states have no outgoing edge, so there is no "re-enable".
TRANSITIONS = {
    ACTIVE: frozenset({TRIGGERING, CANCELLED, EXPIRED, MISSED}),
    TRIGGERING: frozenset({SENT, DONE, FAILED, UNKNOWN}),
    SENT: frozenset({DONE, FAILED, UNKNOWN}),
}

STATUS_LABELS = {
    ACTIVE: '等待触发',
    TRIGGERING: '触发中',
    SENT: '已发出',
    DONE: '已完成',
    FAILED: '失败',
    UNKNOWN: '状态未知',
    CANCELLED: '已撤销',
    EXPIRED: '已过期',
    MISSED: '已错过',
}

# Signal ids must satisfy the receiver contract `^[A-Za-z0-9_-]{8,64}$`; `co-` + 12 chars is 15.
SIGNAL_ID_PREFIX = 'co-'
SIGNAL_ID_PATTERN = re.compile(r'^[A-Za-z0-9_-]{8,64}$')
ORDER_ID_PATTERN = re.compile(r'^[a-z0-9]{12}$')
_ID_ALPHABET = string.ascii_lowercase + string.digits
_CLIENT_ID_PATTERN = re.compile(r'^[A-Za-z0-9_-]{1,%d}$' % MAX_CLIENT_ID_CHARS)
_DECIMAL_PATTERN = re.compile(r'^\d+(?:\.\d+)?$')


class CondValidationError(Exception):
    """A create request that cannot become an order; `reason` is the API reason code, `message` is Chinese."""

    def __init__(self, reason: str, message: str):
        super().__init__(message)
        self.reason = reason
        self.message = message


def new_order_id() -> str:
    """12 random chars of [a-z0-9] (36^12 ≈ 4.7e18, collisions are not a practical concern; the store re-checks)."""
    return ''.join(secrets.choice(_ID_ALPHABET) for _ in range(12))


def signal_id(order_id: str) -> str:
    """The fixed signal id of an order. The same order always maps to the same id, so a crash-restart can only ever
    *query* that id at the receiver and never produce a second signal for the order."""
    sid = f'{SIGNAL_ID_PREFIX}{order_id}'
    if not SIGNAL_ID_PATTERN.fullmatch(sid):
        raise ValueError(f'invalid order id for a signal: {order_id!r}')
    return sid


# --- decimal helpers ----------------------------------------------------------------------------------------------
def _decimal(value) -> Optional[Decimal]:
    """A plain non-negative decimal from a string/int/float, or None. Rejects bool, exponent notation, signs, NaN."""
    if value is None or isinstance(value, bool):
        return None
    raw = str(value).strip()
    if not _DECIMAL_PATTERN.fullmatch(raw):
        return None
    try:
        return Decimal(raw)
    except InvalidOperation:
        return None


def _plain(dec: Decimal) -> str:
    """Decimal as a plain string without trailing zeros (`93500.50` -> `93500.5`, `3.0` -> `3`)."""
    text = format(dec, 'f')
    if '.' in text:
        text = text.rstrip('0').rstrip('.')
    return text or '0'


def normalize_price(value) -> Optional[str]:
    """A valid trigger price as a normalized string, or None (not positive / too many digits / too many decimals)."""
    dec = _decimal(value)
    if dec is None or dec <= 0:
        return None
    normalized = dec.normalize()
    if -normalized.as_tuple().exponent > MAX_PRICE_DECIMALS:
        return None
    if len(format(normalized, 'f').split('.')[0]) > MAX_PRICE_INT_DIGITS:
        return None
    return _plain(dec)


def normalize_qty(value) -> Optional[str]:
    """A valid coin quantity (positive multiple of 0.001, at least 0.001) as a normalized string, or None."""
    dec = _decimal(value)
    if dec is None or dec < QTY_MIN or dec % QTY_STEP != 0:
        return None
    return _plain(dec)


def _positive_decimal_text(value) -> Optional[str]:
    """Exchange-original text of a positive decimal (kept verbatim, only stripped): `avg_px_str` must match the card
    on the Deepcoin page character for character, so it is validated but not normalized."""
    dec = _decimal(value)
    if dec is None or dec <= 0:
        return None
    return str(value).strip()


# --- ratio quantity (must equal market-trade.mjs `ratioQty`) -----------------------------------------------------
# JS works on balance scaled by 1e6 and demands a safe integer; the same ceilings are kept so both languages return ''
# for exactly the same inputs.
_RATIO_SCALE = 6
_JS_MAX_SAFE_INTEGER = 2 ** 53 - 1


def ratio_qty(balance, mode: str) -> str:
    """Quantity for 半量/全量 from the wallet balance (floating P&L excluded by the caller).

    full = floor(bal / 100) * 0.01; half = floor(bal / 200) * 0.01, e.g. 3080 -> 0.3 / 0.15, 3735.93 -> 0.37 / 0.18.
    Returns '' for an unusable balance or a result below 0.001 (the page shows an empty box in that case).
    """
    dec = _decimal(balance)
    if dec is None:
        return ''
    if -dec.normalize().as_tuple().exponent > _RATIO_SCALE:
        return ''
    if int(dec.scaleb(_RATIO_SCALE)) > _JS_MAX_SAFE_INTEGER:
        return ''
    unit = Decimal(200) if mode == 'half' else Decimal(100)
    hundredths = int(dec // unit)  # floor, never rounds up
    if hundredths < 1:
        return ''
    return _plain(Decimal(hundredths) / Decimal(100))


# --- create validation --------------------------------------------------------------------------------------------
def _fail(reason: str, message: str):
    raise CondValidationError(reason, message)


def _validate_condition(raw) -> dict:
    if not isinstance(raw, dict):
        _fail('invalid_condition', '条件格式不对')
    kind = raw.get('kind', 'price')
    if kind not in KINDS:
        _fail('invalid_condition', '条件类型不对')
    if kind not in SUPPORTED_KINDS:
        _fail('indicator_unsupported', '指标线条件单暂未开放，请先用固定价格')
    direction = raw.get('direction')
    if direction not in DIRECTIONS:
        _fail('invalid_direction', '方向要选上穿或下穿')
    price = normalize_price(raw.get('price'))
    if price is None:
        _fail('invalid_price', f'触发价必须是正数，整数部分最多 {MAX_PRICE_INT_DIGITS} 位、小数最多 {MAX_PRICE_DECIMALS} 位')
    return {'kind': 'price', 'direction': direction, 'price': price}


def _validate_action(raw) -> dict:
    if not isinstance(raw, dict):
        _fail('invalid_action', '动作格式不对')
    action_type = raw.get('type')
    if action_type not in ACTION_TYPES:
        _fail('invalid_action', '动作要选开仓、全平或平指定持仓')

    if action_type == 'close_all':
        return {'type': 'close_all'}

    side = raw.get('side')
    if side not in SIDES:
        _fail('invalid_side', '方向要选做多或做空')

    if action_type == 'close_position':
        qty = normalize_qty(raw.get('qty'))
        if qty is None:
            _fail('invalid_qty', '持仓数量必须是 0.001 的整数倍，且不小于 0.001')
        avg_px = _positive_decimal_text(raw.get('avg_px'))
        if avg_px is None:
            _fail('invalid_avg_px', '要平的持仓缺少开仓均价')
        return {'type': 'close_position', 'side': side, 'qty': qty, 'avg_px': avg_px}

    qty_mode = raw.get('qty_mode', 'fixed')
    if qty_mode not in QTY_MODES:
        _fail('invalid_qty_mode', '数量方式要选固定、半量或全量')
    qty = None
    if qty_mode == 'fixed':
        qty = normalize_qty(raw.get('qty'))
        if qty is None:
            _fail('invalid_qty', '数量必须是 0.001 的整数倍，且不小于 0.001')
    max_positions = raw.get('max_positions')
    if max_positions is not None:
        if isinstance(max_positions, bool) or not isinstance(max_positions, int) or max_positions < 1:
            _fail('invalid_max_positions', '同币种最多持仓数必须是正整数，或不限')
    return {'type': 'open', 'side': side, 'qty_mode': qty_mode, 'qty': qty, 'max_positions': max_positions}


def validate_create(request, now_ms: int, order_id: Optional[str] = None) -> dict:
    """Turn a create request into a stored order dict (status `active`, armed). Raises `CondValidationError`.

    Request shape: `{client_id, condition, action, expires_hours?, dry_run?, note?}`. Checks that need the market
    price (`already_crossed`, `feed_down`) or the store (`too_many`) belong to the caller; the order returned here is
    armed on the assumption that the caller has verified the price is still on the "before crossing" side.

    `dry_run` is kept as the page sent it (default True); forcing it on while live trading is not allowed is the
    engine's job, not this model's.
    """
    if not isinstance(request, dict):
        _fail('invalid_request', '请求格式不对')

    client_id = request.get('client_id')
    if not isinstance(client_id, str) or not _CLIENT_ID_PATTERN.fullmatch(client_id):
        _fail('invalid_client_id', '缺少有效的 client_id')

    expires_hours = request.get('expires_hours')
    if expires_hours is None:
        expires_hours = DEFAULT_EXPIRES_HOURS
    if (isinstance(expires_hours, bool) or not isinstance(expires_hours, int)
            or not MIN_EXPIRES_HOURS <= expires_hours <= MAX_EXPIRES_HOURS):
        _fail('invalid_expires', f'有效期要在 {MIN_EXPIRES_HOURS}~{MAX_EXPIRES_HOURS} 小时之间')

    dry_run = request.get('dry_run', True)
    if not isinstance(dry_run, bool):
        _fail('invalid_dry_run', 'dry_run 必须是 true 或 false')

    note = request.get('note', '')
    if note is None:
        note = ''
    if not isinstance(note, str) or len(note.strip()) > MAX_NOTE_CHARS:
        _fail('invalid_note', f'备注最多 {MAX_NOTE_CHARS} 个字')

    condition = _validate_condition(request.get('condition'))
    action = _validate_action(request.get('action'))

    if not isinstance(now_ms, int) or isinstance(now_ms, bool) or now_ms <= 0:
        raise ValueError('now_ms must be a positive int')
    order_id = order_id or new_order_id()
    if not ORDER_ID_PATTERN.fullmatch(order_id):
        raise ValueError(f'invalid order id: {order_id!r}')

    return {
        'id': order_id,
        'client_id': client_id,
        'version': ORDER_VERSION,
        'created_ms': now_ms,
        'expires_ms': now_ms + expires_hours * 3_600_000,
        'symbol': SYMBOL,
        'inst_id': INST_ID,
        'dry_run': dry_run,
        'note': note.strip(),
        'condition': condition,
        'action': action,
        'status': ACTIVE,
        'armed': True,
        'status_detail': '',
        'updated_ms': now_ms,
        'trigger': None,
    }


# --- state machine ------------------------------------------------------------------------------------------------
def is_terminal(status: str) -> bool:
    return status in TERMINAL_STATUSES


def can_transition(old: str, new: str) -> bool:
    return new in TRANSITIONS.get(old, frozenset())


def transition(order: dict, new_status: str, now_ms: int, detail: str = '') -> dict:
    """A copy of `order` moved to `new_status`; raises ValueError for an edge the state machine does not have.

    Callers hold the store lock, so the check-and-set cannot race; the check here is what makes a terminal order stay
    terminal and an order trigger at most once.
    """
    if not can_transition(order.get('status'), new_status):
        raise ValueError(f"illegal transition {order.get('status')} -> {new_status}")
    updated = dict(order)
    updated['status'] = new_status
    updated['status_detail'] = detail
    updated['updated_ms'] = now_ms
    return updated


# --- crossing (design §5.1) ---------------------------------------------------------------------------------------
def is_crossed(direction: str, price, target) -> bool:
    """True when `price` is on the "after crossing" side of `target` (equal counts as touched). Decimal-safe."""
    p, t = Decimal(str(price)), Decimal(str(target))
    return p >= t if direction == 'up' else p <= t


# --- description --------------------------------------------------------------------------------------------------
def describe_order(order: dict, now_ms: Optional[int] = None) -> str:
    """One Chinese sentence for lists and journal lines, e.g. `价格上穿 93500.5 → 市价做多 0.05 BTC · 演练`."""
    condition = order.get('condition') or {}
    action = order.get('action') or {}
    direction = '上穿' if condition.get('direction') == 'up' else '下穿'
    when = f"价格{direction} {condition.get('price')}"

    side_text = {'long': '多', 'short': '空'}.get(action.get('side'), '')
    kind = action.get('type')
    if kind == 'open':
        mode = action.get('qty_mode')
        qty_text = {'half': '半量', 'full': '全量'}.get(mode) or f"{action.get('qty')} BTC"
        what = f'市价做{side_text} {qty_text}'
    elif kind == 'close_position':
        what = f"平指定{side_text}仓 {action.get('qty')} BTC（均价 {action.get('avg_px')}）"
    else:
        what = '全部平仓'

    parts = [f'{when} → {what}', '演练' if order.get('dry_run') else '实盘']
    expires_ms = order.get('expires_ms')
    if now_ms is not None and order.get('status') == ACTIVE and isinstance(expires_ms, int):
        minutes = max(0, (expires_ms - now_ms) // 60_000)
        parts.append(f'{minutes // 60} 小时 {minutes % 60} 分后过期')
    return ' · '.join(parts)
