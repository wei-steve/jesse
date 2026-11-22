#!/usr/bin/env python3
"""
Fake local trade-signal receiver for manual dry-run testing of 看行情 -> Jesse -> receiver (T-73).

Listens ONLY on 127.0.0.1 (random port by default, or --port). Verifies Contract §2 HMAC-SHA256 signatures,
enforces basic limits, and emits fake queued -> running -> done events for `/signal/events`.
Never places real orders.

Usage:
  python3 tools/fake_receiver.py
"""
import argparse
from decimal import Decimal
import hashlib
import hmac
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import secrets
import threading
import time
from urllib.parse import parse_qs, urlparse


def _blk(code, text):
    return {'code': code, 'text': text}


# Contract v1.2 /health scenarios. name -> (page_state overrides, blocking list, heartbeat_age_ms)
SCENARIOS = {
    'normal': ({}, [], 800),
    'lev20': ({'lev_long': 20, 'lev_short': 20}, [_blk('lev_long_not_max', '多头杠杆 20x，应为 125x'), _blk('lev_short_not_max', '空头杠杆 20x，应为 125x')], 800),
    'isolated': ({'margin_mode': '逐仓'}, [_blk('margin_mode_mismatch', '保证金模式 逐仓，应为 全仓')], 800),
    'merged': ({'position_mode': '合仓'}, [_blk('position_mode_mismatch', '持仓模式 合仓，应为 分仓')], 800),
    'eth': ({'symbol': 'ETHUSDT'}, [_blk('symbol_mismatch', '页面币种 ETHUSDT，应为 BTCUSDT')], 800),
    'qty_other': ({'qty': '0.07'}, [], 800),  # no blocking: the page itself must catch the qty mismatch
    'stale': ({}, [_blk('heartbeat_stale', '页面心跳过期 9000ms')], 9000),
    'chrome_down': ({'symbol': None, 'qty': None, 'lev_long': None, 'lev_short': None, 'margin_mode': None, 'position_mode': None, 'lev_max': None, 'unit': None},
                    [_blk('chrome_down', '调试 Chrome 未连')], 800),
    'no_position': ({}, [], 800),  # close_position finds no matching card on the fake page -> failed position_not_found
    'timeout': ({}, [], 800),  # handler sleeps past the backend timeout
}


class FakeReceiverState:
    def __init__(self, secret: str):
        self.secret = secret
        self.lock = threading.Lock()
        self.seen = {}
        self.events = []
        self.next_eid = 1
        self.max_qty = '0.3'
        self.hard_max_qty = '1.0'
        self.cond = threading.Condition(self.lock)
        self.scenario = 'normal'
        self.page_qty = '0.001'  # Deepcoin page qty box; follows set_qty after a fake heartbeat delay

    def build_health(self):
        overrides, blocking, age = SCENARIOS[self.scenario]
        page_state = {'symbol': 'BTCUSDT', 'qty': self.page_qty, 'lev_long': 125, 'lev_short': 125, 'lev_max': 125,
                      'margin_mode': '全仓', 'position_mode': '分仓', 'unit': '币'}
        page_state.update(overrides)
        return {
            'ok': not blocking,
            'chrome': self.scenario != 'chrome_down',
            'page_ok': not blocking,
            'busy': False,
            'heartbeat_age_ms': age,
            'required': {'symbol': 'BTCUSDT', 'margin_mode': '全仓', 'position_mode': '分仓', 'leverage': 'max'},
            'page_state': page_state,
            'blocking': blocking,
            'limits': {'max_qty': self.max_qty, 'hard_max_qty': self.hard_max_qty, 'per_minute': 20},
            'version': 'fake-1.2',
        }

    def verify_sig(self, headers, method: str, path: str, body: bytes) -> bool:
        ts = headers.get('X-Signal-Ts', '')
        sig = headers.get('X-Signal-Sig', '')
        if not ts or not sig:
            return False
        body_hash = hashlib.sha256(body).hexdigest()
        expected = hmac.new(
            self.secret.encode('utf-8'),
            f'{ts}.{method.upper()}.{path}.{body_hash}'.encode('utf-8'),
            hashlib.sha256,
        ).hexdigest()
        return hmac.compare_digest(expected, sig)

    def emit_event(self, sig_id: str, sig_type: str, status: str, detail: str = ''):
        with self.cond:
            ev = {
                'eid': self.next_eid,
                'id': sig_id,
                'type': sig_type,
                'status': status,
                'detail': detail,
                'ts': int(time.time() * 1000),
            }
            self.next_eid += 1
            self.events.append(ev)
            if len(self.events) > 500:
                self.events = self.events[-500:]
            self.seen[sig_id] = {
                'id': sig_id,
                'status': status,
                'detail': detail,
                'updated_ms': ev['ts'],
            }
            self.cond.notify_all()


def make_handler(state: FakeReceiverState):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, fmt, *args):
            print(f'[fake_receiver] {fmt % args}')

        def _send_json(self, code: int, data: dict):
            raw = json.dumps(data, ensure_ascii=False).encode('utf-8')
            self.send_response(code)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def do_GET(self):
            if self.path.startswith('/__scenario'):  # test helper, fake receiver only (127.0.0.1)
                name = parse_qs(urlparse(self.path).query).get('name', [''])[0]
                if name in SCENARIOS:
                    state.scenario = name
                self._send_json(200, {'scenario': state.scenario, 'known': sorted(SCENARIOS)})
                return
            if not state.verify_sig(self.headers, 'GET', self.path, b''):
                self._send_json(401, {'ok': False, 'reason': 'bad_sig'})
                return
            parsed = urlparse(self.path)
            if parsed.path == '/health':
                if state.scenario == 'timeout':
                    time.sleep(6)
                self._send_json(200, state.build_health())
                return
            if parsed.path == '/signal/status':
                sig_id = parse_qs(parsed.query).get('id', [''])[0]
                with state.lock:
                    row = state.seen.get(sig_id) or {
                        'id': sig_id,
                        'status': 'unknown',
                        'detail': '',
                        'updated_ms': int(time.time() * 1000),
                    }
                self._send_json(200, row)
                return
            if parsed.path == '/signal/events':
                qs = parse_qs(parsed.query)
                since = max(0, int(qs.get('since', ['0'])[0]))
                wait = max(0, min(20, int(qs.get('wait', ['20'])[0])))
                deadline = time.monotonic() + wait
                with state.cond:
                    while True:
                        matched = [ev for ev in state.events if ev['eid'] > since]
                        if matched or time.monotonic() >= deadline:
                            last_eid = matched[-1]['eid'] if matched else since
                            self._send_json(200, {'events': matched, 'last_eid': last_eid})
                            return
                        remaining = max(0.05, deadline - time.monotonic())
                        state.cond.wait(timeout=remaining)
            self._send_json(404, {'ok': False, 'reason': 'not_found'})

        def do_POST(self):
            length = int(self.headers.get('Content-Length') or 0)
            body = self.rfile.read(length)
            if not state.verify_sig(self.headers, 'POST', self.path, body):
                self._send_json(401, {'ok': False, 'reason': 'bad_sig'})
                return
            if self.path != '/signal':
                self._send_json(404, {'ok': False, 'reason': 'not_found'})
                return
            data = json.loads(body.decode('utf-8'))
            sig_id = str(data.get('id') or '')
            sig_type = str(data.get('type') or '')
            if sig_type == 'close_position' and not all(data.get(k) for k in ('side', 'qty', 'avg_px')):
                self._send_json(200, {'ok': False, 'id': sig_id, 'status': 'rejected', 'reason': 'bad_request'})
                return

            with state.lock:
                if sig_id in state.seen:
                    self._send_json(200, {
                        'ok': True,
                        'id': sig_id,
                        'status': 'duplicate',
                        'reason': '',
                        'queue_depth': 0,
                        'limits': {'max_qty': state.max_qty, 'per_minute': 20},
                    })
                    return

                if sig_type == 'set_limit':
                    req_max = Decimal(str(data.get('max_qty') or '0'))
                    if req_max > Decimal(state.hard_max_qty):
                        self._send_json(200, {
                            'ok': False,
                            'id': sig_id,
                            'status': 'rejected',
                            'reason': 'qty_over_limit',
                            'limits': {'max_qty': state.max_qty, 'hard_max_qty': state.hard_max_qty, 'per_minute': 20},
                        })
                        return
                    state.max_qty = str(data.get('max_qty'))

                if sig_type == 'open' and Decimal(str(data.get('qty') or '0')) > Decimal(state.max_qty):
                    self._send_json(200, {
                        'ok': False,
                        'id': sig_id,
                        'status': 'rejected',
                        'reason': 'qty_over_limit',
                        'limits': {'max_qty': state.max_qty, 'per_minute': 20},
                    })
                    return

            if sig_type == 'set_qty':
                new_qty = str(data.get('qty') or '')

                def _heartbeat():
                    time.sleep(1.5)  # real receiver: the next page read (about 2 s) shows the new qty
                    state.page_qty = new_qty

                threading.Thread(target=_heartbeat, daemon=True).start()
            state.emit_event(sig_id, sig_type, 'queued', 'dry_run' if data.get('dry_run', True) else 'live')

            def _simulate():
                time.sleep(0.15)
                state.emit_event(sig_id, sig_type, 'running', '')
                time.sleep(0.25)
                if sig_type == 'close_position' and state.scenario == 'no_position':
                    state.emit_event(sig_id, sig_type, 'failed', 'position_not_found')
                elif sig_type == 'close_position':
                    state.emit_event(sig_id, sig_type, 'done', f"fake ok matches=1 {data.get('side')} {data.get('qty')}@{data.get('avg_px')}")
                else:
                    state.emit_event(sig_id, sig_type, 'done', 'fake ok')

            threading.Thread(target=_simulate, daemon=True).start()
            self._send_json(200, {
                'ok': True,
                'id': sig_id,
                'status': 'queued',
                'reason': '',
                'queue_depth': 1,
                'limits': {'max_qty': state.max_qty, 'per_minute': 20},
            })

    return Handler


def main():
    parser = argparse.ArgumentParser(description='Fake TUI trade-signal receiver for dry-run testing.')
    parser.add_argument('--port', type=int, default=0, help='Local port to bind (default: random free port)')
    parser.add_argument('--secret', default='', help='64-char hex secret (default: random)')
    args = parser.parse_args()

    secret = args.secret.strip() or secrets.token_hex(32)
    state = FakeReceiverState(secret)
    server = ThreadingHTTPServer(('127.0.0.1', args.port), make_handler(state))
    port = server.server_address[1]
    print(f'Fake receiver listening on http://127.0.0.1:{port}')
    print('Put these lines into .env.tui-signal for manual dry-run testing:')
    print(f'TUI_SIGNAL_SECRET={secret}')
    print(f'TUI_SIGNAL_URL=http://127.0.0.1:{port}')
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print('\nShutting down fake receiver.')
        server.shutdown()


if __name__ == '__main__':
    main()
