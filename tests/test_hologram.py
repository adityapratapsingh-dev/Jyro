"""Hologram schema, parallel agents, command router and endpoint tests."""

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

from lib import air3d, groq_pool, hologram  # noqa: E402

import serve  # noqa: E402

GOOD_PART = {
    "id": "core",
    "name": "Core",
    "geometry": {"type": "sphere", "params": {"radius": 0.5}},
    "position": [0, 0.2, 0],
    "role": "core",
    "explodeVector": [0, 1, 0],
    "telemetry": "core · 1 MW",
}


def blueprint(**overrides):
    data = {
        "title": "Reactor",
        "scale": 1,
        "summary": "A test reactor.",
        "voiceLine": "Reactor online.",
        "parts": [dict(GOOD_PART)],
    }
    data.update(overrides)
    return data


def vfx(**overrides):
    data = {
        "palette": {"primary": "#00f0ff", "secondary": "#0a3d4d", "accent": "#7ffcff"},
        "fresnelPower": 3.0,
        "fresnelIntensity": 1.2,
        "scanlineDensity": 30,
        "scanlineSpeed": 2.0,
        "flickerAmount": 0.1,
        "particleRingCount": 2,
        "bloomStrength": 0.7,
        "wireframeOpacity": 0.6,
    }
    data.update(overrides)
    return data


def reply(content):
    text = content if isinstance(content, str) else json.dumps(content)
    return {"choices": [{"message": {"content": text}}]}


class BlueprintSchemaTest(unittest.TestCase):
    def test_unknown_geometry_is_rejected_not_guessed(self):
        with self.assertRaises(hologram.HologramError):
            hologram.validate_blueprint({
                "parts": [{"id": "a", "geometry": {"type": "pyramid"}}]
            })
        clean = hologram.validate_blueprint({
            "parts": [
                {"id": "bad", "geometry": {"type": "pyramid"}},
                dict(GOOD_PART),
            ]
        })
        self.assertEqual([part["id"] for part in clean["parts"]], ["core"])

    def test_part_cap(self):
        parts = [dict(GOOD_PART, id=f"p{i}") for i in range(120)]
        clean = hologram.validate_blueprint({"parts": parts})
        self.assertEqual(len(clean["parts"]), hologram.MAX_PARTS)

    def test_numbers_are_clamped_and_defaults_filled(self):
        clean = hologram.validate_blueprint({
            "title": "x" * 200,
            "scale": 99,
            "parts": [dict(
                GOOD_PART,
                position=[999, -999, 999],
                scale=[0, 0, 0],
                explodeVector=[99, 0, -99],
                animation={"type": "spin", "axis": "q", "speed": 99},
            )],
        })
        part = clean["parts"][0]
        self.assertEqual(clean["scale"], 5.0)
        self.assertEqual(len(clean["title"]), 60)
        self.assertEqual(part["position"], [hologram.BOUND, -hologram.BOUND, hologram.BOUND])
        self.assertEqual(part["scale"], [0.05, 0.05, 0.05])
        self.assertEqual(part["explodeVector"], [8.0, 0.0, -8.0])
        self.assertEqual(part["animation"], {"type": "spin", "axis": "y", "speed": 4.0})

    def test_unknown_animation_and_role_fall_back(self):
        clean = hologram.validate_blueprint({
            "parts": [dict(GOOD_PART, role="nope", animation={"type": "wobble"})]
        })
        self.assertEqual(clean["parts"][0]["role"], "shell")
        self.assertIsNone(clean["parts"][0]["animation"])

    def test_duplicate_ids_and_bad_parents(self):
        clean = hologram.validate_blueprint({
            "parts": [
                dict(GOOD_PART),
                dict(GOOD_PART, name="Copy"),
                dict(GOOD_PART, id="child", parentId="missing"),
                dict(GOOD_PART, id="loop-a", parentId="loop-b"),
                dict(GOOD_PART, id="loop-b", parentId="loop-a"),
            ]
        })
        ids = [part["id"] for part in clean["parts"]]
        self.assertEqual(len(ids), len(set(ids)))
        self.assertIsNone(clean["parts"][2]["parentId"])
        self.assertTrue(
            clean["parts"][3]["parentId"] is None or clean["parts"][4]["parentId"] is None
        )

    def test_geometry_params_are_whitelisted(self):
        clean = hologram.validate_blueprint({
            "parts": [dict(GOOD_PART, geometry={
                "type": "torus",
                "params": {"radius": 99, "tube": 99, "evil": "rm -rf", "radialSegments": 999},
            })],
        })
        geometry = clean["parts"][0]["geometry"]
        self.assertEqual(geometry["type"], "torus")
        self.assertNotIn("evil", geometry["params"])
        self.assertEqual(geometry["params"]["radius"], 6.0)
        self.assertEqual(geometry["params"]["radialSegments"], 48)
        self.assertLessEqual(geometry["params"]["tube"], 6.0 * 0.9)

    def test_tube_keeps_three_dimensional_points(self):
        clean = hologram.validate_blueprint({
            "parts": [dict(GOOD_PART, geometry={
                "type": "tube", "params": {"points": [[0, 0, 0], [1, 2, 3]], "radius": 0.1},
            })],
        })
        self.assertEqual(clean["parts"][0]["geometry"]["params"]["points"], [[0, 0, 0], [1, 2, 3]])

    def test_empty_blueprint_raises(self):
        for raw in ({}, {"parts": []}, {"parts": "nope"}, "nope"):
            with self.subTest(raw=raw):
                with self.assertRaises(hologram.HologramError):
                    hologram.validate_blueprint(raw)


class VfxSchemaTest(unittest.TestCase):
    def test_defaults(self):
        clean = hologram.validate_vfx({})
        self.assertEqual(clean, hologram.VFX_DEFAULTS)

    def test_clamps_and_bad_colours(self):
        clean = hologram.validate_vfx({
            "palette": {"primary": "#GGGGGG", "secondary": "#abc", "accent": "red"},
            "fresnelPower": 99,
            "scanlineDensity": -4,
            "particleRingCount": 9,
            "wireframeOpacity": 2,
        })
        self.assertEqual(clean["palette"]["primary"], hologram.VFX_DEFAULTS["palette"]["primary"])
        self.assertEqual(clean["palette"]["secondary"], "#aabbcc")
        self.assertEqual(clean["fresnelPower"], 6.0)
        self.assertEqual(clean["scanlineDensity"], 0.0)
        self.assertEqual(clean["particleRingCount"], 4)
        self.assertEqual(clean["wireframeOpacity"], 1.0)

    def test_non_dict_is_defaulted(self):
        self.assertEqual(hologram.validate_vfx("nope"), hologram.VFX_DEFAULTS)


class CommandSchemaTest(unittest.TestCase):
    def test_explode_and_voice(self):
        action = hologram.validate_command(
            {"action": "explode", "value": 2, "voiceLine": "boom"}, ["core"]
        )
        self.assertEqual(action["action"], "explode")
        self.assertEqual(action["value"], 1.0)
        self.assertEqual(action["voiceLine"], "boom")

    def test_unknown_action(self):
        with self.assertRaises(hologram.HologramError):
            hologram.validate_command({"action": "selfdestruct"}, ["core"])

    def test_target_must_exist(self):
        with self.assertRaises(hologram.HologramError):
            hologram.validate_command(
                {"action": "isolate", "targetPartId": "ghost"}, ["core"]
            )
        action = hologram.validate_command(
            {"action": "isolate", "targetPartId": "core"}, ["core"]
        )
        self.assertEqual(action["targetPartId"], "core")

    def test_rotate_axis_and_palette(self):
        action = hologram.validate_command(
            {"action": "rotate", "value": {"axis": "z", "degrees": 720}}, ["core"]
        )
        self.assertEqual(action["value"], {"axis": "z", "degrees": 360.0})
        with self.assertRaises(hologram.HologramError):
            hologram.validate_command(
                {"action": "rotate", "value": {"axis": "q", "degrees": 5}}, ["core"]
            )
        self.assertEqual(
            hologram.validate_command({"action": "palette", "value": "#ABC"}, ["core"])["value"],
            "#aabbcc",
        )
        with self.assertRaises(hologram.HologramError):
            hologram.validate_command({"action": "palette", "value": "puce"}, ["core"])

    def test_boolean_actions(self):
        self.assertFalse(hologram.validate_command({"action": "telemetry", "value": "off"}, [])["value"])
        self.assertTrue(hologram.validate_command({"action": "bloom", "value": "on"}, [])["value"])


class LocalCommandParserTest(unittest.TestCase):
    def parse(self, text, ids=("core", "coil-1", "gimbal-x")):
        return hologram.parse_command(text, list(ids))

    def test_explode_percentages(self):
        self.assertEqual(self.parse("explode 60%")["value"], 0.6)
        self.assertEqual(self.parse("explode")["value"], 0.6)
        self.assertEqual(self.parse("explode 0.25")["value"], 0.25)

    def test_isolate_by_id_or_word(self):
        self.assertEqual(self.parse("isolate the core")["targetPartId"], "core")
        self.assertEqual(self.parse("isolate coil-1")["targetPartId"], "coil-1")
        self.assertEqual(self.parse("isolate")["targetPartId"], "all")

    def test_palette_slice_reset(self):
        self.assertEqual(self.parse("switch to amber")["value"], "amber")
        self.assertEqual(self.parse("slice top half")["value"], 0.5)
        self.assertEqual(self.parse("slice 30%")["value"], 0.3)
        self.assertEqual(self.parse("reset")["action"], "reset")
        self.assertEqual(self.parse("load the demo")["action"], "demo")

    def test_scale_and_rotate_are_not_percentages(self):
        self.assertEqual(self.parse("scale 1.5")["value"], 1.5)
        self.assertEqual(self.parse("rotate x 90")["value"], {"axis": "x", "degrees": 90.0})

    def test_unknown_is_none(self):
        self.assertIsNone(self.parse("make it sing"))
        self.assertIsNone(self.parse(""))


class LocalBlueprintTest(unittest.TestCase):
    def test_arc_core_is_valid_and_serialisable(self):
        clean = hologram.local_blueprint("arc core")
        self.assertGreaterEqual(len(clean["parts"]), 10)
        for part in clean["parts"]:
            self.assertIn(part["geometry"]["type"], hologram.GEOMETRY_TYPES)
        json.dumps(clean)


class AgentTest(unittest.TestCase):
    def setUp(self):
        self._models = (
            hologram.ARCHITECT_MODEL, hologram.FAST_MODEL, hologram.VISION_MODEL,
        )
        hologram.ARCHITECT_MODEL = "test/architect"
        hologram.FAST_MODEL = "test/fast"
        hologram.VISION_MODEL = ""

    def tearDown(self):
        (hologram.ARCHITECT_MODEL, hologram.FAST_MODEL, hologram.VISION_MODEL) = self._models

    def transport(self, architect, director, vision=None):
        calls = []
        counts = {"architect": 0, "vfx": 0, "vision": 0}
        lock = threading.Lock()

        def pick(value, name):
            with lock:
                counts[name] += 1
                index = counts[name]
            return value(index) if callable(value) else value

        def send(key, body, timeout):
            model = body["model"]
            with lock:
                calls.append((model, key))
            if model == "test/architect":
                value = pick(architect, "architect")
            elif model == "test/fast":
                value = pick(director, "vfx")
            elif model == "test/vision":
                value = pick(vision, "vision")
            else:
                raise AssertionError(f"unexpected model {model}")
            if isinstance(value, Exception):
                raise value
            return reply(value)

        return send, calls, counts

    def test_parallel_agents_use_distinct_slots(self):
        send, calls, _ = self.transport(blueprint(), vfx())
        pool = groq_pool.GroqPool(["k1", "k2"], transport=send)
        result = hologram.generate_hologram({"prompt": "a reactor"}, pool=pool)
        self.assertEqual(result["source"], "groq")
        self.assertEqual(result["blueprint"]["title"], "Reactor")
        self.assertEqual(result["vfx"]["fresnelPower"], 3.0)
        self.assertTrue(result["meta"]["usedParallel"])
        self.assertFalse(result["meta"]["degraded"])
        self.assertEqual(set(result["meta"]["keySlotsUsed"]), {"server-1", "server-2"})
        self.assertIsInstance(result["meta"]["latencyMs"], int)
        self.assertEqual(len(calls), 2)

    def test_invalid_json_gets_one_repair(self):
        send, _, counts = self.transport(
            lambda attempt: "not json" if attempt == 1 else blueprint(title="Repaired"),
            vfx(),
        )
        pool = groq_pool.GroqPool(["k1", "k2"], transport=send)
        result = hologram.generate_hologram({"prompt": "x"}, pool=pool)
        self.assertEqual(result["blueprint"]["title"], "Repaired")
        self.assertEqual(counts["architect"], 2)

    def test_missing_explode_vector_is_derived_from_position(self):
        raw = blueprint()
        raw["parts"][0]["position"] = [2, 0, 0]
        raw["parts"][0].pop("explodeVector", None)
        clean = hologram.validate_blueprint(raw)
        self.assertEqual(clean["parts"][0]["explodeVector"], [1.8, 0.0, 0.0])

    def test_invalid_schema_gets_one_repair(self):
        send, _, counts = self.transport(
            lambda attempt: {"title": "missing parts"} if attempt == 1 else blueprint(title="Fixed"),
            vfx(),
        )
        pool = groq_pool.GroqPool(["k1", "k2"], transport=send)
        result = hologram.generate_hologram({"prompt": "x"}, pool=pool)
        self.assertEqual(result["blueprint"]["title"], "Fixed")
        self.assertEqual(counts["architect"], 2)

    def test_two_invalid_answers_degrade_to_local(self):
        send, _, counts = self.transport("still not json", vfx())
        pool = groq_pool.GroqPool(["k1", "k2"], transport=send)
        result = hologram.generate_hologram({"prompt": "x"}, pool=pool)
        self.assertEqual(result["source"], "local")
        self.assertTrue(result["meta"]["degraded"])
        self.assertEqual(counts["architect"], 2)
        self.assertIn("architect", " ".join(result["meta"]["notes"]))

    def test_vfx_failure_keeps_the_blueprint(self):
        send, _, _ = self.transport(blueprint(), groq_pool.GroqHTTPError(400, "nope"))
        pool = groq_pool.GroqPool(["k1", "k2"], transport=send)
        result = hologram.generate_hologram({"prompt": "x"}, pool=pool)
        self.assertEqual(result["source"], "groq")
        self.assertEqual(result["vfx"], hologram.VFX_DEFAULTS)
        self.assertTrue(result["meta"]["degraded"])
        self.assertIn("vfx", " ".join(result["meta"]["notes"]))

    def test_no_keys_returns_the_local_arc_core(self):
        result = hologram.generate_hologram({"prompt": "arc core"}, pool=groq_pool.GroqPool([]))
        self.assertEqual(result["source"], "local")
        self.assertTrue(result["meta"]["degraded"])
        self.assertFalse(result["meta"]["usedParallel"])
        self.assertTrue(result["blueprint"]["parts"])

    def test_vision_brief_is_optional_and_graceful(self):
        hologram.VISION_MODEL = "test/vision"
        send, calls, counts = self.transport(blueprint(), vfx(), vision="a ring silhouette")
        pool = groq_pool.GroqPool(["k1", "k2"], transport=send)
        result = hologram.generate_hologram(
            {"prompt": "x", "sketchDataUrl": "data:image/png;base64,AAAA"}, pool=pool
        )
        self.assertEqual(counts["vision"], 1)
        self.assertFalse(result["meta"]["degraded"])

        send, _, counts = self.transport(
            blueprint(), vfx(), vision=groq_pool.GroqHTTPError(400, "no vision")
        )
        pool = groq_pool.GroqPool(["k1", "k2"], transport=send)
        result = hologram.generate_hologram(
            {"prompt": "x", "sketchDataUrl": "data:image/png;base64,AAAA"}, pool=pool
        )
        self.assertEqual(result["source"], "groq")
        self.assertFalse(result["meta"]["degraded"])
        self.assertIn("vision", " ".join(result["meta"]["notes"]))

    def test_keys_never_reach_the_payload(self):
        send, _, _ = self.transport(blueprint(), vfx())
        pool = groq_pool.GroqPool(["gsk_secret_one", "gsk_secret_two"], transport=send)
        body = json.dumps(hologram.generate_hologram({"prompt": "x"}, pool=pool))
        self.assertNotIn("gsk_secret_one", body)
        self.assertNotIn("gsk_secret_two", body)


class RouteCommandTest(unittest.TestCase):
    def setUp(self):
        self._models = (hologram.ARCHITECT_MODEL, hologram.FAST_MODEL)
        hologram.ARCHITECT_MODEL = "test/architect"
        hologram.FAST_MODEL = "test/fast"

    def tearDown(self):
        (hologram.ARCHITECT_MODEL, hologram.FAST_MODEL) = self._models

    def test_model_route_is_validated(self):
        def send(key, body, timeout):
            return reply({"action": "explode", "value": 0.25, "voiceLine": "quarter"})

        result = hologram.route_command(
            {"command": "explode", "partIds": ["core"]},
            pool=groq_pool.GroqPool(["k1"], transport=send),
        )
        self.assertEqual(result["action"], "explode")
        self.assertEqual(result["value"], 0.25)
        self.assertEqual(result["source"], "groq")

    def test_unknown_target_falls_back_to_the_parser(self):
        def send(key, body, timeout):
            return reply({"action": "isolate", "targetPartId": "ghost"})

        result = hologram.route_command(
            {"command": "isolate the core", "partIds": ["core"]},
            pool=groq_pool.GroqPool(["k1"], transport=send),
        )
        self.assertEqual(result["source"], "local")
        self.assertEqual(result["targetPartId"], "core")

    def test_transport_failure_falls_back(self):
        def send(key, body, timeout):
            raise groq_pool.GroqHTTPError(400, "nope")

        result = hologram.route_command(
            {"command": "switch to amber", "partIds": ["core"]},
            pool=groq_pool.GroqPool(["k1"], transport=send),
        )
        self.assertEqual(result["value"], "amber")
        self.assertEqual(result["source"], "local")

    def test_unmappable_command_raises(self):
        with self.assertRaises(hologram.HologramError):
            hologram.route_command(
                {"command": "make it sing", "partIds": []}, pool=groq_pool.GroqPool([])
            )


class RequestValidationTest(unittest.TestCase):
    def test_hologram_body(self):
        self.assertEqual(hologram.validate_hologram_request({"prompt": "a lamp"}), "")
        self.assertIn("JSON object", hologram.validate_hologram_request("nope"))
        self.assertIn("too long", hologram.validate_hologram_request({"prompt": "x" * 400}))
        self.assertIn("depth", hologram.validate_hologram_request({"depth": "deep"}))
        self.assertIn("sketchDataUrl", hologram.validate_hologram_request({"sketchDataUrl": "http://x"}))
        self.assertIn("too large", hologram.validate_hologram_request(
            {"sketchDataUrl": "data:image/png;base64," + "A" * (hologram.MAX_SKETCH_CHARS + 1)}
        ))
        self.assertEqual(
            hologram.validate_hologram_request({"sketchDataUrl": "data:image/png;base64,AAAA"}), ""
        )

    def test_command_body(self):
        self.assertEqual(hologram.validate_command_request({"command": "reset"}), "")
        self.assertIn("non-empty", hologram.validate_command_request({"command": ""}))
        self.assertIn("too long", hologram.validate_command_request({"command": "x" * 200}))
        self.assertIn("partIds", hologram.validate_command_request(
            {"command": "reset", "partIds": "core"}
        ))
        self.assertIn("partId", hologram.validate_command_request(
            {"command": "reset", "partIds": [1]}
        ))

    def test_voice_body(self):
        self.assertEqual(hologram.validate_voice_request({"text": "hello"}), "")
        self.assertIn("speech", hologram.validate_voice_request({}))
        self.assertIn("300", hologram.validate_voice_request({"text": "x" * 400}))
        self.assertIn("data URL", hologram.validate_voice_request({"audio": 5}))

    def test_voice_needs_a_key(self):
        with self.assertRaises(hologram.VoiceUnavailable):
            hologram.voice_payload({"text": "hello"}, pool=groq_pool.GroqPool([]))

    def test_status_never_exposes_keys(self):
        with mock.patch.dict(os.environ, {"GROQ_API_KEYS": "secret-one,secret-two"}):
            payload = hologram.status_payload()
        body = json.dumps(payload)
        self.assertEqual(payload["server_keys"], 2)
        self.assertNotIn("secret-one", body)
        self.assertNotIn("secret-two", body)
        for key in ("architect", "fast", "vision", "whisper", "tts"):
            self.assertIn(key, payload["models"])


class HologramServerTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.env = mock.patch.dict(os.environ, {"GROQ_API_KEYS": "", "GROQ_API_KEY": ""})
        cls.env.start()
        groq_pool.reset_pools()
        cls.limiters = (
            hologram.HOLOGRAM_LIMITER, hologram.COMMAND_LIMITER, hologram.VOICE_LIMITER,
        )
        hologram.HOLOGRAM_LIMITER = air3d.RateLimiter(50)
        hologram.COMMAND_LIMITER = air3d.RateLimiter(50)
        hologram.VOICE_LIMITER = air3d.RateLimiter(50)
        cls.httpd = ThreadingHTTPServer(("127.0.0.1", 0), serve.Handler)
        cls.thread = threading.Thread(target=cls.httpd.serve_forever, daemon=True)
        cls.thread.start()
        cls.base = f"http://127.0.0.1:{cls.httpd.server_address[1]}"

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()
        cls.httpd.server_close()
        (
            hologram.HOLOGRAM_LIMITER, hologram.COMMAND_LIMITER, hologram.VOICE_LIMITER,
        ) = cls.limiters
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

    def test_local_hologram_without_keys(self):
        status, headers, body = self.call(
            "/api/hologram", "POST", {"prompt": "a reactor"},
            {"Content-Type": "application/json"},
        )
        payload = json.loads(body)
        self.assertEqual(status, 200)
        self.assertIn("Content-Security-Policy", headers)
        self.assertTrue(payload["meta"]["degraded"])
        self.assertEqual(payload["source"], "local")
        self.assertTrue(payload["blueprint"]["parts"])
        self.assertNotIn(b"gsk_", body)

    def test_hologram_rejects_a_bad_sketch(self):
        status, _, body = self.call(
            "/api/hologram", "POST", {"sketchDataUrl": "not-a-data-url"}
        )
        self.assertEqual(status, 400)
        self.assertIn("sketchDataUrl", json.loads(body)["error"])

    def test_hologram_get_is_405(self):
        status, headers, _ = self.call("/api/hologram")
        self.assertEqual(status, 405)
        self.assertEqual(headers["Allow"], "POST")

    def test_command_route_without_keys(self):
        status, _, body = self.call(
            "/api/command", "POST", {"command": "explode 60%", "partIds": ["core"]}
        )
        payload = json.loads(body)
        self.assertEqual(status, 200)
        self.assertEqual(payload["action"], "explode")
        self.assertEqual(payload["value"], 0.6)
        self.assertEqual(payload["source"], "local")

    def test_command_unmappable_is_422(self):
        status, _, body = self.call(
            "/api/command", "POST", {"command": "make it sing", "partIds": []}
        )
        self.assertEqual(status, 422)
        self.assertIn("could not map", json.loads(body)["error"])

    def test_voice_without_keys_is_guarded(self):
        status, _, body = self.call("/api/voice", "POST", {"text": "hello"})
        self.assertEqual(status, 503)
        self.assertEqual(json.loads(body)["fallback"], "speechSynthesis")

    def test_compiler_is_served_as_javascript(self):
        status, headers, body = self.call("/compiler.js")
        self.assertEqual(status, 200)
        ctype = next((v for k, v in headers.items() if k.lower() == "content-type"), "")
        self.assertIn("javascript", ctype)
        self.assertIn(b"compileBlueprint", body)

    def test_status_reports_hologram_models_without_keys(self):
        status, _, body = self.call("/api/status")
        payload = json.loads(body)
        self.assertEqual(status, 200)
        self.assertIn("hologram", payload)
        self.assertEqual(payload["server_keys"], 0)
        self.assertIn("architect", payload["hologram"]["models"])
        self.assertNotIn("gsk_", body.decode())

    def test_hologram_rate_limit(self):
        original = hologram.HOLOGRAM_LIMITER
        hologram.HOLOGRAM_LIMITER = air3d.RateLimiter(1)
        try:
            body = {"prompt": "a lamp"}
            self.assertEqual(self.call("/api/hologram", "POST", body)[0], 200)
            status, headers, payload = self.call("/api/hologram", "POST", body)
            self.assertEqual(status, 429)
            self.assertIn("Retry-After", headers)
            self.assertIn("too many holograms", json.loads(payload)["error"])
        finally:
            hologram.HOLOGRAM_LIMITER = original


class CompilerSourceTest(unittest.TestCase):
    """The compiler must stay data-driven: no eval, no generated JavaScript."""

    @classmethod
    def setUpClass(cls):
        cls.source = (ROOT / "static" / "compiler.js").read_text()
        cls.app = (ROOT / "static" / "app.js").read_text()
        cls.html = (ROOT / "static" / "index.html").read_text()
        cls.config = json.loads((ROOT / "vercel.json").read_text())

    def test_no_code_execution_primitives(self):
        for needle in ("eval(", "new Function", "innerHTML", "document.write"):
            with self.subTest(needle=needle):
                self.assertNotIn(needle, self.source)

    def test_every_geometry_type_has_a_factory(self):
        for geometry in (
            "box", "sphere", "cylinder", "cone", "torus",
            "octahedron", "icosahedron", "ring", "tube", "lathe",
        ):
            with self.subTest(geometry=geometry):
                self.assertIn(f'case "{geometry}"', self.source)

    def test_part_cap_and_demo(self):
        self.assertIn("MAX_PARTS = 48", self.source)
        self.assertIn("DEMO_BLUEPRINT", self.source)
        self.assertIn("Arc Core", self.source)

    def test_particle_rings_follow_the_vfx_count(self):
        self.assertIn("particleRingCount", self.source)
        self.assertIn("particleRings", self.source)

    def test_app_imports_the_compiler(self):
        self.assertIn('from "./compiler.js"', self.app)

    def test_shell_has_the_new_controls(self):
        for control in (
            "explode-input", "explode-val", "opt-slice", "slice-input", "slice-val",
            "opt-telemetry", "btn-holo-demo", "cmd-input", "btn-command",
        ):
            with self.subTest(control=control):
                self.assertIn(f'id="{control}"', self.html)

    def test_vercel_rewrites_the_compiler(self):
        rewrites = {rule["source"]: rule["destination"] for rule in self.config["rewrites"]}
        self.assertEqual(rewrites.get("/compiler.js"), "/static/compiler.js")
        for rule in self.config["rewrites"]:
            with self.subTest(destination=rule["destination"]):
                self.assertTrue((ROOT / rule["destination"].lstrip("/")).is_file())

    def test_compiler_is_cached_and_revalidated(self):
        sources = " ".join(rule["source"] for rule in self.config["headers"])
        self.assertIn("compiler.js", sources)

    def test_csp_allows_same_origin_api(self):
        policy = " ".join(
            header["value"] for rule in self.config["headers"]
            for header in rule["headers"] if header["key"] == "Content-Security-Policy"
        )
        self.assertIn("connect-src 'self'", policy)
        self.assertIn("media-src 'self' blob:", policy)


if __name__ == "__main__":
    unittest.main()
