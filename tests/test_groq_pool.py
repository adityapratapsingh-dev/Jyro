"""Multi-key Groq pool: rotation, 429 cooldown, failover, BYOK, redaction."""

from __future__ import annotations

import os
import sys
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from lib import groq_pool as gp  # noqa: E402

REPLY = {"choices": [{"message": {"content": "{}"}}]}


def scripted(actions):
    """Transport that pops one action per call; exceptions are raised."""
    calls = []

    def transport(key, body, timeout):
        calls.append(key)
        action = actions.pop(0) if actions else REPLY
        if isinstance(action, Exception):
            raise action
        return action

    return transport, calls


def chat(pool):
    return pool.chat(messages=[{"role": "user", "content": "hi"}], model="test-model")


class ParseKeysTest(unittest.TestCase):
    def test_splits_dedupes_and_caps(self):
        self.assertEqual(
            gp.parse_keys(" a, b ,a;c\n d "), ["a", "b", "c", "d"]
        )
        self.assertEqual(gp.parse_keys(""), [])
        self.assertEqual(gp.parse_keys(None), [])
        self.assertEqual(len(gp.parse_keys(",".join(f"k{i}" for i in range(40)))), gp.MAX_KEYS)


class RoundRobinTest(unittest.TestCase):
    def test_rotates_through_keys(self):
        transport, calls = scripted([REPLY, REPLY, REPLY])
        pool = gp.GroqPool(["k1", "k2", "k3"], transport=transport)
        for _ in range(3):
            chat(pool)
        self.assertEqual(calls, ["k1", "k2", "k3"])
        self.assertEqual(pool.labels(), ["server-1", "server-2", "server-3"])

    def test_retry_after_parks_a_key(self):
        transport, calls = scripted([gp.GroqHTTPError(429, "slow down", 7), REPLY, REPLY])
        pool = gp.GroqPool(["k1", "k2"], transport=transport)
        result = chat(pool)
        self.assertEqual(result["slot"], "server-2")
        self.assertEqual(calls, ["k1", "k2"])
        self.assertGreater(pool.cooldown_remaining(0), 5)

        chat(pool)  # the cooled key is skipped and the cursor wraps to k1? no: k2 is next
        self.assertEqual(calls[2], "k2")

    def test_missing_retry_after_uses_default(self):
        transport, _ = scripted([gp.GroqHTTPError(429, "slow down"), REPLY])
        pool = gp.GroqPool(["k1", "k2"], transport=transport, cooldown_default=3)
        chat(pool)
        self.assertGreater(pool.cooldown_remaining(0), 1)
        self.assertLessEqual(pool.cooldown_remaining(0), 3.5)

    def test_retry_after_is_capped(self):
        transport, _ = scripted([gp.GroqHTTPError(429, "forever", 99999), REPLY])
        pool = gp.GroqPool(["k1", "k2"], transport=transport)
        chat(pool)
        self.assertLessEqual(pool.cooldown_remaining(0), gp.MAX_COOLDOWN + 0.5)

    def test_5xx_fails_over(self):
        transport, calls = scripted([gp.GroqHTTPError(503, "overloaded"), REPLY])
        pool = gp.GroqPool(["k1", "k2"], transport=transport)
        self.assertEqual(chat(pool)["slot"], "server-2")
        self.assertEqual(calls, ["k1", "k2"])

    def test_network_error_fails_over(self):
        transport, calls = scripted([gp.GroqHTTPError(599, "network: timed out"), REPLY])
        pool = gp.GroqPool(["k1", "k2"], transport=transport)
        chat(pool)
        self.assertEqual(calls, ["k1", "k2"])

    def test_non_retryable_status_stops(self):
        transport, calls = scripted([gp.GroqHTTPError(400, "bad request"), REPLY])
        pool = gp.GroqPool(["k1", "k2"], transport=transport)
        with self.assertRaises(gp.GroqHTTPError):
            chat(pool)
        self.assertEqual(calls, ["k1"])


class ExhaustionTest(unittest.TestCase):
    def test_every_key_429_raises_unavailable(self):
        transport, calls = scripted([gp.GroqHTTPError(429, "no"), gp.GroqHTTPError(429, "no")])
        pool = gp.GroqPool(["k1", "k2"], transport=transport)
        with self.assertRaises(gp.GroqUnavailable):
            chat(pool)
        self.assertEqual(len(calls), 2)

    def test_attempts_are_capped_at_four(self):
        transport, calls = scripted([gp.GroqHTTPError(429, "no")] * 8)
        pool = gp.GroqPool([f"k{i}" for i in range(8)], transport=transport)
        with self.assertRaises(gp.GroqUnavailable):
            chat(pool)
        self.assertEqual(len(calls), 4)

    def test_all_cooling_skips_the_network(self):
        transport, calls = scripted([gp.GroqHTTPError(429, "no", 60)] * 2)
        pool = gp.GroqPool(["k1", "k2"], transport=transport)
        with self.assertRaises(gp.GroqUnavailable):
            chat(pool)
        before = len(calls)
        with self.assertRaises(gp.GroqUnavailable):
            chat(pool)
        self.assertEqual(len(calls), before)  # no key is hammered while parked

    def test_keys_never_appear_in_errors(self):
        secret = "gsk_supersecretvalue123456"
        transport, _ = scripted([
            gp.GroqHTTPError(429, f"quota exhausted for {secret}"),
            gp.GroqHTTPError(429, f"quota exhausted for {secret}"),
        ])
        pool = gp.GroqPool([secret, secret + "b"], transport=transport)
        with self.assertRaises(gp.GroqUnavailable) as ctx:
            chat(pool)
        message = str(ctx.exception)
        self.assertNotIn(secret, message)
        self.assertIn("[redacted]", message)
        self.assertNotIn(secret, pool.redact(f"key={secret}"))


class RegistryTest(unittest.TestCase):
    def setUp(self):
        gp.reset_pools()
        self.env = mock.patch.dict(os.environ, {"GROQ_API_KEYS": "", "GROQ_API_KEY": ""})
        self.env.start()

    def tearDown(self):
        self.env.stop()
        gp.reset_pools()

    def test_server_pool_from_comma_list(self):
        with mock.patch.dict(os.environ, {"GROQ_API_KEYS": "s1,s2,s3"}):
            pool = gp.pool_for("")
        self.assertEqual(len(pool), 3)
        self.assertEqual(pool.labels()[0], "server-1")

    def test_single_server_key_still_works(self):
        with mock.patch.dict(os.environ, {"GROQ_API_KEY": "solo"}):
            self.assertEqual(len(gp.pool_for("")), 1)

    def test_byok_overrides_the_server_pool(self):
        with mock.patch.dict(os.environ, {"GROQ_API_KEYS": "s1,s2"}):
            pool = gp.pool_for("user-key-abcdefghijklmnop")
        self.assertEqual(len(pool), 1)
        self.assertEqual(pool.labels(), ["byok"])

    def test_no_keys_is_an_empty_pool(self):
        self.assertEqual(len(gp.pool_for("")), 0)
        with self.assertRaises(gp.GroqUnavailable):
            chat(gp.pool_for(""))

    def test_pool_is_cached_between_requests(self):
        with mock.patch.dict(os.environ, {"GROQ_API_KEYS": "s1,s2"}):
            first = gp.pool_for("")
            second = gp.pool_for("")
        self.assertIs(first, second)


if __name__ == "__main__":
    unittest.main()
