"""Point+speak patch schema, local patcher, agent call and endpoint tests."""

from __future__ import annotations

import json
import os
import sys
import threading
import unittest
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from lib import air3d, groq_pool, hologram, patch  # noqa: E402

import serve  # noqa: E402

SUMMARY = {
    "title": "Arc Core",
    "parts": [
        {"id": "core", "name": "Arc Core", "role": "core", "position": [0, 0.15, 0]},
        {"id": "gimbal-x", "name": "Gimbal X", "role": "ring", "position": [0, 0.15, 0]},
    ],
}
IDS = ["core", "gimbal-x"]


def reply(content):
    text = content if isinstance(content, str) else json.dumps(content)
    return {"choices": [{"message": {"content": text}}]}


def pool_returning(payload):
    return groq_pool.GroqPool(
        ["gsk_test_key_one"], transport=lambda key, body, timeout: reply(payload)
    )


class PatchSchemaTest(unittest.TestCase):
    def test_transform_is_clamped(self):
        clean = patch.validate_patch_result({
            "ops": [{"op": "transform", "nodeId": "core", "position": [99, -99, 0]}],
            "voiceLine": "moved",
        }, IDS)
        self.assertEqual(clean["ops"][0]["position"], [12.0, -12.0, 0.0])
        self.assertEqual(clean["voiceLine"], "moved")

    def test_unknown_op_id_material_and_geometry_are_rejected(self):
        bad = [
            {"ops": [{"op": "explode", "nodeId": "core"}]},
            {"ops": [{"op": "remove_node", "nodeId": "missing"}]},
            {"ops": [{"op": "set_material", "nodeId": "core", "material": "plaid"}]},
            {"ops": [{"op": "add_node", "node": {"geometry": {"type": "pyramid"}}}]},
            {"ops": [{"op": "transform", "nodeId": "core"}]},
            {"ops": []},
        ]
        for body in bad:
            with self.subTest(body=body):
                with self.assertRaises(hologram.HologramError):
                    patch.validate_patch_result(body, IDS)

    def test_add_node_gets_a_unique_id_and_a_whitelisted_material(self):
        clean = patch.validate_patch_result({
            "ops": [{
                "op": "add_node",
                "node": {
                    "id": "core", "name": "Twin", "material": "emerald",
                    "geometry": {"type": "sphere", "params": {"radius": 99}},
                    "position": [1, 2, 3],
                },
            }],
        }, IDS)
        node = clean["ops"][0]["node"]
        self.assertEqual(node["id"], "core-2")
        self.assertEqual(node["material"], "emerald")
        self.assertLessEqual(node["geometry"]["params"]["radius"], 6)
        self.assertEqual(node["scale"], [1.0, 1.0, 1.0])

    def test_update_node_only_keeps_known_fields(self):
        clean = patch.validate_patch_result({
            "ops": [{
                "op": "update_node", "nodeId": "core",
                "patch": {"name": "Fusion", "role": "wizard", "payload": "rm -rf"},
            }],
        }, IDS)
        self.assertEqual(clean["ops"][0]["patch"], {"name": "Fusion"})

    def test_too_many_ops_is_rejected(self):
        with self.assertRaises(hologram.HologramError):
            patch.validate_patch_result({
                "ops": [{"op": "transform", "nodeId": "core", "scale": [1, 1, 1]}] * 9,
            }, IDS)

    def test_request_validation(self):
        self.assertEqual(patch.validate_patch_request({}), "instruction must be non-empty text")
        self.assertIn("too long", patch.validate_patch_request({"instruction": "x" * 300}))
        self.assertIn("sceneSummary", patch.validate_patch_request({
            "instruction": "x", "sceneSummary": [],
        }))
        self.assertIn("id", patch.validate_patch_request({
            "instruction": "x", "sceneSummary": {"parts": [{}]},
        }))
        self.assertEqual(patch.validate_patch_request({
            "instruction": "make it amber", "selectedPartId": "core", "sceneSummary": SUMMARY,
        }), "")


class LocalPatchTest(unittest.TestCase):
    def test_material_and_scale_can_arrive_together(self):
        result = patch.local_patch("make the core bigger and amber", "core", IDS, SUMMARY)
        ops = result["ops"]
        self.assertTrue(any(op["op"] == "set_material" and op["material"] == "amber" for op in ops))
        self.assertTrue(any(op["op"] == "transform" and op["scale"][0] > 1 for op in ops))

    def test_explicit_name_beats_the_selected_part(self):
        result = patch.local_patch("remove the gimbal", "core", IDS, SUMMARY)
        self.assertEqual(result["ops"][0], {"op": "remove_node", "nodeId": "gimbal-x"})

    def test_role_hint_selects_a_part_when_no_name_matches(self):
        result = patch.local_patch("make the ring amber", "core", IDS, SUMMARY)
        self.assertEqual(result["ops"][0]["nodeId"], "gimbal-x")

    def test_rotate_axis_and_degrees(self):
        result = patch.local_patch("rotate core 90 degrees around x", "core", IDS, SUMMARY)
        rotation = result["ops"][0]["rotation"]
        self.assertAlmostEqual(rotation[0], 1.5708, places=3)
        self.assertEqual(rotation[1], 0.0)

    def test_add_geometry_above_the_target(self):
        result = patch.local_patch("add a crystal above the core", "core", IDS, SUMMARY)
        node = result["ops"][0]["node"]
        self.assertEqual(node["geometry"]["type"], "icosahedron")
        self.assertGreater(node["position"][1], 1.4)

    def test_rename_and_unmappable(self):
        result = patch.local_patch("rename core to fusion core", "core", IDS, SUMMARY)
        self.assertEqual(result["ops"][0]["patch"]["name"], "Fusion Core")
        self.assertIsNone(patch.local_patch("make it sing", "core", IDS, SUMMARY))


class PatchAgentTest(unittest.TestCase):
    def test_model_ops_are_validated_and_returned(self):
        pool = pool_returning({
            "ops": [{"op": "set_material", "nodeId": "core", "material": "ice"}],
            "voiceLine": "Core is ice.",
        })
        result = patch.generate_patch({
            "instruction": "paint the core blue", "selectedPartId": "core",
            "sceneSummary": SUMMARY,
        }, pool=pool)
        self.assertEqual(result["source"], "groq")
        self.assertEqual(result["ops"][0]["material"], "ice")
        self.assertEqual(result["meta"]["keySlotsUsed"], ["server-1"])

    def test_invalid_model_answer_repairs_once_then_falls_back(self):
        calls = []

        def transport(key, body, timeout):
            calls.append(body)
            if len(calls) == 1:
                return reply({"ops": [{"op": "set_material", "nodeId": "core", "material": "plaid"}]})
            return reply({"ops": [{"op": "set_material", "nodeId": "core", "material": "ice"}]})

        pool = groq_pool.GroqPool(["k"], transport=transport)
        result = patch.generate_patch({
            "instruction": "paint the core blue", "sceneSummary": SUMMARY,
        }, pool=pool)
        self.assertEqual(result["source"], "groq")
        self.assertEqual(len(calls), 2)

    def test_transport_failure_uses_the_local_patcher(self):
        def transport(key, body, timeout):
            raise groq_pool.GroqHTTPError(503, "unavailable")

        pool = groq_pool.GroqPool(["k"], transport=transport)
        result = patch.generate_patch({
            "instruction": "make the core amber", "selectedPartId": "core",
            "sceneSummary": SUMMARY,
        }, pool=pool)
        self.assertEqual(result["source"], "local")
        self.assertTrue(result["meta"]["degraded"])
        self.assertEqual(result["ops"][0]["material"], "amber")

    def test_no_keys_and_unmappable_raises(self):
        with self.assertRaises(hologram.HologramError):
            patch.generate_patch({
                "instruction": "make it sing", "sceneSummary": SUMMARY,
            }, pool=groq_pool.GroqPool([]))

    def test_keys_never_reach_the_payload(self):
        pool = pool_returning({
            "ops": [{"op": "set_material", "nodeId": "core", "material": "ice"}],
        })
        body = json.dumps(patch.generate_patch({
            "instruction": "blue core", "sceneSummary": SUMMARY,
        }, pool=pool))
        self.assertNotIn("gsk_test_key_one", body)


class PatchServerTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.env = mock.patch.dict(os.environ, {"GROQ_API_KEYS": "", "GROQ_API_KEY": ""})
        cls.env.start()
        groq_pool.reset_pools()
        cls.limiter = patch.PATCH_LIMITER
        patch.PATCH_LIMITER = air3d.RateLimiter(50)
        cls.httpd = ThreadingHTTPServer(("127.0.0.1", 0), serve.Handler)
        cls.thread = threading.Thread(target=cls.httpd.serve_forever, daemon=True)
        cls.thread.start()
        cls.base = f"http://127.0.0.1:{cls.httpd.server_address[1]}"

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()
        cls.httpd.server_close()
        patch.PATCH_LIMITER = cls.limiter
        cls.env.stop()
        groq_pool.reset_pools()

    def call(self, path, method="GET", body=None, headers=None):
        data = None if body is None else (
            body if isinstance(body, bytes) else json.dumps(body).encode()
        )
        req = urllib.request.Request(
            self.base + path, data=data, method=method, headers=headers or {}
        )
        try:
            with urllib.request.urlopen(req, timeout=20) as res:
                return res.status, dict(res.headers), res.read()
        except urllib.error.HTTPError as err:
            return err.code, dict(err.headers), err.read()

    def test_local_patch_without_keys(self):
        status, headers, body = self.call(
            "/api/patch-hologram", "POST",
            {"instruction": "make the core amber", "selectedPartId": "core", "sceneSummary": SUMMARY},
        )
        payload = json.loads(body)
        self.assertEqual(status, 200)
        self.assertIn("Content-Security-Policy", headers)
        self.assertEqual(payload["source"], "local")
        self.assertEqual(payload["ops"][0]["op"], "set_material")
        self.assertIn("voiceLine", payload)
        self.assertNotIn(b"gsk_", body)

    def test_unmappable_is_422(self):
        status, _, body = self.call(
            "/api/patch-hologram", "POST",
            {"instruction": "make it sing", "sceneSummary": SUMMARY},
        )
        self.assertEqual(status, 422)
        self.assertIn("could not map", json.loads(body)["error"])

    def test_bad_body_is_400(self):
        status, _, body = self.call("/api/patch-hologram", "POST", {"instruction": ""})
        self.assertEqual(status, 400)
        self.assertIn("instruction", json.loads(body)["error"])

    def test_get_is_405(self):
        status, headers, _ = self.call("/api/patch-hologram")
        self.assertEqual(status, 405)
        self.assertEqual(headers["Allow"], "POST")

    def test_rate_limit(self):
        original = patch.PATCH_LIMITER
        patch.PATCH_LIMITER = air3d.RateLimiter(1)
        try:
            body = {"instruction": "make the core amber", "sceneSummary": SUMMARY}
            self.assertEqual(self.call("/api/patch-hologram", "POST", body)[0], 200)
            status, headers, payload = self.call("/api/patch-hologram", "POST", body)
            self.assertEqual(status, 429)
            self.assertIn("Retry-After", headers)
            self.assertIn("too many patches", json.loads(payload)["error"])
        finally:
            patch.PATCH_LIMITER = original

    def test_status_reports_the_patch_contract(self):
        status, _, body = self.call("/api/status")
        payload = json.loads(body)
        self.assertEqual(status, 200)
        self.assertIn("patch", payload)
        self.assertIn("set_material", payload["patch"]["ops"])
        self.assertIn("ice", payload["patch"]["materials"])
        self.assertNotIn("gsk_", body.decode())


if __name__ == "__main__":
    unittest.main()
