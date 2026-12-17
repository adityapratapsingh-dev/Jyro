#!/usr/bin/env python3
"""Air3D - draw in the air with your finger, get a 3D model back.

Serves the static front-end and proxies one call to Groq's OpenAI-compatible
chat API, turning hand-tracked strokes into a JSON scene description.
Falls back to a deterministic local extruder when no Groq key is available.
"""

from __future__ import annotations

import json
import math
import os
import time
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib import error as urlerr
from urllib import request as urlreq

ROOT = Path(__file__).resolve().parent
STATIC = ROOT / "static"
PORT = int(os.environ.get("PORT", "12000"))
GROQ_BASE = os.environ.get("GROQ_BASE_URL", "https://api.groq.com/openai/v1")
GROQ_URL = GROQ_BASE.rstrip("/") + "/chat/completions"
MODEL = os.environ.get("GROQ_MODEL", "llama-3.3-70b-versatile")
MAX_BODY = 4 * 1024 * 1024

SHAPES = {
    "box", "sphere", "cylinder", "cone", "torus", "capsule", "icosahedron",
    "dodecahedron", "octahedron", "tetrahedron", "ring", "stroke",
}
ANIMATIONS = {"spin", "bob", "pulse", "float", "none"}
MATERIALS = {
    "metal", "chrome", "glass", "ceramic", "plastic", "matte", "neon",
    "stone", "hologram", "velvet",
}
MAX_OBJECTS = 48
MAX_STROKE_POINTS = 200
BOUND = 6.0


# --------------------------------------------------------------------------
# spec sanitising
# --------------------------------------------------------------------------

def _num(value, default=0.0, lo=None, hi=None):
    try:
        out = float(value)
    except (TypeError, ValueError):
        return default
    if not math.isfinite(out):
        return default
    if lo is not None:
        out = max(lo, out)
    if hi is not None:
        out = min(hi, out)
    return out


def _vec(value, default, lo=None, hi=None, size=3):
    if not isinstance(value, (list, tuple)):
        return list(default)
    out = []
    for i in range(size):
        fallback = default[i] if i < len(default) else 0.0
        out.append(_num(value[i], fallback, lo, hi) if i < len(value) else fallback)
    return out


def _hex(value, default="#7df9ff"):
    if not isinstance(value, str):
        return default
    raw = value.strip().lstrip("#")
    if len(raw) == 3:
        raw = "".join(c * 2 for c in raw)
    if len(raw) != 6 or any(c not in "0123456789abcdefABCDEF" for c in raw):
        return default
    return "#" + raw.lower()


def normalize_spec(raw: dict, fallback_title: str = "Untitled form") -> dict:
    """Whitelist, clamp and default everything the model hands back."""
    if not isinstance(raw, dict):
        raw = {}

    objects_in = raw.get("objects")
    if not isinstance(objects_in, list):
        objects_in = []

    objects = []
    for item in objects_in[:MAX_OBJECTS]:
        if not isinstance(item, dict):
            continue
        shape = str(item.get("shape", "")).strip().lower()
        if shape not in SHAPES:
            shape = "box"
        obj = {
            "shape": shape,
            "pos": _vec(item.get("pos"), [0, 0, 0], -BOUND, BOUND),
            "rot": _vec(item.get("rot"), [0, 0, 0], -math.tau * 2, math.tau * 2),
            "scale": _vec(item.get("scale"), [1, 1, 1], 0.01, 8.0),
            "color": _hex(item.get("color")),
            "metalness": _num(item.get("metalness"), 0.35, 0, 1),
            "roughness": _num(item.get("roughness"), 0.35, 0, 1),
            "emissive": _hex(item.get("emissive"), "#000000"),
            "emissiveIntensity": _num(item.get("emissiveIntensity"), 0.0, 0, 3),
            "opacity": _num(item.get("opacity"), 1.0, 0.05, 1),
            "material": str(item.get("material", "")).strip().lower(),
        }
        if obj["material"] not in MATERIALS:
            obj["material"] = ""
        if shape == "stroke":
            pts = item.get("points")
            clean = []
            if isinstance(pts, list):
                for p in pts[:MAX_STROKE_POINTS]:
                    if isinstance(p, (list, tuple)) and len(p) >= 3:
                        clean.append([_num(p[0], 0, -BOUND, BOUND),
                                      _num(p[1], 0, -BOUND, BOUND),
                                      _num(p[2], 0, -BOUND, BOUND)])
            if len(clean) < 2:
                continue
            obj["points"] = clean
            obj["radius"] = _num(item.get("radius"), 0.06, 0.005, 0.6)
        elif min(obj["scale"]) < 0.02:
            continue  # a sliver like this only wrecks the framing
        objects.append(obj)

    palette = raw.get("palette")
    if not isinstance(palette, list) or not palette:
        palette = ["#7df9ff", "#ff4ecd", "#ffe66d", "#8affc1"]
    palette = [_hex(c, "#7df9ff") for c in palette[:6]]

    animation = raw.get("animation")
    if isinstance(animation, str):
        animation = {"type": animation}
    if not isinstance(animation, dict):
        animation = {}
    anim_type = str(animation.get("type", "spin")).lower()
    if anim_type not in ANIMATIONS:
        anim_type = "spin"

    return {
        "title": str(raw.get("title") or fallback_title)[:80],
        "description": str(raw.get("description") or "")[:400],
        "palette": palette,
        "objects": objects,
        "animation": {
            "type": anim_type,
            "speed": _num(animation.get("speed"), 1.0, 0.05, 4.0),
        },
    }


# --------------------------------------------------------------------------
# local fallback generator (no API key required)
# --------------------------------------------------------------------------

PALETTES = [
    ["#7df9ff", "#ff4ecd", "#ffe66d", "#8affc1"],
    ["#ffd166", "#ff7b54", "#ef476f", "#f8f9fa"],
    ["#9b5de5", "#00f5d4", "#00bbf9", "#fee440"],
    ["#a8ff78", "#78ffd6", "#2af598", "#009efd"],
]


def _dist(a, b):
    return math.dist(a[:3], b[:3])


def _perimeter(pts):
    return sum(_dist(pts[i], pts[i + 1]) for i in range(len(pts) - 1))


def local_spec(strokes, prompt: str = "") -> dict:
    """Extrude the sketch into glowing tubes and dress it with primitives."""
    seed = 0
    for stroke in strokes:
        for p in stroke:
            seed = (seed * 131 + int((p[0] * 977 + p[1] * 613 + p[2] * 419) * 100)) % 1_000_003
    palette = PALETTES[seed % len(PALETTES)]

    flat = [p for s in strokes for p in s]
    if flat:
        cx = sum(p[0] for p in flat) / len(flat)
        cy = sum(p[1] for p in flat) / len(flat)
        min_y = min(p[1] for p in flat)
        width = max(p[0] for p in flat) - min(p[0] for p in flat)
        height = max(p[1] for p in flat) - min(p[1] for p in flat)
    else:
        cx, cy, min_y, width, height = 0.0, 0.6, -1.0, 4.0, 3.0

    span = max(width, height, 0.5)
    objects = []

    for i, stroke in enumerate(strokes[:14]):
        if len(stroke) < 2:
            continue
        perimeter = _perimeter(stroke)
        closed = _dist(stroke[0], stroke[-1]) < 0.18 * max(perimeter, 0.001)
        radius = max(0.03, min(0.11, span * 0.016))
        objects.append({
            "shape": "stroke",
            "points": [[round(v, 3) for v in p[:3]] for p in stroke[:MAX_STROKE_POINTS]],
            "radius": radius,
            "pos": [0, 0, 0],
            "rot": [0, 0, 0],
            "scale": [1, 1, 1],
            "color": palette[i % len(palette)],
            "metalness": 0.6,
            "roughness": 0.25,
            "emissive": palette[i % len(palette)],
            "emissiveIntensity": 0.9,
            "opacity": 1.0,
            "material": "neon",
        })
        if closed and perimeter > span * 1.4:
            objects.append({
                "shape": "ring",
                "pos": [round(cx, 3), round(cy, 3), -1.2],
                "rot": [0, 0, 0],
                "scale": [span * 0.75, span * 0.75, 1],
                "color": palette[(i + 1) % len(palette)],
                "metalness": 0.3,
                "roughness": 0.4,
                "emissive": palette[(i + 1) % len(palette)],
                "emissiveIntensity": 0.9,
                "opacity": 0.35,
                "material": "neon",
            })

    base_y = min_y - span * 0.28
    objects.append({
        "shape": "cylinder",
        "pos": [round(cx, 3), round(base_y, 3), 0],
        "rot": [0, 0, 0],
        "scale": [span * 0.42, 0.16, span * 0.42],
        "color": "#101820",
        "metalness": 0.4,
        "roughness": 0.4,
        "emissive": palette[0],
        "emissiveIntensity": 0.1,
        "opacity": 1.0,
        "material": "stone",
    })
    objects.append({
        "shape": "torus",
        "pos": [round(cx, 3), round(base_y + 0.02, 3), 0],
        "rot": [math.pi / 2, 0, 0],
        "scale": [span * 0.44, span * 0.44, span * 0.44],
        "color": palette[0],
        "metalness": 0.5,
        "roughness": 0.25,
        "emissive": palette[0],
        "emissiveIntensity": 0.3,
        "opacity": 1.0,
        "material": "metal",
    })

    accents = ["glass", "chrome", "hologram"]
    for i in range(3):
        angle = (i / 3) * math.tau + 0.6
        objects.append({
            "shape": "icosahedron",
            "pos": [round(cx + math.cos(angle) * span * 0.75, 3),
                    round(cy + math.sin(angle) * span * 0.5, 3),
                    round(-0.9 - i * 0.25, 3)],
            "rot": [0.4 * i, 0.7 * i, 0],
            "scale": [0.3, 0.3, 0.3],
            "color": palette[(i + 2) % len(palette)],
            "metalness": 0.5,
            "roughness": 0.3,
            "emissive": palette[(i + 2) % len(palette)],
            "emissiveIntensity": 1.8,
            "opacity": 1.0,
            "material": accents[i % len(accents)],
        })

    return normalize_spec({
        "title": (prompt.strip()[:40] or "Extruded sketch"),
        "description": "Local mode: your strokes, extruded into a glowing wireframe "
                       "and mounted on a plinth. Add a Groq key for AI interpretation.",
        "palette": palette,
        "objects": objects,
        "animation": {"type": "spin", "speed": 0.6},
    })


# --------------------------------------------------------------------------
# Groq
# --------------------------------------------------------------------------

SYSTEM_PROMPT = """You are AIR3D, a 3D form designer. A user drew with their fingertip in
mid-air, tracked by a webcam. You receive those polylines as 3D points plus a
short text hint, and you return ONE JSON object that rebuilds the drawing as a
stylised 3D model.

Coordinate space: metres-ish units, x right, y up, z toward the viewer, origin
at the centre of the drawing frame, visible frame ~8 units tall. Stay within
+/-4 units on every axis.

Response schema (JSON only, no prose):
{
  "title": "2-4 word name",
  "description": "one sentence about what it is",
  "palette": ["#rrggbb", ...],
  "objects": [
    {
      "shape": "box|sphere|cylinder|cone|torus|capsule|icosahedron|dodecahedron|octahedron|tetrahedron|ring|stroke",
      "pos": [x, y, z],
      "rot": [rx, ry, rz],          // radians
      "scale": [sx, sy, sz],        // unit-ish base geometry, so scale = size
      "color": "#rrggbb",
      "metalness": 0.0-1.0,
      "roughness": 0.0-1.0,
      "emissive": "#rrggbb",
      "emissiveIntensity": 0.0-3.0,
      "opacity": 0.05-1.0,
      "material": "metal|chrome|glass|ceramic|plastic|matte|neon|stone|hologram|velvet"
    }
  ],
  "animation": {"type": "spin|bob|pulse|float|none", "speed": 0.1-3}
}

Rules:
- 6 to 32 objects. Every object needs shape, pos and scale; fill the rest sensibly.
- Recognise the sketch: a house gets walls and a roof, a face gets eyes, a spiral
  gets a helix. If it is abstract, build a balanced sculpture that echoes it.
- Use "stroke" objects ({"shape":"stroke","points":[[x,y,z],...],"radius":0.05})
  to trace the user's own lines when fidelity matters. You may reuse the given
  points verbatim.
- Build volume around the sketch, do not just flatten it: offset parts in z.
- Use a deliberate 3-5 colour palette and a MIX of materials: metal or chrome for
  structure, glass or hologram for highlights, ceramic or plastic for body, stone
  for the base, neon for accents. Vary them, do not paint everything the same.
- Keep it elegant, not a pile of random cubes.
- If the sketch is empty, invent something from the text hint.
Return the JSON object only."""


def _resample(points, limit):
    if len(points) <= limit:
        return points
    step = (len(points) - 1) / (limit - 1)
    return [points[round(i * step)] for i in range(limit)]


def describe_strokes(strokes, aspect):
    lines = []
    for i, stroke in enumerate(strokes[:10]):
        pts = _resample(stroke, 26)
        body = " ".join(
            f"({p[0]:.2f},{p[1]:.2f},{p[2]:.2f})" for p in pts
        )
        closed = len(stroke) > 3 and math.dist(stroke[0][:3], stroke[-1][:3]) < 0.25
        lines.append(f"stroke {i + 1} ({'closed' if closed else 'open'}, "
                     f"{len(stroke)} pts): {body}")
    if not lines:
        return "The user drew nothing."
    xs = [p[0] for s in strokes for p in s]
    ys = [p[1] for s in strokes for p in s]
    head = (f"{len(strokes)} strokes, frame aspect {aspect:.2f}, "
            f"x range {min(xs):.2f}..{max(xs):.2f}, "
            f"y range {min(ys):.2f}..{max(ys):.2f}.")
    return head + "\n" + "\n".join(lines)


def _groq_post(api_key, body):
    req = urlreq.Request(
        GROQ_URL,
        data=json.dumps(body).encode(),
        headers={
            "Authorization": f"Bearer {api_key}",
            "Content-Type": "application/json",
            "User-Agent": "air3d/1.0",
        },
    )
    try:
        with urlreq.urlopen(req, timeout=60) as resp:
            return json.loads(resp.read())
    except urlerr.HTTPError as exc:
        detail = exc.read().decode("utf-8", "replace")[:400]
        try:
            detail = json.loads(detail)["error"]["message"]
        except Exception:
            pass
        raise RuntimeError(f"Groq {exc.code}: {detail}") from exc
    except Exception as exc:
        raise RuntimeError(f"Groq request failed: {exc}") from exc


def groq_spec(api_key, strokes, prompt, aspect):
    user = describe_strokes(strokes, aspect)
    if prompt.strip():
        user += f"\n\nUser's words: {prompt.strip()[:300]}"
    user += "\n\nReturn the JSON object now."

    body = {
        "model": MODEL,
        "messages": [
            {"role": "system", "content": SYSTEM_PROMPT},
            {"role": "user", "content": user},
        ],
        "temperature": 0.7,
        "max_tokens": 3200,
        "response_format": {"type": "json_object"},
    }
    try:
        payload = _groq_post(api_key, body)
    except RuntimeError as exc:
        if "response_format" not in str(exc):
            raise
        body.pop("response_format")  # model without JSON mode: ask nicely instead
        payload = _groq_post(api_key, body)

    text = (payload["choices"][0]["message"]["content"] or "").strip()
    if text.startswith("```"):
        text = text.split("```")[1]
        text = text[4:] if text.lower().startswith("json") else text
    start, end = text.find("{"), text.rfind("}")
    if start == -1 or end == -1:
        raise RuntimeError("Groq returned no JSON object")
    spec = json.loads(text[start:end + 1])
    return normalize_spec(spec), payload.get("usage", {})


# --------------------------------------------------------------------------
# http
# --------------------------------------------------------------------------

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
            return self._json(200, {
                "server_key": bool(os.environ.get("GROQ_API_KEY")),
                "model": MODEL,
            })
        if self.path in ("/", ""):
            self.path = "/index.html"
        return super().do_GET()

    def do_POST(self):
        if self.path != "/api/generate":
            return self._json(404, {"error": "not found"})
        try:
            length = int(self.headers.get("Content-Length") or 0)
            if length <= 0 or length > MAX_BODY:
                return self._json(413, {"error": "payload too large"})
            data = json.loads(self.rfile.read(length))
        except Exception:
            return self._json(400, {"error": "bad json"})

        strokes = []
        raw_strokes = data.get("strokes") or []
        if not isinstance(raw_strokes, list):
            raw_strokes = []
        for stroke in raw_strokes[:16]:
            if not isinstance(stroke, list):
                continue
            pts = []
            for p in stroke[:400]:
                if isinstance(p, (list, tuple)) and len(p) >= 3:
                    pts.append([_num(p[0], 0, -BOUND, BOUND),
                                _num(p[1], 0, -BOUND, BOUND),
                                _num(p[2], 0, -BOUND, BOUND)])
            if len(pts) >= 2:
                strokes.append(pts)

        prompt = str(data.get("prompt") or "")[:300]
        aspect = _num(data.get("aspect"), 1.6, 0.2, 5.0)
        key = (self.headers.get("X-Groq-Key") or os.environ.get("GROQ_API_KEY") or "").strip()

        started = time.time()
        if key:
            try:
                spec, usage = groq_spec(key, strokes, prompt, aspect)
                return self._json(200, {
                    "spec": spec,
                    "source": "groq",
                    "model": MODEL,
                    "ms": int((time.time() - started) * 1000),
                    "usage": usage,
                })
            except RuntimeError as exc:
                fallback = local_spec(strokes, prompt)
                return self._json(200, {
                    "spec": fallback,
                    "source": "local",
                    "error": str(exc),
                    "ms": int((time.time() - started) * 1000),
                })

        spec = local_spec(strokes, prompt)
        return self._json(200, {
            "spec": spec,
            "source": "local",
            "ms": int((time.time() - started) * 1000),
        })


def main():
    STATIC.mkdir(exist_ok=True)
    httpd = ThreadingHTTPServer(("0.0.0.0", PORT), Handler)
    print(f"[air3d] http://0.0.0.0:{PORT}  model={MODEL}  "
          f"server_key={'yes' if os.environ.get('GROQ_API_KEY') else 'no'}")
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
