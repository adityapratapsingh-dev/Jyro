"""JARVIS action schema, local fallback, agent call and endpoint tests."""

from __future__ import annotations

import json
import sys
import threading
import unittest
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from lib import air3d, groq_pool, hologram, jarvis  # noqa: E402

import serve  # noqa: E402

SUMMARY = {
    "title": "Arc Core",
    "parts": [
        {"id": "core", "name": "Arc Core", "role": "core", "position": [0, 0.15, 0]},
        {"id": "gimbal-x", "name": "Gimbal X", "role": "ring", "position": [0, 0.15, 0]},
    ],
}
IDS = ["core", "gimbal-x"]
CONTEXT = {"sceneSummary": SUMMARY, "selectedPartId": "core", "mode": "HOLOGRAM"}


def reply(content):
    text = content if isinstance(content, str) else json.dumps(content)
    return {"choices": [{"message": {"content": text}}]}


def pool_returning(payload):
    return groq_pool.GroqPool(
        ["gsk_test_key_one"], transport=lambda key, body, timeout: reply(payload)
    )


class JarvisSchemaTest(unittest.TestCase):
    def test_explode_and_rotate_are_clamped(self):
        self.assertEqual(jarvis.validate_action({"action": "explode", "factor": 9}, IDS)["factor"], 1.0)
        self.assertEqual(
            jarvis.validate_action({"action": "rotate_to", "axis": "x", "degrees": 9999}, IDS)["degrees"],
            720.0,
        )

    def test_unknown_action_axis_and_part_are_rejected(self):
        for body in (
            {"action": "launch_missiles"},
            {"action": "rotate_to", "axis": "q"},
            {"action": "isolate_part", "partId": "missing"},
            {"action": "patch_part", "partId": "core", "patch": {"material": "plaid"}},
            {"action": "patch_part", "partId": "core", "patch": {}},
        ):
            with self.subTest(body=body):
                with self.assertRaises(hologram.HologramError):
                    jarvis.validate_action(body, IDS)

    def test_patch_is_whitelisted_and_clamped(self):
        clean = jarvis.validate_action({
            "action": "patch_part", "partId": "core",
            "patch": {
                "scale": [99, 0, 2], "material": "amber", "ringCount": 9,
                "spinSpeed": -99, "wireframe": True,
                "removeParts": ["core", "nope"],
                "addParts": [{"id": "new", "type": "sphere", "position": [99, 2, 3]}],
            },
        }, IDS)
        patch = clean["patch"]
        self.assertEqual(patch["scale"], [8.0, 0.05, 2.0])
        self.assertEqual(patch["material"], "amber")
        self.assertEqual(patch["ringCount"], 4)
        self.assertEqual(patch["spinSpeed"], -6.0)
        self.assertEqual(patch["removeParts"], ["core"])
        self.assertEqual(patch["addParts"][0]["position"], [8.0, 2.0, 3.0])

    def test_spoken_reply_is_under_twenty_words(self):
        clean = jarvis.validate_jarvis_result({
            "spokenReply": " ".join(["word"] * 30), "actions": [{"action": "reassemble"}],
        }, IDS)
        self.assertEqual(len(clean["spokenReply"].split()), 20)
        self.assertEqual(clean["actions"], [{"action": "reassemble"}])

    def test_too_many_actions_are_rejected(self):
        with self.assertRaises(hologram.HologramError):
            jarvis.validate_jarvis_result({"spokenReply": "x", "actions": [{"action": "reassemble"}] * 7}, IDS)

    def test_request_validation(self):
        self.assertEqual(jarvis.validate_request({}), "command must be non-empty text")
        self.assertIn("too long", jarvis.validate_request({"command": "x" * 300}))
        self.assertIn("sceneSummary", jarvis.validate_request({"command": "x", "sceneSummary": []}))
        self.assertEqual(jarvis.validate_request({"command": "explode", **CONTEXT}), "")
        self.assertEqual(jarvis.validate_tts_request({"text": ""}), "text must be non-empty")
        self.assertEqual(jarvis.validate_tts_request({"text": "hello"}), "")


class JarvisLocalTest(unittest.TestCase):
    def test_core_commands(self):
        self.assertEqual(jarvis.local_reply("JARVIS explode 60%")["actions"][0]["factor"], 0.6)
        self.assertEqual(jarvis.local_reply("load the turbofan")["actions"][0]["name"], "turbofan")
        self.assertEqual(jarvis.local_reply("show thermal stress")["actions"][0]["action"], "toggle_stress_test")
        self.assertEqual(jarvis.local_reply("isolate the core", CONTEXT)["actions"][0]["partId"], "core")
        self.assertEqual(jarvis.local_reply("make this amber", CONTEXT)["actions"][0]["patch"]["material"], "amber")
        self.assertEqual(jarvis.local_reply("undo that")["actions"][0]["action"], "undo")

    def test_unknown_command_is_a_safe_standby(self):
        result = jarvis.local_reply("tell me a joke")
        self.assertEqual(result["actions"], [])
        self.assertIn("Standing by", result["spokenReply"])


class JarvisAgentTest(unittest.TestCase):
    def test_groq_answer_is_validated_and_returns_meta(self):
        pool = pool_returning({
            "spokenReply": "Separating to sixty percent.",
            "actions": [{"action": "explode", "factor": 0.6}],
        })
        result = jarvis.generate_command({"command": "explode 60%", **CONTEXT}, pool=pool)
        self.assertEqual(result["source"], "groq")
        self.assertEqual(result["actions"][0]["factor"], 0.6)
        self.assertEqual(result["meta"]["keySlotsUsed"], ["server-1"])

    def test_malformed_model_answer_falls_back_to_local(self):
        pool = pool_returning({"spokenReply": "No.", "actions": [{"action": "launch_missiles"}]})
        result = jarvis.generate_command({"command": "explode 40%", **CONTEXT}, pool=pool)
        self.assertEqual(result["source"], "local")
        self.assertEqual(result["actions"][0]["action"], "explode")
        self.assertTrue(result["meta"]["degraded"])

    def test_no_keys_uses_local_without_a_network_call(self):
        result = jarvis.generate_command({"command": "load the gauntlet", **CONTEXT}, pool=groq_pool.GroqPool([]))
        self.assertEqual(result["source"], "local")
        self.assertEqual(result["actions"][0]["name"], "gauntlet")

    def test_status_payload_names_every_action(self):
        status = jarvis.status_payload()
        self.assertEqual(set(status["actions"]), set(jarvis.ACTIONS))
        self.assertIn("tts_model", status)

    def test_air3d_status_includes_jarvis(self):
        status = air3d.status_payload()
        self.assertIn("jarvis", status)
        self.assertIn("actions", status["jarvis"])


class JarvisEndpointTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), serve.Handler)
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()
        cls.url = f"http://127.0.0.1:{cls.server.server_address[1]}"

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()

    def post(self, path, payload):
        data = json.dumps(payload).encode()
        request = urllib.request.Request(
            self.url + path, data=data, headers={"Content-Type": "application/json"}, method="POST"
        )
        try:
            with urllib.request.urlopen(request, timeout=10) as response:
                return response.status, json.loads(response.read())
        except urllib.error.HTTPError as exc:
            return exc.code, json.loads(exc.read())

    def test_command_endpoint_answers_locally(self):
        status, body = self.post("/api/jarvis-command", {"command": "explode 55%", **CONTEXT})
        self.assertEqual(status, 200)
        self.assertIn(body["source"], ("local", "groq"))
        self.assertEqual(body["actions"][0]["factor"], 0.55)
        self.assertLessEqual(len(body["spokenReply"].split()), 20)

    def test_bad_body_is_a_400(self):
        status, body = self.post("/api/jarvis-command", {"command": ""})
        self.assertEqual(status, 400)
        self.assertIn("command", body["error"])

    def test_tts_without_keys_says_use_speech_synthesis(self):
        status, body = self.post("/api/jarvis-tts", {"text": "At your service."})
        self.assertIn(status, (200, 503))
        if status == 503:
            self.assertEqual(body["fallback"], "speechSynthesis")


if __name__ == "__main__":
    unittest.main()
