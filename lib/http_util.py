"""HTTP plumbing shared by serve.py and the Vercel functions in api/."""

from __future__ import annotations

import json
import uuid

SECURITY_HEADERS = {
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "X-Frame-Options": "DENY",
    "Permissions-Policy": "camera=(self), microphone=(self), geolocation=(), payment=()",
}

# The page needs jsdelivr (three.js, mediapipe), Google storage (the hand
# model), Google fonts, blob workers and wasm compilation. Nothing else is
# opened. Keep this in sync with the headers block in vercel.json.
CONTENT_SECURITY_POLICY = "; ".join([
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' "
    "https://cdn.jsdelivr.net https://storage.googleapis.com blob:",
    "worker-src 'self' blob:",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com data:",
    "img-src 'self' data: blob:",
    "media-src 'self' blob:",
    "connect-src 'self' https://cdn.jsdelivr.net https://storage.googleapis.com",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
])


def base_headers(extra: dict | None = None) -> dict:
    out = dict(SECURITY_HEADERS)
    out["Content-Security-Policy"] = CONTENT_SECURITY_POLICY
    out.update(extra or {})
    return out


def send_bytes(handler, code: int, data: bytes, content_type: str, extra: dict | None = None) -> None:
    handler.send_response(code)
    handler.send_header("Content-Type", content_type)
    handler.send_header("Content-Length", str(len(data)))
    handler.send_header("Cache-Control", "no-store")
    if getattr(handler, "close_connection", False):
        handler.send_header("Connection", "close")
    for name, value in base_headers(extra).items():
        handler.send_header(name, value)
    handler.end_headers()
    if getattr(handler, "command", "GET") != "HEAD":
        handler.wfile.write(data)


def send_json(handler, code: int, payload: dict, extra: dict | None = None) -> None:
    data = json.dumps(payload, separators=(",", ":")).encode()
    send_bytes(handler, code, data, "application/json; charset=utf-8", extra)


def client_id(handler) -> str:
    """First hop of x-forwarded-for, or the socket address on a dev server."""
    forwarded = handler.headers.get("x-forwarded-for") or ""
    first = forwarded.split(",")[0].strip()
    if first:
        return first
    return handler.client_address[0] if handler.client_address else "unknown"


DRAIN_CAP = 8 * 1024 * 1024


def read_json(handler, limit: int):
    """(payload, error message, status). Status is 200 when it parsed."""
    try:
        length = int(handler.headers.get("Content-Length") or 0)
    except ValueError:
        handler.close_connection = True
        return None, "bad Content-Length", 400
    if length <= 0:
        return None, "empty body", 400
    if length > limit:
        # Read what the client is already sending before answering, then hang
        # up: bytes left on a keep-alive socket would corrupt the next request.
        remaining = min(length, limit + DRAIN_CAP)
        while remaining > 0:
            chunk = handler.rfile.read(min(65536, remaining))
            if not chunk:
                break
            remaining -= len(chunk)
        handler.close_connection = True
        return None, f"body is larger than {limit} bytes", 413
    body = handler.rfile.read(length)
    try:
        payload = json.loads(body)
    except Exception:
        return None, "body must be valid JSON", 400
    return payload, "", 200


def request_id() -> str:
    return uuid.uuid4().hex[:12]
