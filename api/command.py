"""POST /api/command - route a short hologram command to strict action JSON."""

import os
import sys
from http.server import BaseHTTPRequestHandler

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from lib import hologram, http_util  # noqa: E402

MAX_BODY = 64 * 1024


class handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        print(f"[air3d] {fmt % args}")

    def _json(self, code, payload, extra=None):
        http_util.send_json(self, code, payload, extra)

    def do_GET(self):
        self._json(405, {"error": "use POST"}, {"Allow": "POST"})

    def do_POST(self):
        allowed, retry = hologram.COMMAND_LIMITER.allow(http_util.client_id(self))
        if not allowed:
            return self._json(
                429,
                {"error": f"too many commands, try again in {retry}s"},
                {"Retry-After": str(retry)},
            )
        payload, error, status = http_util.read_json(self, MAX_BODY)
        if error:
            return self._json(status, {"error": error})
        problem = hologram.validate_command_request(payload)
        if problem:
            return self._json(400, {"error": problem})
        try:
            body = hologram.route_command(payload, self.headers.get("X-Groq-Key") or "")
        except hologram.HologramError as exc:
            return self._json(422, {"error": str(exc)})
        except Exception:
            rid = http_util.request_id()
            return self._json(500, {"error": "the command router crashed", "request_id": rid})
        return self._json(200, body)
