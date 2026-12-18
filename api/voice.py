"""POST /api/voice - guarded TTS proxy and Whisper transcription.

Answers 503 with JSON when no Groq key is configured, which tells the frontend
to use window.speechSynthesis instead.
"""

import os
import sys
from http.server import BaseHTTPRequestHandler

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from lib import hologram, http_util  # noqa: E402

MAX_BODY = 4 * 1024 * 1024


class handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        print(f"[air3d] {fmt % args}")

    def _json(self, code, payload, extra=None):
        http_util.send_json(self, code, payload, extra)

    def do_GET(self):
        self._json(405, {"error": "use POST"}, {"Allow": "POST"})

    def do_POST(self):
        allowed, retry = hologram.VOICE_LIMITER.allow(http_util.client_id(self))
        if not allowed:
            return self._json(
                429,
                {"error": f"too many voice requests, try again in {retry}s"},
                {"Retry-After": str(retry)},
            )
        payload, error, status = http_util.read_json(self, MAX_BODY)
        if error:
            return self._json(status, {"error": error})
        problem = hologram.validate_voice_request(payload)
        if problem:
            return self._json(400, {"error": problem})
        try:
            result = hologram.voice_payload(payload, self.headers.get("X-Groq-Key") or "")
        except hologram.VoiceUnavailable as exc:
            return self._json(503, {"error": str(exc), "fallback": "speechSynthesis"})
        except hologram.HologramError as exc:
            return self._json(422, {"error": str(exc)})
        except Exception:
            rid = http_util.request_id()
            return self._json(500, {"error": "voice failed", "request_id": rid})
        if result[0] == "audio":
            _, data, mime = result
            return http_util.send_bytes(self, 200, data, mime)
        return self._json(200, result[1])
