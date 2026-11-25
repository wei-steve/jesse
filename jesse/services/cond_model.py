"""
Conditional order ("条件单") data model: field validation, state machine, quantity formulas (C2).

Pure functions only (no I/O, no clock reads that tests cannot inject). The design lives in
`jesse-project/docs/DESIGN-conditional-orders.md` (§3 data model and state machine, §7 validation rules).

Phase 2 (C8) adds `kind == "indicator"`: the trigger price is an indicator line of the Deepcoin BTC perpetual chart
(MA group line / SMA / EMA / BOLL band, design §2, §3.2, §4.5) plus an offset. The page's indicator settings live only
in the browser, so the order keeps a full snapshot of them, and `tail_bars` is recomputed here and compared with the
page's value so the two sides cannot silently drift apart.
"""
from decimal import Decimal, InvalidOperation
import math
import re
import secrets
import string
from typing import Optional

from jesse.services import cond_indicators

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
SUPPORTED_KINDS = frozenset({'price', 'indicator'})  # phase 2 (C8)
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
# The receiver said it failed, but the positions moved: only the owner can tell whether it filled (H2). Terminal - the
# engine never sends, retries or repairs such an order.
NEEDS_CHECK = 'needs_check'
UNKNOWN = 'unknown'
CANCELLED = 'cancelled'
EXPIRED = 'expired'
MISSED = 'missed'

TERMINAL_STATUSES = frozenset({DONE, FAILED, NEEDS_CHECK, UNKNOWN, CANCELLED, EXPIRED, MISSED})
# `triggering` may jump straight to done/unknown: after a crash the restart only queries `/signal/status` and records
# whatever it finds, it never passes through `sent`. Terminal states have no outgoing edge, so there is no "re-enable".
TRANSITIONS = {
    ACTIVE: frozenset({TRIGGERING, CANCELLED, EXPIRED, MISSED}),
    TRIGGERING: frozenset({SENT, DONE, FAILED, NEEDS_CHECK, UNKNOWN}),
    SENT: frozenset({DONE, FAILED, NEEDS_CHECK, UNKNOWN}),
}

STATUS_LABELS = {
    ACTIVE: '等待触发',
    TRIGGERING: '触发中',
    SENT: '已发出',
    DONE: '已完成',
    FAILED: '失败',
    NEEDS_CHECK: '需人工核对',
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


# --- indicator conditions (design §2, §3.2, §4.4, §4.5) -----------------------------------------------------------
# The chart timeframes an indicator order may use (design §2). 1W / 1M are left out: the page builds them with a
# separate session algorithm. 3m and the UTC day are aggregated by the page (from 1m and 4H, Deepcoin has neither bar);
# cond_candles aggregates them the same way, so they are allowed.
INDICATOR_TIMEFRAMES = {'1m': 1, '3m': 3, '5m': 5, '15m': 15, '30m': 30, '1h': 60, '4h': 240, '1D': 1440}
DAY_BOUNDARIES = ('utc8', 'utc')
INDICATOR_TYPES = ('MAGROUP', 'SMA', 'EMA', 'BOLL')
MA_MODES = ('SMA', 'EMA')
BOLL_BANDS = cond_indicators.BOLL_BANDS
BOLL_BAND_LABELS = {'upper': '上轨', 'mid': '中轨', 'lower': '下轨'}
# The page lets a period go up to 5000, but it loads at most 1000 bars per request, so a longer window could never
# match what the chart shows (design §4.4): tail_bars <= 3050, i.e. the slowest period <= 1000.
MAX_INDICATOR_PERIOD = 1000
MAX_TAIL_BARS = MAX_INDICATOR_PERIOD * 3 + cond_indicators.TAIL_MARGIN
MAX_MA_LINES = 12  # the page's MA group has exactly 12 lines (settings.mjs MA_LINE_COUNT)
MAX_BOLL_DEVIATION = 10  # same bound as settings.mjs validateIndicator
OFFSET_MODES = ('touch', 'above', 'below')
# `abs` = a price difference in USDT, `pct` = a percentage of the line value. `diff` is accepted as another spelling
# of `abs` (task C8 used that word) and stored as `abs`.
OFFSET_UNITS = ('abs', 'pct')
OFFSET_UNIT_ALIASES = {'diff': 'abs'}
MAX_OFFSET_PCT = Decimal('50')
MAX_OFFSET_PCT_DECIMALS = 3
# The only chart an indicator order may be drawn from (design §2): the engine reads exactly this series.
INDICATOR_SOURCE = 'deepcoin'
INDICATOR_MARKET = 'swap'


def _period(value, what: str) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or value < 1:
        _fail('invalid_indicator', f'{what}必须是正整数')
    if value > MAX_INDICATOR_PERIOD:
        _fail('tail_too_long', f'{what}最大 {MAX_INDICATOR_PERIOD}（页面一次最多加载 1000 根 K 线，再长对不上图上的线）')
    return value


def _number_text(value) -> str:
    """2 -> '2', 2.5 -> '2.5' (the BOLL multiplier in labels and line ids)."""
    return _plain(Decimal(repr(float(value))))


def _validate_indicator(raw) -> dict:
    """The page's indicator settings snapshot, narrowed to the one line the order follows.

    Shapes (what is stored):
      MA group: {"type": "MAGROUP", "mode": "SMA|EMA", "periods": [enabled periods in page order], "line_period": 20}
                (the page's own `lines: [{enabled, period, ...}]` is accepted instead of `periods`)
      SMA/EMA:  {"type": "EMA", "period": 20}
      BOLL:     {"type": "BOLL", "period": 20, "deviation": 2, "band": "upper|mid|lower"}
    The whole MA group is kept because its slowest enabled period sets the page's tail window (`tail_bars`).
    """
    if not isinstance(raw, dict):
        _fail('invalid_indicator', '缺少指标线设置')
    kind = raw.get('type')
    if kind not in INDICATOR_TYPES:
        _fail('indicator_unsupported', '指标线只支持 MA 均线组、SMA、EMA、BOLL')
    if kind == 'MAGROUP':
        mode = raw.get('mode', 'SMA')
        if mode not in MA_MODES:
            _fail('invalid_indicator', '均线组算法必须是 SMA 或 EMA')
        periods = raw.get('periods')
        if periods is None and isinstance(raw.get('lines'), list):
            periods = [line.get('period') for line in raw['lines'] if isinstance(line, dict) and line.get('enabled')]
        if not isinstance(periods, list) or not periods or len(periods) > MAX_MA_LINES:
            _fail('invalid_indicator', f'均线组要有 1~{MAX_MA_LINES} 条启用的线')
        periods = [_period(p, '均线周期') for p in periods]
        line_period = raw.get('line_period')
        if isinstance(line_period, bool) or not isinstance(line_period, int) or line_period not in periods:
            _fail('invalid_indicator', '选中的均线不在均线组的启用线里')
        return {'type': 'MAGROUP', 'mode': mode, 'periods': periods, 'line_period': line_period}
    period = _period(raw.get('period'), '指标周期')
    if kind in ('SMA', 'EMA'):
        return {'type': kind, 'period': period}
    deviation = raw.get('deviation', 2)
    if (isinstance(deviation, bool) or not isinstance(deviation, (int, float)) or not math.isfinite(deviation)
            or deviation <= 0 or deviation > MAX_BOLL_DEVIATION):
        _fail('invalid_indicator', f'BOLL 标准差倍数要大于 0 且不超过 {MAX_BOLL_DEVIATION}')
    band = raw.get('band')
    if band not in BOLL_BANDS:
        _fail('invalid_indicator', 'BOLL 要选上轨、中轨或下轨')
    return {'type': 'BOLL', 'period': period, 'deviation': deviation, 'band': band}


def indicator_calc(indicator: dict) -> tuple:
    """`(config, line, tail_bars)` for cond_indicators from a stored indicator snapshot.

    `config` holds only the followed line (the other MA lines do not change its value); `tail_bars` is the page's
    window for the whole snapshot, which is what the line has to be computed over.
    """
    kind = indicator['type']
    if kind == 'MAGROUP':
        group = {'type': 'MAGROUP', 'mode': indicator['mode'],
                 'lines': [{'period': p, 'enabled': True} for p in indicator['periods']]}
        config = {'type': 'MAGROUP', 'mode': indicator['mode'],
                  'lines': [{'period': indicator['line_period'], 'enabled': True}]}
        return config, 0, cond_indicators.tail_bars(group)
    if kind == 'BOLL':
        config = {'type': 'BOLL', 'period': indicator['period'], 'deviation': indicator['deviation']}
        return config, BOLL_BANDS.index(indicator['band']), cond_indicators.tail_bars(config)
    config = {'type': kind, 'period': indicator['period']}
    return config, 0, cond_indicators.tail_bars(config)


def line_id(indicator: dict) -> str:
    """Stable identifier of the followed line: `MAGROUP:EMA:20`, `SMA:20`, `EMA:200`, `BOLL:20:2:upper`."""
    kind = indicator['type']
    if kind == 'MAGROUP':
        return f"MAGROUP:{indicator['mode']}:{indicator['line_period']}"
    if kind == 'BOLL':
        return f"BOLL:{indicator['period']}:{_number_text(indicator['deviation'])}:{indicator['band']}"
    return f"{kind}:{indicator['period']}"


def line_name(indicator: dict) -> str:
    """The line as the page's legend names it: `EMA20` (MA group), `SMA(20)`, `EMA(20)`, `BOLL(20,2) 上轨`."""
    kind = indicator['type']
    if kind == 'MAGROUP':
        return f"{indicator['mode']}{indicator['line_period']}"
    if kind == 'BOLL':
        return (f"BOLL({indicator['period']},{_number_text(indicator['deviation'])}) "
                f"{BOLL_BAND_LABELS[indicator['band']]}")
    return f"{kind}({indicator['period']})"


def timeframe_label(timeframe: str, day_boundary: str) -> str:
    if timeframe != '1D':
        return timeframe
    return '1D(UTC)' if day_boundary == 'utc' else '1D(北京)'


def _validate_offset(raw) -> dict:
    if raw is None:
        raw = {'mode': 'touch'}
    if not isinstance(raw, dict):
        _fail('invalid_offset', '偏移格式不对')
    mode = raw.get('mode', 'touch')
    if mode not in OFFSET_MODES:
        _fail('invalid_offset', '偏移要选触碰、上浮或下浮')
    unit = OFFSET_UNIT_ALIASES.get(raw.get('unit'), raw.get('unit', 'abs'))
    if unit not in OFFSET_UNITS:
        _fail('invalid_offset', '偏移单位要选价差或百分比')
    if mode == 'touch':
        value = raw.get('value', '0')
        dec = _decimal(value)
        if dec is None or dec != 0:
            _fail('invalid_offset', '触碰不带偏移（数值必须为 0）；要偏移请选上浮或下浮')
        return {'mode': 'touch', 'unit': unit, 'value': '0'}
    dec = _decimal(raw.get('value'))
    if dec is None or dec <= 0:
        _fail('invalid_offset', '上浮/下浮的数值要大于 0（不偏移请选触碰）')
    exponent = -dec.normalize().as_tuple().exponent
    if unit == 'abs':
        if exponent > MAX_PRICE_DECIMALS or len(format(dec.normalize(), 'f').split('.')[0]) > MAX_PRICE_INT_DIGITS:
            _fail('invalid_offset', f'价差最多 {MAX_PRICE_DECIMALS} 位小数')
    else:
        if exponent > MAX_OFFSET_PCT_DECIMALS or dec > MAX_OFFSET_PCT:
            _fail('invalid_offset', f'百分比要在 0~{_plain(MAX_OFFSET_PCT)} 之间，最多 {MAX_OFFSET_PCT_DECIMALS} 位小数')
    return {'mode': mode, 'unit': unit, 'value': _plain(dec)}


def offset_text(offset: dict) -> str:
    """`触碰`, `上浮 0.2%`, `下浮 50`."""
    if offset.get('mode') == 'touch':
        return '触碰'
    word = '上浮' if offset.get('mode') == 'above' else '下浮'
    return f"{word} {offset.get('value')}{'%' if offset.get('unit') == 'pct' else ''}"


def indicator_target(offset: dict, line_value: float) -> float:
    """Design §4.5: touch T = L; above T = L + v or L * (1 + v/100); below T = L - v or L * (1 - v/100). Floats, like
    the line itself (design §5.1: indicator orders compare in floating point without an extra tolerance)."""
    mode = offset.get('mode')
    if mode == 'touch':
        return line_value
    value = float(Decimal(str(offset.get('value'))))
    sign = 1 if mode == 'above' else -1
    if offset.get('unit') == 'pct':
        return line_value * (1 + sign * value / 100)
    return line_value + sign * value


def is_crossed_float(direction: str, price: float, target: float) -> bool:
    """`is_crossed` for indicator orders: plain float comparison (equal counts as touched)."""
    return price >= target if direction == 'up' else price <= target


def _validate_indicator_condition(raw: dict, direction: str) -> dict:
    # Only the Deepcoin BTC perpetual chart can be followed: a Binance / OKX line is computed from other candles and the
    # backend could never reproduce it (design §2).
    source = raw.get('source')
    if source != INDICATOR_SOURCE:
        _fail('indicator_unsupported', '指标线条件单只能用 Deepcoin BTC 永续的 K 线，请把看行情页切到 Deepcoin BTC 永续')
    market = raw.get('market', INDICATOR_MARKET)
    symbol = str(raw.get('symbol', INST_ID) or '').strip().upper()
    if market != INDICATOR_MARKET or symbol not in (INST_ID, SYMBOL):
        _fail('indicator_unsupported', '指标线条件单只支持 Deepcoin BTC 永续（BTC-USDT-SWAP）')
    timeframe = raw.get('timeframe')
    if timeframe not in INDICATOR_TIMEFRAMES:
        _fail('indicator_unsupported',
              f'指标线条件单的周期只能是 {" / ".join(INDICATOR_TIMEFRAMES)}（1W、1M 不支持）')
    day_boundary = raw.get('day_boundary', 'utc8')
    if day_boundary not in DAY_BOUNDARIES:
        _fail('invalid_indicator', '日界只能是 utc8（北京）或 utc')
    if timeframe != '1D':
        day_boundary = 'utc8'  # the day boundary only moves daily bars; intraday bars are UTC-aligned either way
    indicator = _validate_indicator(raw.get('indicator'))
    _, _, expected_tail = indicator_calc(indicator)
    if expected_tail > MAX_TAIL_BARS:
        _fail('tail_too_long', f'指标窗口 {expected_tail} 根超过上限 {MAX_TAIL_BARS} 根')
    tail = raw.get('tail_bars')
    if isinstance(tail, bool) or not isinstance(tail, int):
        _fail('invalid_tail_bars', '缺少指标窗口长度 tail_bars')
    if tail != expected_tail:
        _fail('invalid_tail_bars', f'页面与后端算出的指标窗口不一致（页面 {tail} 根，后端 {expected_tail} 根），'
                                   '请刷新看行情页后再试')
    offset = _validate_offset(raw.get('offset'))
    label = f'{line_name(indicator)} · {timeframe_label(timeframe, day_boundary)}'
    return {'kind': 'indicator', 'direction': direction, 'source': INDICATOR_SOURCE, 'market': INDICATOR_MARKET,
            'symbol': INST_ID, 'timeframe': timeframe, 'day_boundary': day_boundary, 'indicator': indicator,
            'line': line_id(indicator), 'tail_bars': tail, 'offset': offset, 'label': label}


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
    if kind == 'indicator':
        return _validate_indicator_condition(raw, direction)
    price = normalize_price(raw.get('price'))
    if price is None:
        _fail('invalid_price', f'触发价必须是正数，整数部分最多 {MAX_PRICE_INT_DIGITS} 位、小数最多 {MAX_PRICE_DECIMALS} 位')
    return {'kind': 'price', 'direction': direction, 'price': price}


# --- updating a waiting order's trigger (dragging its line) --------------------------------------------------------
def build_updated_condition(order: dict, *, price=None, direction=None, offset=None) -> dict:
    """The new `condition` of a waiting order after its line was dragged, or `CondValidationError`.

    Only the trigger moves: the rest of the stored condition (chart, followed line, `tail_bars`, label) is carried over
    untouched, so an update can never silently change what the order follows. `direction` alone may be flipped for
    either kind; `price` is required for a price order and `offset` for an indicator order. Whether the new trigger is
    already crossed is a market question and belongs to the caller (nothing here reads the clock or a price).
    """
    old = order.get('condition') if isinstance(order, dict) else None
    if not isinstance(old, dict):
        _fail('invalid_condition', '不支持修改此类型的条件单')
    new_direction = old.get('direction')
    if direction is not None:
        if direction not in DIRECTIONS:
            _fail('invalid_direction', '触发方向只能是上穿或下穿')
        new_direction = direction
    kind = old.get('kind')
    if kind == 'price':
        new_price = normalize_price(price)
        if new_price is None:
            _fail('invalid_price', '触发价必须是正数（最多两位小数）')
        return {**old, 'price': new_price, 'direction': new_direction}
    if kind == 'indicator':
        if offset is None:
            # `_validate_offset(None)` spells "no offset" (touch); an update has to say what it wants rather than
            # silently dropping an offset the order was created with.
            _fail('invalid_offset', '指标线条件单要带上偏移设置 offset')
        return {**old, 'offset': _validate_offset(offset), 'direction': new_direction}
    _fail('invalid_condition', '不支持修改此类型的条件单')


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
    """One Chinese sentence for lists and journal lines, e.g. `价格上穿 93500.5 → 市价做多 0.05 BTC · 演练` or
    `EMA20 · 15m 上浮 0.2% 上穿 → 市价做多 0.05 BTC · 演练`."""
    condition = order.get('condition') or {}
    action = order.get('action') or {}
    direction = '上穿' if condition.get('direction') == 'up' else '下穿'
    if condition.get('kind') == 'indicator':
        offset = condition.get('offset') or {}
        shift = '' if offset.get('mode') == 'touch' else f' {offset_text(offset)}'
        when = f"{condition.get('label')}{shift} {direction}"
    else:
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
