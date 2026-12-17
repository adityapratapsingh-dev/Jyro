"""POST /api/generate - Vercel Python function."""

import json
import os
import sys
from http.server import BaseHTTPRequestHandler

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from lib import air3d  # noqa: E402


class handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        print(f"[air3d] {fmt % args}")

    def _json(self, code, payload):
        data = json.dumps(payload).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def do_POST(self):
        try:
            length = int(self.headers.get("Content-Length") or 0)
            if length <= 0 or length > air3d.MAX_BODY:
                return self._json(413, {"error": "payload too large"})
            data = json.loads(self.rfile.read(length))
        except Exception:
            return self._json(400, {"error": "bad json"})
        return self._json(200, air3d.generate_payload(data, self.headers.get("X-Groq-Key") or ""))
