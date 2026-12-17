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

from lib import air3d, http_util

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
        if path.startswith("/api/"):
            return self._json(404, {"error": "no such endpoint"})
        if path in ("/", ""):
            self.path = "/index.html"
        return super().do_GET()

    def do_POST(self):
        path = self.path.split("?")[0]
        if path != "/api/generate":
            if path.startswith("/api/"):
                return self._json(404, {"error": "no such endpoint"})
            return self._json(405, {"error": "method not allowed"})
        allowed, retry = air3d.LIMITER.allow(http_util.client_id(self))
        if not allowed:
            return self._json(
                429, {"error": f"too many requests, try again in {retry}s"}, {"Retry-After": str(retry)}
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
