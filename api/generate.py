"""POST /api/generate - Vercel Python function."""

import os
import sys
import traceback
from http.server import BaseHTTPRequestHandler

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from lib import air3d, http_util  # noqa: E402


class handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        print(f"[air3d] {fmt % args}")

    def _json(self, code, payload, extra=None):
        http_util.send_json(self, code, payload, extra)

    def do_GET(self):
        self._json(405, {"error": "use POST"}, {"Allow": "POST"})

    def do_POST(self):
        # Vercel runs one instance per invocation burst, so this throttle is
        # per warm instance: it stops a single client hammering a warm function,
        # not a distributed flood. Vercel's own limits cover the rest.
        allowed, retry = air3d.LIMITER.allow(http_util.client_id(self))
        if not allowed:
            return self._json(
                429,
                {"error": f"too many requests, try again in {retry}s"},
                {"Retry-After": str(retry)},
            )
        payload, error, status = http_util.read_json(self, air3d.MAX_BODY)
        if error:
            return self._json(status, {"error": error})
        problem = air3d.validate_request(payload)
        if problem:
            return self._json(400, {"error": problem})
        try:
            body = air3d.generate_payload(payload, self.headers.get("X-Groq-Key") or "")
        except Exception:
            rid = http_util.request_id()
            traceback.print_exc()
            return self._json(500, {"error": "the scene generator crashed", "request_id": rid})
        return self._json(200, body)
