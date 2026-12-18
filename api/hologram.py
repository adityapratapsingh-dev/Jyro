"""POST /api/hologram - parallel architect + VFX agents, strict JSON out."""

import os
import sys
import traceback
from http.server import BaseHTTPRequestHandler

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from lib import hologram, http_util  # noqa: E402


class handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        print(f"[air3d] {fmt % args}")

    def _json(self, code, payload, extra=None):
        http_util.send_json(self, code, payload, extra)

    def do_GET(self):
        self._json(405, {"error": "use POST"}, {"Allow": "POST"})

    def do_POST(self):
        allowed, retry = hologram.HOLOGRAM_LIMITER.allow(http_util.client_id(self))
        if not allowed:
            return self._json(
                429,
                {"error": f"too many holograms, try again in {retry}s"},
                {"Retry-After": str(retry)},
            )
        payload, error, status = http_util.read_json(self, hologram.MAX_BODY)
        if error:
            return self._json(status, {"error": error})
        problem = hologram.validate_hologram_request(payload)
        if problem:
            return self._json(400, {"error": problem})
        try:
            body = hologram.generate_hologram(payload, self.headers.get("X-Groq-Key") or "")
        except Exception:
            rid = http_util.request_id()
            traceback.print_exc()
            return self._json(500, {"error": "the hologram engine crashed", "request_id": rid})
        return self._json(200, body)
