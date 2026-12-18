"""Multi-key Groq pool: round-robin slots, 429 cooldowns, failover retries.

Keys live only in server environment variables (``GROQ_API_KEYS`` as a
comma-separated list) or in a per-request BYOK header. They are never returned
to a client and every error string is scrubbed before it leaves this module.

Stdlib only, like the rest of lib/.
"""

from __future__ import annotations

import hashlib
import json
import os
import threading
import time
from email.utils import parsedate_to_datetime
from urllib import error as urlerr
from urllib import request as urlreq

GROQ_BASE = os.environ.get("GROQ_BASE_URL", "https://api.groq.com/openai/v1").rstrip("/")
CHAT_URL = GROQ_BASE + "/chat/completions"

DEFAULT_COOLDOWN = 20.0
MAX_COOLDOWN = 300.0
MAX_ATTEMPTS = 4
MAX_KEYS = 12


class GroqHTTPError(RuntimeError):
    """A Groq response we can classify. ``status`` 599 means network/timeout."""

    def __init__(self, status: int, message: str = "", retry_after: float | None = None):
        super().__init__(f"Groq {status}: {message}" if message else f"Groq {status}")
        self.status = int(status)
        self.message = message
        self.retry_after = retry_after


class GroqUnavailable(RuntimeError):
    """No slot could answer: every key cooled down or every retry failed."""


class KeySlot:
    __slots__ = ("index", "key", "label", "cooldown_until", "failures", "last_status")

    def __init__(self, index: int, key: str, label: str):
        self.index = index
        self.key = key
        self.label = label
        self.cooldown_until = 0.0
        self.failures = 0
        self.last_status = 0

    def available(self, now: float) -> bool:
        return self.cooldown_until <= now


def parse_keys(raw: str | None) -> list[str]:
    """Split a comma/semicolon/whitespace list, drop blanks and duplicates."""
    if not isinstance(raw, str):
        return []
    out: list[str] = []
    for chunk in raw.replace(";", ",").replace("\n", ",").split(","):
        key = chunk.strip()
        if not key or key in out:
            continue
        out.append(key)
        if len(out) >= MAX_KEYS:
            break
    return out


def scrub(text: str, keys) -> str:
    """Remove any key material from a message before it is logged or returned."""
    out = str(text or "")
    for key in sorted((k for k in keys if k), key=len, reverse=True):
        out = out.replace(key, "[redacted]")
        if len(key) > 8:
            out = out.replace(key[4:], "[redacted]")
    return out


def _retry_after_seconds(value) -> float | None:
    if value is None:
        return None
    text = str(value).strip()
    try:
        return max(0.0, float(text))
    except (TypeError, ValueError):
        pass
    try:
        when = parsedate_to_datetime(text)
        return max(0.0, when.timestamp() - time.time())
    except (TypeError, ValueError, OverflowError):
        return None


class GroqPool:
    """A set of keys used round-robin, with per-key cooldown after a 429.

    ``transport(key, body, timeout)`` is injectable so tests never touch the
    network. It must return the decoded JSON payload or raise GroqHTTPError.
    """

    def __init__(
        self,
        keys,
        *,
        transport=None,
        cooldown_default: float = DEFAULT_COOLDOWN,
        max_attempts: int = MAX_ATTEMPTS,
        label_prefix: str = "server",
    ):
        if isinstance(keys, str):
            keys = [keys]
        self._keys = [k for k in (keys or []) if isinstance(k, str) and k.strip()][:MAX_KEYS]
        self._slots = [
            KeySlot(i, key, "byok" if label_prefix == "byok" else f"{label_prefix}-{i + 1}")
            for i, key in enumerate(self._keys)
        ]
        self._lock = threading.Lock()
        self._cursor = 0
        self.cooldown_default = max(1.0, float(cooldown_default))
        self.max_attempts = max(1, int(max_attempts))
        self.transport = transport

    def __len__(self) -> int:
        return len(self._slots)

    def labels(self) -> list[str]:
        return [slot.label for slot in self._slots]

    def redact(self, text) -> str:
        return scrub(str(text), self._keys)

    def acquire(self, exclude=(), now: float | None = None) -> KeySlot | None:
        """Next healthy slot in round-robin order, or None when all are cooling."""
        now = time.monotonic() if now is None else now
        with self._lock:
            count = len(self._slots)
            if not count:
                return None
            skip = set(exclude)
            for step in range(count):
                index = (self._cursor + step) % count
                slot = self._slots[index]
                if index in skip or not slot.available(now):
                    continue
                self._cursor = (index + 1) % count
                return slot
        return None

    def cooldown(self, index: int, seconds: float | None = None) -> float:
        """Park a slot. A missing/zero Retry-After falls back to the default."""
        span = self.cooldown_default if seconds is None else max(0.0, float(seconds))
        span = min(max(span, 1.0), MAX_COOLDOWN)
        with self._lock:
            if 0 <= index < len(self._slots):
                slot = self._slots[index]
                slot.cooldown_until = max(slot.cooldown_until, time.monotonic() + span)
                slot.failures += 1
                slot.last_status = 429
        return span

    def cooldown_remaining(self, index: int) -> float:
        with self._lock:
            if not (0 <= index < len(self._slots)):
                return 0.0
            return max(0.0, self._slots[index].cooldown_until - time.monotonic())

    def _failover(self, call, attempts: int | None = None):
        cap = min(self.max_attempts, attempts or max(1, len(self._slots)))
        tried: set[int] = set()
        last: Exception | None = None
        for _ in range(cap):
            slot = self.acquire(exclude=tried)
            if slot is None:
                break
            tried.add(slot.index)
            try:
                return call(slot.key), slot
            except GroqHTTPError as exc:
                last = exc
                if exc.status == 429:
                    self.cooldown(slot.index, exc.retry_after)
                    continue
                if exc.status >= 500:
                    with self._lock:
                        slot.failures += 1
                        slot.last_status = exc.status
                    continue
                raise
        detail = scrub(str(last), self._keys) if last else "every key is cooling down"
        raise GroqUnavailable(f"No Groq key answered: {detail}") from last

    def chat(
        self,
        *,
        messages,
        model: str,
        temperature: float = 0.6,
        max_tokens: int = 4096,
        json_mode: bool = True,
        timeout: float = 20.0,
        attempts: int | None = None,
    ) -> dict:
        """POST a chat completion, failing over to the next key on 429/5xx.

        Returns ``{"payload", "slot", "key_index"}``. Raises GroqHTTPError for
        a non-retryable status (e.g. 400) and GroqUnavailable when exhausted.
        """
        body = {
            "model": model,
            "messages": list(messages),
            "temperature": float(temperature),
            "max_tokens": int(max_tokens),
        }
        if json_mode:
            body["response_format"] = {"type": "json_object"}

        def call(key):
            if self.transport is not None:
                return self.transport(key, body, timeout)
            return self._post_json(key, body, timeout)

        payload, slot = self._failover(call, attempts)
        return {"payload": payload, "slot": slot.label, "key_index": slot.index}

    def request_raw(
        self,
        path: str,
        data: bytes,
        *,
        content_type: str,
        timeout: float = 30.0,
        attempts: int | None = None,
    ) -> tuple[bytes, str]:
        """POST bytes to another Groq path (TTS, transcription) with failover."""
        url = GROQ_BASE + path

        def call(key):
            return self._post_raw(key, url, data, content_type, timeout)

        payload, slot = self._failover(call, attempts)
        return payload, slot.label

    @staticmethod
    def _post_json(key: str, body: dict, timeout: float):
        data = json.dumps(body).encode()
        raw = GroqPool._post_raw(key, CHAT_URL, data, "application/json", timeout)
        return json.loads(raw)

    @staticmethod
    def _post_raw(key: str, url: str, data: bytes, content_type: str, timeout: float) -> bytes:
        req = urlreq.Request(
            url,
            data=data,
            headers={
                "Authorization": f"Bearer {key}",
                "Content-Type": content_type,
                "Accept": "application/json",
                "User-Agent": "air3d-hologram/1.0",
            },
        )
        try:
            with urlreq.urlopen(req, timeout=max(1.0, float(timeout))) as resp:
                return resp.read()
        except urlerr.HTTPError as exc:
            detail = exc.read().decode("utf-8", "replace")[:400]
            try:
                detail = json.loads(detail)["error"]["message"]
            except Exception:
                pass
            retry_after = None
            headers = getattr(exc, "headers", None)
            if headers is not None:
                retry_after = _retry_after_seconds(headers.get("Retry-After"))
            raise GroqHTTPError(exc.code, detail, retry_after) from exc
        except Exception as exc:  # timeout, DNS, TLS: transient, try another key
            raise GroqHTTPError(599, f"network: {exc}") from exc


# --------------------------------------------------------------------------
# process-wide registry so cooldowns survive between warm invocations
# --------------------------------------------------------------------------

_POOLS: dict[tuple, GroqPool] = {}
_POOLS_LOCK = threading.Lock()


def _fingerprint(key: str) -> str:
    return hashlib.sha256(key.encode()).hexdigest()[:16]


def server_keys() -> list[str]:
    return parse_keys(os.environ.get("GROQ_API_KEYS") or "")


def pool_for(header_key: str = "") -> GroqPool:
    """BYOK wins when supplied; otherwise the server pool, then GROQ_API_KEY."""
    header_key = (header_key or "").strip()
    if header_key:
        signature = ("byok", _fingerprint(header_key))
        keys = [header_key]
    else:
        keys = server_keys()
        if not keys:
            keys = parse_keys(os.environ.get("GROQ_API_KEY") or "")
        signature = ("server", tuple(_fingerprint(k) for k in keys))
    with _POOLS_LOCK:
        pool = _POOLS.get(signature)
        if pool is None:
            pool = GroqPool(keys, label_prefix="byok" if header_key else "server")
            if len(_POOLS) > 32:
                _POOLS.clear()
            _POOLS[signature] = pool
        return pool


def reset_pools() -> None:
    """Tests only: forget cached pools and their cooldown state."""
    with _POOLS_LOCK:
        _POOLS.clear()
