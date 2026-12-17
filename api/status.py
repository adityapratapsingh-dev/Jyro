"""GET /api/status - Vercel Python function."""

import sys
import os
from http.server import BaseHTTPRequestHandler

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from lib import air3d, http_util  # noqa: E402


class handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        print(f"[air3d] {fmt % args}")

    def do_GET(self):
        http_util.send_json(self, 200, air3d.status_payload())

    def do_HEAD(self):
        self.do_GET()

    def do_POST(self):
        http_util.send_json(self, 405, {"error": "use GET"}, {"Allow": "GET"})
