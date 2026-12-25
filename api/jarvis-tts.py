"""POST /api/jarvis-tts - Groq Orpheus speech with a speechSynthesis fallback."""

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
        allowed, retry = jarvis.TTS_LIMITER.allow(http_util.client_id(self))
        if not allowed:
            return self._json(
                429,
                {"error": f"too many JARVIS speech requests, try again in {retry}s"},
                {"Retry-After": str(retry)},
            )
        payload, error, status = http_util.read_json(self, jarvis.MAX_BODY)
        if error:
            return self._json(status, {"error": error})
        problem = jarvis.validate_tts_request(payload)
        if problem:
            return self._json(400, {"error": problem})
        try:
            result = jarvis.tts_payload(payload, self.headers.get("X-Groq-Key") or "")
        except jarvis.VoiceUnavailable as exc:
            return self._json(503, {"error": str(exc), "fallback": "speechSynthesis"})
        except jarvis.HologramError as exc:
            return self._json(422, {"error": str(exc)})
        except Exception:
            rid = http_util.request_id()
            traceback.print_exc()
            return self._json(500, {"error": "JARVIS speech failed", "request_id": rid})
        if result[0] == "audio":
            return http_util.send_bytes(self, 200, result[1], result[2])
        return self._json(200, result[1])
