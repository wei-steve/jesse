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
            if not state.verify_sig(self.headers, 'GET', self.path, b''):
                self._send_json(401, {'ok': False, 'reason': 'bad_sig'})
                return
            parsed = urlparse(self.path)
            if parsed.path == '/health':
                self._send_json(200, {
                    'ok': True,
                    'chrome': True,
                    'page_ok': True,
                    'busy': False,
                    'limits': {'max_qty': state.max_qty, 'hard_max_qty': state.hard_max_qty, 'per_minute': 3},
                    'version': 'fake-1',
                })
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

            with state.lock:
                if sig_id in state.seen:
                    self._send_json(200, {
                        'ok': True,
                        'id': sig_id,
                        'status': 'duplicate',
                        'reason': '',
                        'queue_depth': 0,
                        'limits': {'max_qty': state.max_qty, 'per_minute': 3},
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
                            'limits': {'max_qty': state.max_qty, 'hard_max_qty': state.hard_max_qty, 'per_minute': 3},
                        })
                        return
                    state.max_qty = str(data.get('max_qty'))

                if sig_type == 'open' and Decimal(str(data.get('qty') or '0')) > Decimal(state.max_qty):
                    self._send_json(200, {
                        'ok': False,
                        'id': sig_id,
                        'status': 'rejected',
                        'reason': 'qty_over_limit',
                        'limits': {'max_qty': state.max_qty, 'per_minute': 3},
                    })
                    return

            state.emit_event(sig_id, sig_type, 'queued', 'dry_run' if data.get('dry_run', True) else 'live')

            def _simulate():
                time.sleep(0.15)
                state.emit_event(sig_id, sig_type, 'running', '')
                time.sleep(0.25)
                state.emit_event(sig_id, sig_type, 'done', 'fake ok')

            threading.Thread(target=_simulate, daemon=True).start()
            self._send_json(200, {
                'ok': True,
                'id': sig_id,
                'status': 'queued',
                'reason': '',
                'queue_depth': 1,
                'limits': {'max_qty': state.max_qty, 'per_minute': 3},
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
