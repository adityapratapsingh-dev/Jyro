#!/usr/bin/env python3
"""Air3D - local dev server (Vercel uses api/*.py instead).

Serves static/ and exposes the same /api routes that the Vercel functions in
api/ provide, so `python3 serve.py` behaves like the deployed site.
"""

from __future__ import annotations

import json
import os
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from lib import air3d

ROOT = Path(__file__).resolve().parent
STATIC = ROOT / "static"
PORT = air3d.PORT


class Handler(SimpleHTTPRequestHandler):
    server_version = "air3d/1.0"

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(STATIC), **kwargs)

    def log_message(self, fmt, *args):
        print(f"[air3d] {self.address_string()} {fmt % args}")

    def end_headers(self):
        self.send_header("X-Content-Type-Options", "nosniff")
        if self.path.startswith("/api/"):
            self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def _json(self, code, payload):
        data = json.dumps(payload).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if self.path == "/api/status":
            return self._json(200, air3d.status_payload())
        if self.path in ("/", ""):
            self.path = "/index.html"
        return super().do_GET()

    def do_POST(self):
        if self.path != "/api/generate":
            return self._json(404, {"error": "not found"})
        try:
            length = int(self.headers.get("Content-Length") or 0)
            if length <= 0 or length > air3d.MAX_BODY:
                return self._json(413, {"error": "payload too large"})
            data = json.loads(self.rfile.read(length))
        except Exception:
            return self._json(400, {"error": "bad json"})
        return self._json(200, air3d.generate_payload(data, self.headers.get("X-Groq-Key") or ""))


def main():
    STATIC.mkdir(exist_ok=True)
    httpd = ThreadingHTTPServer(("0.0.0.0", PORT), Handler)
    print(f"[air3d] http://0.0.0.0:{PORT}  model={air3d.MODEL}  "
          f"server_key={'yes' if os.environ.get('GROQ_API_KEY') else 'no'}")
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
