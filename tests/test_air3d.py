"""Air3D test suite: python3 -m unittest discover -s tests -v"""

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

from lib import air3d, http_util  # noqa: E402

import serve  # noqa: E402


class SpecTest(unittest.TestCase):
    def test_empty_spec_gets_defaults(self):
        spec = air3d.normalize_spec({})
        self.assertEqual(spec["objects"], [])
        self.assertEqual(spec["animation"]["type"], "spin")
        self.assertEqual(len(spec["palette"]), 4)
        self.assertTrue(spec["title"])

    def test_unknown_shape_and_material_fall_back(self):
        spec = air3d.normalize_spec(
            {"objects": [{"shape": "pyramid", "material": "unobtainium"}]}
        )
        self.assertEqual(spec["objects"][0]["shape"], "box")
        self.assertEqual(spec["objects"][0]["material"], "")

    def test_numbers_are_clamped(self):
        spec = air3d.normalize_spec(
            {"objects": [{"shape": "sphere", "pos": [99, -99, 99], "scale": [0, 0, 0]}]}
        )
        self.assertEqual(spec["objects"], [])  # a zero scale is dropped, not drawn
        spec = air3d.normalize_spec(
            {"objects": [{"shape": "sphere", "pos": [99, -99, 99], "metalness": 9}]}
        )
        obj = spec["objects"][0]
        self.assertEqual(obj["pos"], [air3d.BOUND, -air3d.BOUND, air3d.BOUND])
        self.assertEqual(obj["metalness"], 1.0)

    def test_colors_are_hex_or_default(self):
        spec = air3d.normalize_spec(
            {"palette": ["#abc", "notacolor"], "objects": [{"shape": "box", "color": "#GGGGGG"}]}
        )
        self.assertEqual(spec["palette"], ["#aabbcc", "#7df9ff"])
        self.assertEqual(spec["objects"][0]["color"], "#7df9ff")

    def test_stroke_needs_two_points(self):
        spec = air3d.normalize_spec(
            {"objects": [{"shape": "stroke", "points": [[0, 0, 0]]}]}
        )
        self.assertEqual(spec["objects"], [])

    def test_object_cap(self):
        spec = air3d.normalize_spec({"objects": [{"shape": "box"}] * 200})
        self.assertEqual(len(spec["objects"]), air3d.MAX_OBJECTS)


class StrokeTest(unittest.TestCase):
    def test_limits(self):
        stroke = [[0, 0, 0]] * 900
        strokes = air3d.parse_strokes([stroke] * 40)
        self.assertLessEqual(len(strokes), air3d.LIMITS["strokes"])
        self.assertLessEqual(len(strokes[0]), air3d.LIMITS["points_per_stroke"])

    def test_garbage_is_dropped(self):
        self.assertEqual(air3d.parse_strokes("nope"), [])
        self.assertEqual(air3d.parse_strokes([["x"], [[0, 0]], [[0, 0, 0]]]), [])

    def test_values_are_bounded(self):
        strokes = air3d.parse_strokes([[[1e9, -1e9, 0], [0, 0, 0]]])
        self.assertEqual(strokes[0][0], [air3d.BOUND, -air3d.BOUND, 0])


class ValidateTest(unittest.TestCase):
    def test_accepts_good_body(self):
        self.assertEqual(air3d.validate_request({"strokes": [[[0, 0, 0], [1, 1, 1]]], "prompt": "a lamp"}), "")

    def test_rejects_bad_shapes(self):
        cases = [
            ("not a dict", "body must be a JSON object"),
            ({"strokes": "nope"}, "strokes must be a list"),
            ({"strokes": ["x"]}, "stroke 0 must be a list of points"),
            ({"strokes": [[[0, 0]]]}, "stroke 0 has a point without x, y and z"),
            ({"strokes": [[[0, 0, "z"]]]}, "stroke 0 has a point that is not numeric"),
            ({"prompt": 12}, "prompt must be text"),
            ({"prompt": "x" * 400}, "prompt is too long (max 300 characters)"),
            ({"aspect": "wide"}, "aspect must be a number"),
        ]
        for body, expected in cases:
            with self.subTest(body=body):
                self.assertEqual(air3d.validate_request(body), expected)

    def test_stroke_cap_is_reported(self):
        body = {"strokes": [[[0, 0, 0], [1, 1, 1]]] * (air3d.LIMITS["strokes"] + 1)}
        self.assertIn("too many strokes", air3d.validate_request(body))


class LocalSpecTest(unittest.TestCase):
    def test_two_strokes_make_a_scene(self):
        strokes = [[[0, 0, 0], [1, 1, 0], [2, 0, 0]], [[0, 0, 1], [0, 1, 1]]]
        spec = air3d.local_spec(strokes, "a vase")
        self.assertTrue(spec["objects"])
        for obj in spec["objects"]:
            self.assertIn(obj["shape"], air3d.SHAPES)
            self.assertRegex(obj["color"], r"^#[0-9a-f]{6}$")
        json.dumps(spec)  # must stay serialisable

    def test_no_strokes_still_answers(self):
        spec = air3d.local_spec([], "")
        self.assertTrue(spec["objects"])


class RateLimitTest(unittest.TestCase):
    def test_window(self):
        limiter = air3d.RateLimiter(limit=2, window=60)
        self.assertTrue(limiter.allow("a")[0])
        self.assertTrue(limiter.allow("a")[0])
        allowed, retry = limiter.allow("a")
        self.assertFalse(allowed)
        self.assertGreater(retry, 0)
        self.assertTrue(limiter.allow("b")[0])  # one client cannot starve another

    def test_window_expires(self):
        limiter = air3d.RateLimiter(limit=1, window=0.05)
        self.assertTrue(limiter.allow("a")[0])
        self.assertFalse(limiter.allow("a")[0])
        threading.Event().wait(0.08)
        self.assertTrue(limiter.allow("a")[0])


class ModelChoiceTest(unittest.TestCase):
    def setUp(self):
        self._list = air3d._list_models
        self._seen = dict(air3d._MODELS_SEEN)
        self._dead = dict(air3d._MODEL_DEAD)
        air3d._MODELS_SEEN.clear()
        air3d._MODEL_DEAD.clear()

    def tearDown(self):
        air3d._list_models = self._list
        air3d._MODELS_SEEN.clear()
        air3d._MODELS_SEEN.update(self._seen)
        air3d._MODEL_DEAD.clear()
        air3d._MODEL_DEAD.update(self._dead)

    def test_preference_beats_alphabet(self):
        air3d._list_models = lambda key: ["llama-3.1-8b-instant", "openai/gpt-oss-20b", "z-model"]
        order = air3d.candidate_models("key-1")
        self.assertEqual(order[0], "openai/gpt-oss-20b")
        self.assertEqual(order[-1], "z-model")

    def test_dead_models_are_skipped(self):
        air3d._list_models = lambda key: ["openai/gpt-oss-120b", "openai/gpt-oss-20b"]
        kid = air3d._key_id("key-2")
        air3d._MODEL_DEAD[kid] = {"openai/gpt-oss-120b"}
        self.assertNotIn("openai/gpt-oss-120b", air3d.candidate_models("key-2"))

    def test_dead_memory_is_per_key(self):
        air3d._list_models = lambda key: ["openai/gpt-oss-120b"]
        air3d._MODEL_DEAD[air3d._key_id("key-3")] = {"openai/gpt-oss-120b"}
        self.assertEqual(air3d.candidate_models("key-4"), ["openai/gpt-oss-120b"])


class PayloadTest(unittest.TestCase):
    def test_status_reports_limits(self):
        status = air3d.status_payload()
        self.assertTrue(status["ok"])
        self.assertEqual(status["version"], air3d.VERSION)
        self.assertEqual(status["limits"]["strokes"], air3d.LIMITS["strokes"])

    def test_local_generation_without_key(self):
        body = air3d.generate_payload({"strokes": [[[0, 0, 0], [1, 1, 1]]], "prompt": "a tower"})
        self.assertEqual(body["source"], "local")
        self.assertIn("spec", body)
        self.assertGreater(body["spec"]["objects"][0].get("id", 0) + 1, 0)


class ServerTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.httpd = ThreadingHTTPServer(("127.0.0.1", 0), serve.Handler)
        cls.thread = threading.Thread(target=cls.httpd.serve_forever, daemon=True)
        cls.thread.start()
        cls.base = f"http://127.0.0.1:{cls.httpd.server_address[1]}"

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()
        cls.httpd.server_close()

    def call(self, path, method="GET", body=None, headers=None):
        data = None if body is None else (body if isinstance(body, bytes) else json.dumps(body).encode())
        req = urllib.request.Request(self.base + path, data=data, method=method, headers=headers or {})
        try:
            with urllib.request.urlopen(req, timeout=20) as res:
                return res.status, dict(res.headers), res.read()
        except urllib.error.HTTPError as err:
            return err.code, dict(err.headers), err.read()

    def test_page_has_security_headers(self):
        status, headers, body = self.call("/")
        self.assertEqual(status, 200)
        self.assertIn(b"Air3D", body)
        self.assertIn("Content-Security-Policy", headers)
        self.assertIn("frame-ancestors 'none'", headers["Content-Security-Policy"])
        self.assertEqual(headers["X-Content-Type-Options"], "nosniff")
        self.assertEqual(headers["X-Frame-Options"], "DENY")

    def test_health(self):
        status, _, body = self.call("/healthz")
        self.assertEqual(status, 200)
        self.assertTrue(json.loads(body)["ok"])

    def test_status(self):
        status, headers, body = self.call("/api/status")
        self.assertEqual(status, 200)
        self.assertEqual(headers["Cache-Control"], "no-store")
        self.assertIn("limits", json.loads(body))

    def test_generate_local(self):
        status, _, body = self.call(
            "/api/generate",
            "POST",
            {"strokes": [[[0, 0, 0], [1, 1, 1]]], "prompt": "a lantern"},
            {"Content-Type": "application/json"},
        )
        payload = json.loads(body)
        self.assertEqual(status, 200)
        self.assertEqual(payload["source"], "local")
        self.assertTrue(payload["spec"]["objects"])

    def test_generate_rejects_bad_input(self):
        status, _, body = self.call("/api/generate", "POST", {"strokes": "nope"})
        self.assertEqual(status, 400)
        self.assertIn("strokes", json.loads(body)["error"])

    def test_generate_rejects_bad_json(self):
        status, _, body = self.call("/api/generate", "POST", b"{nope")
        self.assertEqual(status, 400)
        self.assertIn("JSON", json.loads(body)["error"])

    def test_generate_rejects_huge_body(self):
        status, _, body = self.call("/api/generate", "POST", b"x" * (air3d.MAX_BODY + 10))
        self.assertEqual(status, 413)

    def test_unknown_api_is_json_404(self):
        status, _, body = self.call("/api/nope")
        self.assertEqual(status, 404)
        self.assertEqual(json.loads(body)["error"], "no such endpoint")

    def test_wrong_method(self):
        status, headers, body = self.call("/api/generate", "PUT", b"{}")
        self.assertEqual(status, 405)
        self.assertEqual(headers["Allow"], "GET, HEAD, POST")

    def test_rate_limit(self):
        original = air3d.LIMITER
        air3d.LIMITER = air3d.RateLimiter(limit=2)
        try:
            body = {"strokes": [[[0, 0, 0], [1, 1, 1]]]}
            self.assertEqual(self.call("/api/generate", "POST", body)[0], 200)
            self.assertEqual(self.call("/api/generate", "POST", body)[0], 200)
            status, headers, payload = self.call("/api/generate", "POST", body)
            self.assertEqual(status, 429)
            self.assertIn("Retry-After", headers)
            self.assertIn("too many requests", json.loads(payload)["error"])
        finally:
            air3d.LIMITER = original

    def test_static_assets(self):
        for path in ("/app.js", "/styles.css", "/icon.svg", "/manifest.webmanifest",
                     "/holo-utils.js", "/hologram.js", "/compositor.js"):
            with self.subTest(path=path):
                status, headers, _ = self.call(path)
                self.assertEqual(status, 200)
                self.assertIn("Content-Security-Policy", headers)

    def test_modules_are_javascript(self):
        for path in ("/holo-utils.js", "/hologram.js", "/compositor.js"):
            with self.subTest(path=path):
                status, headers, body = self.call(path)
                self.assertEqual(status, 200)
                ctype = next((v for k, v in headers.items() if k.lower() == "content-type"), "")
                self.assertIn("javascript", ctype)
                self.assertTrue(body.strip())


class HeaderTest(unittest.TestCase):
    def test_policy_closes_the_page(self):
        policy = http_util.CONTENT_SECURITY_POLICY
        for directive in ("frame-ancestors 'none'", "object-src 'none'", "base-uri 'none'"):
            self.assertIn(directive, policy)

    def test_policy_allows_the_cdns_in_use(self):
        policy = http_util.CONTENT_SECURITY_POLICY
        for origin in ("https://cdn.jsdelivr.net", "https://storage.googleapis.com", "https://fonts.gstatic.com"):
            self.assertIn(origin, policy)


class DeployTest(unittest.TestCase):
    """vercel.json has to serve exactly what the shell asks for, or production
    404s on a file that works locally."""

    @classmethod
    def setUpClass(cls):
        cls.config = json.loads((ROOT / "vercel.json").read_text())
        cls.html = (ROOT / "static" / "index.html").read_text()
        cls.app = (ROOT / "static" / "app.js").read_text()

    def test_every_module_has_a_rewrite(self):
        sources = {rule["source"] for rule in self.config["rewrites"]}
        for name in ("app.js", "holo-utils.js", "hologram.js", "compositor.js"):
            with self.subTest(name=name):
                self.assertIn(f"/{name}", sources)

    def test_rewrite_targets_exist(self):
        for rule in self.config["rewrites"]:
            with self.subTest(destination=rule["destination"]):
                self.assertTrue((ROOT / rule["destination"].lstrip("/")).is_file())

    def test_modules_are_cached_but_revalidated(self):
        sources = " ".join(rule["source"] for rule in self.config["headers"])
        for name in ("hologram.js", "compositor.js", "holo-utils.js"):
            with self.subTest(name=name):
                self.assertIn(name, sources)

    def test_shell_wires_the_hologram_and_feed_controls(self):
        self.assertIn('src="/app.js"', self.html)
        for control in ("opt-holo", "opt-holo-tint", "opt-bloom", "perf-note",
                        "btn-feed", "btn-record", "feed-preview", "opt-feed-size", "opt-feed-fps"):
            with self.subTest(control=control):
                self.assertIn(f'id="{control}"', self.html)

    def test_app_imports_the_modules(self):
        for module in ("./hologram.js", "./compositor.js", "./holo-utils.js"):
            with self.subTest(module=module):
                self.assertIn(f'from "{module}"', self.app)

    def test_composite_draws_after_the_render(self):
        """The camera layer is only current if the composite copies the WebGL
        canvas after it has been painted this frame."""
        render = self.app.index("renderScene();")
        draw = self.app.index("feed.compositor.draw(")
        self.assertLess(render, draw)

    def test_policy_allows_a_canvas_stream(self):
        policy = http_util.CONTENT_SECURITY_POLICY
        self.assertIn("blob:", policy)
        self.assertIn("media-src", policy)


if __name__ == "__main__":
    unittest.main()
