"""Air3D scene generation: spec sanitising, local fallback and the Groq call.

Shared by the local dev server (serve.py) and the Vercel serverless
functions in api/. Stdlib only.
"""

from __future__ import annotations

import hashlib
import json
import math
import os
import threading
import time
from urllib import error as urlerr
from urllib import request as urlreq

PORT = int(os.environ.get("PORT", "12000"))
GROQ_BASE = os.environ.get("GROQ_BASE_URL", "https://api.groq.com/openai/v1")
GROQ_URL = GROQ_BASE.rstrip("/") + "/chat/completions"
MODELS_URL = GROQ_BASE.rstrip("/") + "/models"

# Groq retires models without notice (llama-3.3-70b-versatile is gone), and a
# dead id answers 404 "model does not exist". So we never hard-code a single
# model: this list is a quality ranking, and at request time it is filtered
# against /models so the first id Groq still serves is the one we use.
MODEL_PREFERENCE = [
    "openai/gpt-oss-120b",
    "moonshotai/kimi-k2-instruct-0905",
    "moonshotai/kimi-k2-instruct",
    "meta-llama/llama-4-maverick-17b-128e-instruct",
    "meta-llama/llama-4-scout-17b-16e-instruct",
    "qwen/qwen3-32b",
    "openai/gpt-oss-20b",
    "deepseek-r1-distill-llama-70b",
    "gemma2-9b-it",
    "llama-3.3-70b-versatile",
    "llama-3.1-8b-instant",
]
NON_CHAT = ("whisper", "tts", "guard", "embed", "rerank", "moderation")

MODEL = os.environ.get("GROQ_MODEL") or MODEL_PREFERENCE[0]
MAX_BODY = 4 * 1024 * 1024
VERSION = "1.1.0"

LIMITS = {
    "strokes": 16,
    "points_per_stroke": 400,
    "prompt_chars": 300,
    "body_bytes": MAX_BODY,
    "requests_per_minute": int(os.environ.get("RATE_LIMIT_PER_MINUTE", "30")),
    "groq_seconds": 45,  # stays under the 60s function budget with room to answer
}

# per-key caches; keys are hashed so a raw key never sits in a dict
_MODELS_SEEN = {}   # key id -> (expires, [model ids Groq serves])
_MODEL_CHOICE = {}  # key id -> model id that answered successfully
_MODEL_DEAD = {}   # key id -> model ids that answered "does not exist"

SHAPES = {
    "box", "sphere", "cylinder", "cone", "torus", "capsule", "icosahedron",
    "dodecahedron", "octahedron", "tetrahedron", "ring", "stroke",
    "lathe", "extrude",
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
        elif shape == "lathe":
            clean = []
            prof = item.get("profile")
            if isinstance(prof, list):
                for p in prof[:26]:
                    if isinstance(p, (list, tuple)) and len(p) >= 2:
                        clean.append([_num(p[0], 0, 0, 8), _num(p[1], 0, -8, 8)])
            if len(clean) < 2:
                continue
            obj["profile"] = clean
        elif shape == "extrude":
            clean = []
            prof = item.get("profile")
            if isinstance(prof, list):
                for p in prof[:48]:
                    if isinstance(p, (list, tuple)) and len(p) >= 2:
                        clean.append([_num(p[0], 0, -8, 8), _num(p[1], 0, -8, 8)])
            if len(clean) < 3:
                continue
            obj["profile"] = clean
            obj["depth"] = _num(item.get("depth"), 0.35, 0.02, 4.0)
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


def _revolve_profile(strokes, cx, min_y, max_y, levels=22):
    """Turn the drawn silhouette into a lathe profile: at each height, how far
    the sketch reaches from its centre line."""
    height = max(max_y - min_y, 0.2)
    band = height / levels
    radii = []
    for i in range(levels + 1):
        y = min_y + band * i
        near = [abs(p[0] - cx) for s in strokes for p in s if abs(p[1] - y) <= band]
        radii.append(max(near) if near else None)

    known = [i for i, r in enumerate(radii) if r is not None]
    if len(known) < 2:
        return []
    for i in range(len(radii)):
        if radii[i] is None:
            closest = min(known, key=lambda k: abs(k - i))
            radii[i] = radii[closest]

    smoothed = []
    for i in range(len(radii)):
        window = radii[max(0, i - 1): i + 2]
        smoothed.append(max(0.02, sum(window) / len(window)))

    # ease the two ends inward so the solid closes like a vessel instead of
    # ending in a flat disc where the sketch was widest
    out = []
    for i, r in enumerate(smoothed):
        t = i / max(len(smoothed) - 1, 1)
        taper = min(1.0, 0.22 + 4.8 * min(t, 1 - t))
        out.append([round(r * taper, 3), round(min_y + band * i, 3)])
    return out


def local_spec(strokes, prompt: str = "") -> dict:
    """Revolve the sketch into a solid, then dress it with a plinth and accents.

    The lathe is the point: a silhouette drawn in the air becomes a vase, lamp
    or bottle shape rather than a cloud of floating primitives.
    """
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
        max_y = max(p[1] for p in flat)
        width = max(p[0] for p in flat) - min(p[0] for p in flat)
        height = max_y - min_y
    else:
        cx, cy, min_y, max_y, width, height = 0.0, 0.6, -1.6, 1.8, 2.4, 3.4

    span = max(width, height, 0.8)
    objects = []

    profile = _revolve_profile(strokes, cx, min_y, max_y) if strokes else []
    if profile:
        body = [[0.02, profile[0][1]]] + profile + [[0.02, profile[-1][1]]]
        objects.append({
            "shape": "lathe",
            "profile": body,
            "pos": [round(cx, 3), 0, 0],
            "rot": [0, 0, 0],
            "scale": [1, 1, 1],
            "color": palette[0],
            "metalness": 0.25,
            "roughness": 0.32,
            "emissive": palette[0],
            "emissiveIntensity": 0.12,
            "opacity": 1.0,
            "material": "ceramic",
        })
        rim_r = profile[-1][0]
        rim_y = profile[-1][1]
        objects.append({
            "shape": "torus",
            "pos": [round(cx, 3), round(rim_y, 3), 0],
            "rot": [math.pi / 2, 0, 0],
            "scale": [round(rim_r * 2.05, 3), round(rim_r * 2.05, 3), round(rim_r * 2.05, 3)],
            "color": palette[1],
            "metalness": 0.95,
            "roughness": 0.18,
            "emissive": palette[1],
            "emissiveIntensity": 0.35,
            "opacity": 1.0,
            "material": "metal",
        })
        base_r = max(profile[0][0], span * 0.18)
        objects.append({
            "shape": "cylinder",
            "pos": [round(cx, 3), round(min_y - 0.12, 3), 0],
            "rot": [0, 0, 0],
            "scale": [round(base_r * 2.3, 3), 0.18, round(base_r * 2.3, 3)],
            "color": "#0d141c",
            "metalness": 0.3,
            "roughness": 0.75,
            "emissive": "#000000",
            "emissiveIntensity": 0,
            "opacity": 1.0,
            "material": "stone",
        })

    # the drawing itself, kept as a glowing echo behind the solid
    for i, stroke in enumerate(strokes[:10]):
        if len(stroke) < 2:
            continue
        objects.append({
            "shape": "stroke",
            "points": [[round(v, 3) for v in p[:3]] for p in stroke[:MAX_STROKE_POINTS]],
            "radius": max(0.02, min(0.05, span * 0.008)),
            "pos": [0, 0, round(-(span * 0.55 + 2.2), 3)],
            "rot": [0, 0, 0],
            "scale": [1, 1, 1],
            "color": palette[i % len(palette)],
            "metalness": 0.4,
            "roughness": 0.3,
            "emissive": palette[i % len(palette)],
            "emissiveIntensity": 0.85,
            "opacity": 1.0,
            "material": "neon",
        })

    if not profile:
        objects.append({
            "shape": "icosahedron",
            "pos": [round(cx, 3), round(cy, 3), 0],
            "rot": [0, 0, 0],
            "scale": [span * 0.5, span * 0.5, span * 0.5],
            "color": palette[0],
            "metalness": 0.6,
            "roughness": 0.25,
            "emissive": palette[0],
            "emissiveIntensity": 0.6,
            "opacity": 1.0,
            "material": "metal",
        })

    for i in range(2):
        angle = (i / 2) * math.tau + 0.7
        objects.append({
            "shape": "icosahedron",
            "pos": [round(cx + math.cos(angle) * span * 0.62, 3),
                    round(cy + math.sin(angle) * span * 0.42, 3),
                    round(-0.8 - i * 0.3, 3)],
            "rot": [0.4 * i, 0.7 * i, 0],
            "scale": [0.16, 0.16, 0.16],
            "color": palette[(i + 2) % len(palette)],
            "metalness": 0.5,
            "roughness": 0.3,
            "emissive": palette[(i + 2) % len(palette)],
            "emissiveIntensity": 1.4,
            "opacity": 1.0,
            "material": "hologram" if i else "glass",
        })

    return normalize_spec({
        "title": (prompt.strip()[:40] or "Revolved sketch"),
        "description": "Local mode: your silhouette revolved into a solid, with your "
                       "lines kept as a neon echo. Add a Groq key for real interpretation.",
        "palette": palette,
        "objects": objects,
        "animation": {"type": "spin", "speed": 0.55},
    })


# --------------------------------------------------------------------------
# Groq
# --------------------------------------------------------------------------

SYSTEM_PROMPT = """You are AIR3D, a 3D modeller. A user drew with their fingertip in
mid-air, tracked by a webcam. You receive those polylines as 3D points plus an
optional text hint, and you return ONE JSON object that rebuilds the drawing as
a recognisable, solid-looking 3D model.

Coordinate space: metres-ish units, x right, y up, z toward the viewer, origin at
the centre of the drawing frame, visible frame ~8 units tall. Stay within +/-4
units on every axis.

Response schema (JSON only, no prose):
{
  "title": "2-4 word name",
  "description": "one sentence about what it is",
  "palette": ["#rrggbb", ...],
  "objects": [
    {
      "shape": "box|sphere|cylinder|cone|torus|capsule|icosahedron|dodecahedron|octahedron|tetrahedron|ring|stroke|lathe|extrude",
      "pos": [x, y, z],
      "rot": [rx, ry, rz],          // radians
      "scale": [sx, sy, sz],        // size of the unit base geometry
      "color": "#rrggbb",
      "metalness": 0.0-1.0,
      "roughness": 0.0-1.0,
      "emissive": "#rrggbb",
      "emissiveIntensity": 0.0-3.0,
      "opacity": 0.05-1.0,
      "material": "metal|chrome|glass|ceramic|plastic|matte|neon|stone|hologram|velvet",

      // shape "lathe": revolve a profile around the Y axis. Profile points are
      // [radius, y] in local units, bottom first, radius 0 closes the solid.
      // This is how you make vases, bottles, cups, lamps, bells, rockets, pots,
      // chess pieces, helmets, tree trunks, bowls.
      "profile": [[0, 0], [0.4, 0.2], [0.6, 1.2], [0.3, 2.0], [0, 2.1]],

      // shape "extrude": a flat outline [x, y] pushed out by "depth".
      // This is how you make plates, wings, blades, signs, gears, letters,
      // guitar bodies, leaves, fins.
      "profile": [[-1, -0.4], [1, -0.4], [1, 0.4], [-1, 0.4]],
      "depth": 0.3
    }
  ],
  "animation": {"type": "spin|bob|pulse|float|none", "speed": 0.1-3}
}

Rules:
- 12 to 40 objects. Every object needs shape, pos and scale; fill the rest sensibly.
- Build ONE recognisable thing, not an abstract pile. If the sketch is a face,
  make a head with eyes, brows, nose, mouth. If it is a house, make walls, a roof,
  a door, windows, a chimney. If it is a spiral, make a spring, a shell or a coil.
- Get proportions right. A bottle is ~1 wide to ~3 tall, a chair seat sits at 45%
  of its height, a car is ~2 long to 0.8 tall, wheels are ~1/4 of the body length.
  Parts must touch or overlap so the model reads as one solid object.
- Prefer lathe for anything rotationally symmetric and extrude for flat panels.
  Use box/cylinder/sphere for structure, torus for rims and rings.
- Use mirror symmetry: place pairs at +x and -x with the same scale.
- Palette of 3-5 colours. Mix materials: metal or chrome for structure, glass or
  ceramic for body, stone or matte for the base, neon or hologram only as accents.
- Use "stroke" objects ({"shape":"stroke","points":[[x,y,z],...],"radius":0.04})
  only when the user's own line is the subject; you may reuse the given points.
- If the sketch is empty, invent the thing named in the hint.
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


def _key_id(api_key: str) -> str:
    return hashlib.sha256(api_key.encode()).hexdigest()[:16]


def _list_models(api_key: str) -> list:
    """Model ids this key can actually use. Empty list means "couldn't ask"."""
    req = urlreq.Request(
        MODELS_URL,
        headers={
            "Authorization": f"Bearer {api_key}",
            "Accept": "application/json",
            "User-Agent": "air3d/1.0",
        },
    )
    with urlreq.urlopen(req, timeout=15) as resp:
        data = json.loads(resp.read())
    ids = []
    for item in data.get("data") or []:
        if not isinstance(item, dict):
            continue
        model_id = item.get("id")
        if not isinstance(model_id, str) or item.get("active") is False:
            continue
        if any(tag in model_id.lower() for tag in NON_CHAT):
            continue
        ids.append(model_id)
    return ids


def candidate_models(api_key: str, refresh: bool = False) -> list:
    """Ordered models to try for this key: explicit override, last good one,
    then the quality ranking, then anything else the account can reach."""
    override = (os.environ.get("GROQ_MODEL") or "").strip()
    kid = _key_id(api_key)

    cached = _MODELS_SEEN.get(kid)
    if refresh or not cached or cached[0] < time.time():
        try:
            available = _list_models(api_key)
        except Exception:
            available = []  # offline or the endpoint moved: guess instead
        _MODELS_SEEN[kid] = (time.time() + 600, available)
    else:
        available = cached[1]

    order = []
    if override:
        order.append(override)
    if _MODEL_CHOICE.get(kid):
        order.append(_MODEL_CHOICE[kid])
    if available:
        order += [m for m in MODEL_PREFERENCE if m in available]
        order += [m for m in available if m not in order]
    else:
        order += MODEL_PREFERENCE

    seen, out = set(), []
    for model in order:
        if model in seen or model in _MODEL_DEAD.get(kid, ()):
            continue
        seen.add(model)
        out.append(model)
    return out


def _model_missing(message: str) -> bool:
    text = message.lower()
    return any(needle in text for needle in (
        "does not exist", "model_not_found", "not found", "decommission",
        "no longer supported", "unknown model", "invalid model",
    ))


def _groq_post(api_key, body, timeout=50):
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
        with urlreq.urlopen(req, timeout=timeout) as resp:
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


def _post_adapting(api_key, body, timeout=50):
    """Send the body, dropping parameters this particular model rejects."""
    body = dict(body)
    last = None
    for _ in range(4):
        try:
            return _groq_post(api_key, body, timeout)
        except RuntimeError as exc:
            last = exc
            msg = str(exc).lower()
            if "max_completion_tokens" in msg and "max_completion_tokens" in body:
                body.pop("max_completion_tokens")
                body["max_tokens"] = 4096
            elif "max_tokens" in msg and "max_tokens" in body:
                body.pop("max_tokens")
            elif "response_format" in msg and "response_format" in body:
                body.pop("response_format")  # no JSON mode: ask nicely instead
            elif "temperature" in msg and "temperature" in body:
                body.pop("temperature")
            else:
                raise
    raise last


def _extract_json(text: str) -> dict:
    text = (text or "").strip()
    if text.startswith("```"):
        text = text.split("```")[1]
        text = text[4:] if text.lower().startswith("json") else text
    start, end = text.find("{"), text.rfind("}")
    if start == -1 or end == -1:
        raise RuntimeError("Groq returned no JSON object")
    return json.loads(text[start:end + 1])


def groq_spec(api_key, strokes, prompt, aspect, deadline=None):
    user = describe_strokes(strokes, aspect)
    if prompt.strip():
        user += f"\n\nUser's words: {prompt.strip()[:300]}"
    user += "\n\nReturn the JSON object now."

    kid = _key_id(api_key)
    models = candidate_models(api_key)
    if not models:
        raise RuntimeError("No Groq model is available for this key. "
                           "Check the key, or set GROQ_MODEL explicitly.")

    failures = []
    for model in models[:5]:
        # one model must not eat the whole budget and leave nothing for an answer
        left = LIMITS["groq_seconds"] if deadline is None else deadline - time.time()
        if left < 6:
            failures.append("ran out of time before a model answered")
            break
        body = {
            "model": model,
            "messages": [
                {"role": "system", "content": SYSTEM_PROMPT},
                {"role": "user", "content": user},
            ],
            "temperature": 0.7,
            "max_completion_tokens": 4096,
            "response_format": {"type": "json_object"},
        }
        try:
            payload = _post_adapting(api_key, body, timeout=min(50, max(5, left)))
            text = (payload["choices"][0]["message"].get("content") or "")
            spec = normalize_spec(_extract_json(text))
        except RuntimeError as exc:
            message = str(exc)
            if _model_missing(message):
                _MODEL_DEAD.setdefault(kid, set()).add(model)  # skip this 404 next time
                failures.append(f"{model}: {message}")
                continue
            if "JSON" in message:
                failures.append(f"{model}: {message}")  # answered in prose, try another
                continue
            raise
        except (KeyError, IndexError, TypeError, ValueError) as exc:
            # truncated or malformed answer: another model may do better
            failures.append(f"{model}: {type(exc).__name__}: {exc}")
            continue

        _MODEL_CHOICE[kid] = model
        return spec, payload.get("usage", {}), model

    if not failures:
        raise RuntimeError("Groq returned nothing usable")
    if len(failures) == 1:
        raise RuntimeError(failures[0])
    raise RuntimeError("No Groq model answered. " + " | ".join(failures[-3:]))



# --------------------------------------------------------------------------
# entry points shared by the dev server and the serverless functions
# --------------------------------------------------------------------------

def validate_request(data) -> str:
    """Empty string when the body is well formed, otherwise what is wrong."""
    if not isinstance(data, dict):
        return "body must be a JSON object"
    strokes = data.get("strokes")
    if strokes is not None:
        if not isinstance(strokes, list):
            return "strokes must be a list"
        if len(strokes) > LIMITS["strokes"]:
            return f"too many strokes (max {LIMITS['strokes']})"
        for index, stroke in enumerate(strokes):
            if not isinstance(stroke, list):
                return f"stroke {index} must be a list of points"
            if len(stroke) > LIMITS["points_per_stroke"]:
                return f"stroke {index} has too many points (max {LIMITS['points_per_stroke']})"
            for point in stroke:
                if not isinstance(point, (list, tuple)) or len(point) < 3:
                    return f"stroke {index} has a point without x, y and z"
                if not all(isinstance(v, (int, float)) and not isinstance(v, bool) for v in point[:3]):
                    return f"stroke {index} has a point that is not numeric"
    prompt = data.get("prompt")
    if prompt is not None and not isinstance(prompt, str):
        return "prompt must be text"
    if isinstance(prompt, str) and len(prompt) > LIMITS["prompt_chars"]:
        return f"prompt is too long (max {LIMITS['prompt_chars']} characters)"
    aspect = data.get("aspect")
    if aspect is not None and (not isinstance(aspect, (int, float)) or isinstance(aspect, bool)):
        return "aspect must be a number"
    return ""


class RateLimiter:
    """Sliding window per client. Small, in-process, good enough for one function."""

    def __init__(self, limit: int, window: float = 60.0):
        self.limit = max(1, int(limit))
        self.window = float(window)
        self._hits: dict[str, list[float]] = {}
        self._lock = threading.Lock()

    def allow(self, client: str) -> tuple[bool, int]:
        """(allowed, retry_after_seconds)."""
        now = time.monotonic()
        cutoff = now - self.window
        with self._lock:
            if len(self._hits) > 4096:  # a spray of clients must not grow the map
                self._hits = {k: v for k, v in self._hits.items() if v and v[-1] > cutoff}
            hits = [t for t in self._hits.get(client, ()) if t > cutoff]
            if len(hits) >= self.limit:
                self._hits[client] = hits
                return False, max(1, int(self.window - (now - hits[0])) + 1)
            hits.append(now)
            self._hits[client] = hits
            return True, 0


LIMITER = RateLimiter(LIMITS["requests_per_minute"])


def parse_strokes(raw) -> list:
    strokes = []
    if not isinstance(raw, list):
        return strokes
    for stroke in raw[:16]:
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
    return strokes


def status_payload() -> dict:
    from . import groq_pool, hologram, patch, jarvis

    override = (os.environ.get("GROQ_MODEL") or "").strip()
    pool_keys = groq_pool.server_keys()
    return {
        "ok": True,
        "version": VERSION,
        "server_key": bool(pool_keys or os.environ.get("GROQ_API_KEY")),
        "server_keys": len(pool_keys),
        "model": override or MODEL,
        "preferred": MODEL_PREFERENCE[:4],
        "limits": {
            "strokes": LIMITS["strokes"],
            "points_per_stroke": LIMITS["points_per_stroke"],
            "prompt_chars": LIMITS["prompt_chars"],
            "requests_per_minute": LIMITS["requests_per_minute"],
        },
        "hologram": hologram.status_payload(),
        "patch": patch.status_payload(),
        "jarvis": jarvis.status_payload(),
    }


def generate_payload(data: dict, header_key: str = "") -> dict:
    """Strokes in, scene spec out. Never raises: Groq failures fall back to local."""
    strokes = parse_strokes(data.get("strokes"))
    prompt = str(data.get("prompt") or "")[:LIMITS["prompt_chars"]]
    aspect = _num(data.get("aspect"), 1.6, 0.2, 5.0)
    key = (header_key or os.environ.get("GROQ_API_KEY") or "").strip()

    started = time.time()
    if key:
        try:
            spec, usage, model = groq_spec(
                key, strokes, prompt, aspect, deadline=started + LIMITS["groq_seconds"]
            )
            return {
                "spec": spec,
                "source": "groq",
                "model": model,
                "ms": int((time.time() - started) * 1000),
                "usage": usage,
            }
        except Exception as exc:  # bad key, rate limit, truncated JSON, ...
            return {
                "spec": local_spec(strokes, prompt),
                "source": "local",
                "error": str(exc),
                "ms": int((time.time() - started) * 1000),
            }

    return {
        "spec": local_spec(strokes, prompt),
        "source": "local",
        "ms": int((time.time() - started) * 1000),
    }
