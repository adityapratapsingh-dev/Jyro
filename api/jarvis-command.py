"""POST /api/jarvis-command - strict JARVIS spoken reply + scene actions."""

import os
import sys
import traceback
from http.server import BaseHTTPRequestHandler

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from lib import jarvis, http_util  # noqa: E402


class handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        print(f"[air3d] {fmt % args}")

    def _json(self, code, payload, extra=None):
        http_util.send_json(self, code, payload, extra)

    def do_GET(self):
        self._json(405, {"error": "use POST"}, {"Allow": "POST"})

    def do_POST(self):
        allowed, retry = jarvis.JARVIS_LIMITER.allow(http_util.client_id(self))
        if not allowed:
            return self._json(
                429,
                {"error": f"too many JARVIS requests, try again in {retry}s"},
                {"Retry-After": str(retry)},
            )
        payload, error, status = http_util.read_json(self, jarvis.MAX_BODY)
        if error:
            return self._json(status, {"error": error})
        problem = jarvis.validate_request(payload)
        if problem:
            return self._json(400, {"error": problem})
        try:
            body = jarvis.generate_command(payload, self.headers.get("X-Groq-Key") or "")
        except jarvis.HologramError as exc:
            return self._json(422, {"error": str(exc)})
        except Exception:
            rid = http_util.request_id()
            traceback.print_exc()
            return self._json(500, {"error": "the JARVIS engine crashed", "request_id": rid})
        return self._json(200, body)
