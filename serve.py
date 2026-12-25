#!/usr/bin/env python3
"""Air3D - local dev server (Vercel uses api/*.py instead).

Serves static/ and exposes the same /api routes that the Vercel functions in
api/ provide, so `python3 serve.py` behaves like the deployed site.
"""

from __future__ import annotations

import os
import traceback
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from lib import air3d, hologram, patch, jarvis, http_util

ROOT = Path(__file__).resolve().parent
STATIC = ROOT / "static"
PORT = air3d.PORT


class Handler(SimpleHTTPRequestHandler):
    server_version = f"air3d/{air3d.VERSION}"
    protocol_version = "HTTP/1.1"

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(STATIC), **kwargs)

    def log_message(self, fmt, *args):
        print(f"[air3d] {self.address_string()} {fmt % args}")

    def end_headers(self):
        for name, value in http_util.base_headers().items():
            self.send_header(name, value)
        self.send_header(
            "Cache-Control", "no-store" if self.path.startswith("/api/") else "no-cache"
        )
        super().end_headers()

    def _json(self, code, payload, extra=None):
        http_util.send_json(self, code, payload, extra)

    def do_GET(self):
        path = self.path.split("?")[0]
        if path == "/healthz":
            return self._json(200, {"ok": True, "version": air3d.VERSION})
        if path == "/api/status":
            return self._json(200, air3d.status_payload())
        if path in (
            "/api/generate", "/api/hologram", "/api/command", "/api/voice",
            "/api/patch-hologram", "/api/jarvis-command", "/api/jarvis-tts",
        ):
            return self._json(405, {"error": "use POST"}, {"Allow": "POST"})
        if path.startswith("/api/"):
            return self._json(404, {"error": "no such endpoint"})
        if path in ("/", ""):
            self.path = "/index.html"
        return super().do_GET()

    def _guarded(self, limiter, limit, validate, run, *, what="request", crash=None):
        allowed, retry = limiter.allow(http_util.client_id(self))
        if not allowed:
            plural = what if what.endswith("s") else f"{what}s"
            return self._json(
                429, {"error": f"too many {plural}, try again in {retry}s"}, {"Retry-After": str(retry)}
            )
        payload, error, status = http_util.read_json(self, limit)
        if error:
            return self._json(status, {"error": error})
        problem = validate(payload)
        if problem:
            return self._json(400, {"error": problem})
        try:
            return self._json(200, run(payload))
        except hologram.HologramError as exc:
            return self._json(422, {"error": str(exc)})
        except Exception:
            rid = http_util.request_id()
            traceback.print_exc()
            label = crash or f"the {what}"
            return self._json(500, {"error": f"{label} crashed", "request_id": rid})

    def do_POST(self):
        path = self.path.split("?")[0]
        key = self.headers.get("X-Groq-Key") or ""
        if path == "/api/generate":
            return self._guarded(
                air3d.LIMITER, air3d.MAX_BODY, air3d.validate_request,
                lambda payload: air3d.generate_payload(payload, key), what="request",
                crash="the scene generator",
            )
        if path == "/api/hologram":
            return self._guarded(
                hologram.HOLOGRAM_LIMITER, hologram.MAX_BODY,
                hologram.validate_hologram_request,
                lambda payload: hologram.generate_hologram(payload, key), what="hologram",
                crash="the hologram engine",
            )
        if path == "/api/command":
            return self._guarded(
                hologram.COMMAND_LIMITER, 64 * 1024, hologram.validate_command_request,
                lambda payload: hologram.route_command(payload, key), what="command",
                crash="the command router",
            )
        if path == "/api/patch-hologram":
            return self._guarded(
                patch.PATCH_LIMITER, patch.MAX_BODY,
                patch.validate_patch_request,
                lambda payload: patch.generate_patch(payload, key), what="patches",
                crash="the patch engine",
            )
        if path == "/api/jarvis-command":
            return self._guarded(
                jarvis.JARVIS_LIMITER, jarvis.MAX_BODY, jarvis.validate_request,
                lambda payload: jarvis.generate_command(payload, key), what="JARVIS request",
                crash="the JARVIS engine",
            )
        if path == "/api/jarvis-tts":
            return self._jarvis_tts(key)
        if path == "/api/voice":
            return self._voice(key)
        if path.startswith("/api/"):
            return self._json(404, {"error": "no such endpoint"})
        return self._json(405, {"error": "method not allowed"})

    def _jarvis_tts(self, key):
        allowed, retry = jarvis.TTS_LIMITER.allow(http_util.client_id(self))
        if not allowed:
            return self._json(
                429, {"error": f"too many JARVIS speech requests, try again in {retry}s"},
                {"Retry-After": str(retry)},
            )
        payload, error, status = http_util.read_json(self, jarvis.MAX_BODY)
        if error:
            return self._json(status, {"error": error})
        problem = jarvis.validate_tts_request(payload)
        if problem:
            return self._json(400, {"error": problem})
        try:
            result = jarvis.tts_payload(payload, key)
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

    def _voice(self, key):
        allowed, retry = hologram.VOICE_LIMITER.allow(http_util.client_id(self))
        if not allowed:
            return self._json(
                429, {"error": f"too many voice requests, try again in {retry}s"},
                {"Retry-After": str(retry)},
            )
        payload, error, status = http_util.read_json(self, 4 * 1024 * 1024)
        if error:
            return self._json(status, {"error": error})
        problem = hologram.validate_voice_request(payload)
        if problem:
            return self._json(400, {"error": problem})
        try:
            result = hologram.voice_payload(payload, key)
        except hologram.VoiceUnavailable as exc:
            return self._json(503, {"error": str(exc), "fallback": "speechSynthesis"})
        except hologram.HologramError as exc:
            return self._json(422, {"error": str(exc)})
        except Exception:
            rid = http_util.request_id()
            traceback.print_exc()
            return self._json(500, {"error": "voice failed", "request_id": rid})
        if result[0] == "audio":
            return http_util.send_bytes(self, 200, result[1], result[2])
        return self._json(200, result[1])

    def _not_allowed(self):
        self._json(405, {"error": "method not allowed"}, {"Allow": "GET, HEAD, POST"})

    do_PUT = do_DELETE = do_PATCH = do_OPTIONS = _not_allowed


def main():
    STATIC.mkdir(exist_ok=True)
    httpd = ThreadingHTTPServer(("0.0.0.0", PORT), Handler)
    print(f"[air3d] http://0.0.0.0:{PORT}  version={air3d.VERSION}  "
          f"model={air3d.MODEL}  server_key={'yes' if os.environ.get('GROQ_API_KEY') else 'no'}")
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
