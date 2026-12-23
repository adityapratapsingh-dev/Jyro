"""POST /api/patch-hologram - point + speak, strict validated JSON patches."""

import os
import sys
from http.server import BaseHTTPRequestHandler

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from lib import patch, http_util  # noqa: E402


class handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        print(f"[air3d] {fmt % args}")

    def _json(self, code, payload, extra=None):
        http_util.send_json(self, code, payload, extra)

    def do_GET(self):
        self._json(405, {"error": "use POST"}, {"Allow": "POST"})

    def do_POST(self):
        allowed, retry = patch.PATCH_LIMITER.allow(http_util.client_id(self))
        if not allowed:
            return self._json(
                429,
                {"error": f"too many patches, try again in {retry}s"},
                {"Retry-After": str(retry)},
            )
        payload, error, status = http_util.read_json(self, patch.MAX_BODY)
        if error:
            return self._json(status, {"error": error})
        problem = patch.validate_patch_request(payload)
        if problem:
            return self._json(400, {"error": problem})
        try:
            body = patch.generate_patch(payload, self.headers.get("X-Groq-Key") or "")
        except patch.HologramError as exc:
            return self._json(422, {"error": str(exc)})
        except Exception:
            import traceback
            rid = http_util.request_id()
            traceback.print_exc()
            return self._json(500, {"error": "the patch engine crashed", "request_id": rid})
        return self._json(200, body)
