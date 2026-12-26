"""Hologram engine: strict scene-graph schema, parallel agents, command router.

The model never writes JavaScript. It writes JSON that is validated and clamped
here, then compiled by static/compiler.js into Three.js groups.
"""

from __future__ import annotations

import base64
import json
import math
import os
import re
import time
from concurrent.futures import ThreadPoolExecutor

from . import air3d, groq_pool
from .groq_pool import GroqHTTPError, GroqUnavailable

VERSION = "2.0.0"
MAX_BODY = 4 * 1024 * 1024

ARCHITECT_MODEL = (os.environ.get("GROQ_ARCHITECT_MODEL") or "openai/gpt-oss-120b").strip()
FAST_MODEL = (os.environ.get("GROQ_FAST_MODEL") or "llama-3.1-8b-instant").strip()
# Set to an empty string to disable sketch grounding. The default reads the
# air drawing, which is the single biggest quality win for prompt-only scenes.
VISION_MODEL = os.environ.get(
    "GROQ_VISION_MODEL", "meta-llama/llama-4-scout-17b-16e-instruct"
).strip()
WHISPER_MODEL = (os.environ.get("GROQ_WHISPER_MODEL") or "whisper-large-v3-turbo").strip()
TTS_MODEL = (os.environ.get("GROQ_TTS_MODEL") or "canopylabs/orpheus-v1-english").strip()

HALF_PI = math.pi / 2
MAX_PARTS = 48
MAX_PROMPT = 300
MAX_SKETCH_CHARS = 2_200_000
MAX_TELEMETRY = 48
BOUND = 12.0
ARCHITECT_SECONDS = 32.0
VFX_SECONDS = 20.0
VISION_SECONDS = 8.0

GEOMETRY_DEFAULTS = {
    "box": {"width": 1.0, "height": 1.0, "depth": 1.0},
    "sphere": {"radius": 0.5, "widthSegments": 32, "heightSegments": 20},
    "cylinder": {"radiusTop": 0.5, "radiusBottom": 0.5, "height": 1.0, "radialSegments": 24},
    "cone": {"radius": 0.5, "height": 1.0, "radialSegments": 24},
    "torus": {"radius": 0.5, "tube": 0.16, "radialSegments": 16, "tubularSegments": 64},
    "octahedron": {"radius": 0.6, "detail": 0},
    "icosahedron": {"radius": 0.6, "detail": 0},
    "ring": {"innerRadius": 0.36, "outerRadius": 0.5, "thetaSegments": 48},
    "tube": {"points": [[0, -0.4, 0], [0, 0.4, 0]], "radius": 0.05, "tubularSegments": 32},
    "lathe": {"points": [[0.1, 0], [0.5, 0.4], [0.1, 0.8]], "segments": 32},
    "gear_ring": {"radius": 0.65, "tube": 0.08, "teeth": 24, "radialSegments": 8, "tubularSegments": 64},
    "segmented_arc": {
        "innerRadius": 0.42, "outerRadius": 0.62, "thetaSegments": 40,
        "phiSegments": 1, "thetaStart": 0.0, "thetaLength": 4.398,
    },
    "turbine_blade_array": {"radius": 0.85, "height": 0.35, "blades": 16, "hubRadius": 0.2},
    "piston_rod": {"radius": 0.06, "height": 1.0, "radialSegments": 16},
    "conduit_tube": {"points": [[0, -0.4, 0], [0, 0.4, 0]], "radius": 0.05, "tubularSegments": 32},
    "beveled_plate": {"width": 0.8, "height": 0.5, "depth": 0.12},
    "gyro_gimbal": {"radius": 0.8, "tube": 0.05, "radialSegments": 12, "tubularSegments": 64},
    "octa_core": {"radius": 0.55, "detail": 0},
    "holo_ring": {"radius": 0.75, "tube": 0.02, "radialSegments": 8, "tubularSegments": 64},
    "capsule": {"radius": 0.3, "length": 0.8, "capSegments": 8, "radialSegments": 16},
}
GEOMETRY_TYPES = tuple(GEOMETRY_DEFAULTS)
ROLES = ("core", "shell", "ring", "conduit", "strut", "emitter", "hud")
ANIMATIONS = ("spin", "orbit", "pulse", "bob", "oscillate", "energyFlow")
AXES = ("x", "y", "z")

PARAM_RANGES = {
    "width": (0.02, 8.0, False), "height": (0.02, 8.0, False), "depth": (0.02, 8.0, False),
    "radius": (0.02, 6.0, False), "radiusTop": (0.0, 6.0, False),
    "radiusBottom": (0.0, 6.0, False), "tube": (0.005, 2.0, False),
    "innerRadius": (0.0, 6.0, False), "outerRadius": (0.02, 6.0, False),
    "widthSegments": (3, 48, True), "heightSegments": (3, 32, True),
    "radialSegments": (3, 48, True), "tubularSegments": (8, 96, True),
    "thetaSegments": (8, 64, True), "segments": (3, 64, True),
    "detail": (0, 2, True), "teeth": (6, 64, True), "blades": (3, 48, True),
    "hubRadius": (0.02, 2.0, False), "length": (0.0, 6.0, False),
    "capSegments": (2, 24, True), "phiSegments": (1, 8, True),
    "thetaStart": (-math.tau, math.tau, False), "thetaLength": (0.05, math.tau, False),
}

VFX_DEFAULTS = {
    "palette": {"primary": "#00f0ff", "secondary": "#0a3d4d", "accent": "#7ffcff"},
    "fresnelPower": 2.4,
    "fresnelIntensity": 1.0,
    "scanlineDensity": 26.0,
    "scanlineSpeed": 1.5,
    "flickerAmount": 0.12,
    "particleRingCount": 2,
    "bloomStrength": 0.6,
    "wireframeOpacity": 0.55,
}

VFX_RANGES = {
    "fresnelPower": (0.5, 6.0, False),
    "fresnelIntensity": (0.0, 3.0, False),
    "scanlineDensity": (0.0, 120.0, False),
    "scanlineSpeed": (0.0, 10.0, False),
    "flickerAmount": (0.0, 1.0, False),
    "particleRingCount": (0, 4, True),
    "bloomStrength": (0.0, 3.0, False),
    "wireframeOpacity": (0.0, 1.0, False),
}

PALETTE_NAMES = {
    "cyan": "#00f0ff",
    "amber": "#ffb347",
    "emerald": "#39ff9e",
    "auto": None,
}

ACTIONS = (
    "explode", "isolate", "palette", "slice", "reset",
    "rotate", "scale", "telemetry", "bloom", "demo",
)


class HologramError(ValueError):
    """A client-correctable problem: bad body, bad JSON shape, bad command."""


class VoiceUnavailable(RuntimeError):
    """Voice needs a server key or a configured model."""


# --------------------------------------------------------------------------
# small numeric / colour helpers
# --------------------------------------------------------------------------

def _num(value, default, lo=None, hi=None):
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


def _int(value, default, lo, hi):
    return int(round(_num(value, default, lo, hi)))


def _vec(value, default, lo=None, hi=None):
    if not isinstance(value, (list, tuple)):
        return list(default)
    return [
        _num(value[i], default[i], lo, hi) if i < len(value) else default[i]
        for i in range(len(default))
    ]


def _hex(value, default):
    if not isinstance(value, str):
        return default
    raw = value.strip().lstrip("#")
    if len(raw) == 3:
        raw = "".join(c * 2 for c in raw)
    if len(raw) != 6 or any(c not in "0123456789abcdefABCDEF" for c in raw):
        return default
    return "#" + raw.lower()


def _slug(value, fallback):
    text = re.sub(r"[^a-z0-9_-]+", "-", str(value or "").strip().lower()).strip("-")
    return text[:32] or fallback


def _text(value, limit):
    return str(value or "").strip()[:limit]


# --------------------------------------------------------------------------
# blueprint schema
# --------------------------------------------------------------------------

def _geometry(raw):
    if not isinstance(raw, dict):
        raw = {}
    gtype = str(raw.get("type") or "").strip().lower()
    if gtype not in GEOMETRY_DEFAULTS:
        return None
    params_in = raw.get("params") if isinstance(raw.get("params"), dict) else {}
    params = {}
    for name, default in GEOMETRY_DEFAULTS[gtype].items():
        if name == "points":
            pts = params_in.get("points")
            width = 3 if gtype in ("tube", "conduit_tube") else 2
            clean = []
            if isinstance(pts, list):
                for point in pts[:32]:
                    if isinstance(point, (list, tuple)) and len(point) >= width:
                        clean.append([
                            _num(point[i], 0.0, -BOUND, BOUND) for i in range(width)
                        ])
            params["points"] = clean if len(clean) >= 2 else [list(p) for p in default]
            continue
        lo, hi, whole = PARAM_RANGES[name]
        fallback = default
        params[name] = _int(params_in.get(name), fallback, lo, hi) if whole \
            else round(_num(params_in.get(name), fallback, lo, hi), 4)
    if gtype in ("ring", "segmented_arc") and params["outerRadius"] <= params["innerRadius"]:
        params["outerRadius"] = round(params["innerRadius"] + 0.1, 4)
    if gtype == "torus":
        params["tube"] = min(params["tube"], params["radius"] * 0.9)
    return {"type": gtype, "params": params}


def _animation(raw):
    if not isinstance(raw, dict):
        return None
    atype = str(raw.get("type") or "").strip().lower()
    if atype == "energyflow":
        atype = "energyFlow"
    if atype not in ANIMATIONS:
        return None
    axis = str(raw.get("axis") or "y").strip().lower()
    anim = {
        "type": atype,
        "axis": axis if axis in AXES else "y",
        "speed": round(_num(raw.get("speed"), 1.0, 0.05, 4.0), 3),
    }
    for key, fallback, low, high in (
        ("amplitude", 0.12, 0.0, 2.0),
        ("radius", 0.35, 0.0, 4.0),
        ("phase", 0.0, -math.tau * 2, math.tau * 2),
        ("minEmissive", 0.08, 0.0, 2.0),
        ("maxEmissive", 0.65, 0.0, 3.0),
    ):
        if key in raw:
            anim[key] = round(_num(raw.get(key), fallback, low, high), 3)
    return anim


def validate_blueprint(raw, fallback_title: str = "Untitled hologram") -> dict:
    """Whitelist, clamp and parent-check a scene graph. Raises HologramError."""
    if not isinstance(raw, dict):
        raise HologramError("blueprint must be a JSON object")
    parts_in = raw.get("parts")
    if not isinstance(parts_in, list):
        raise HologramError("blueprint.parts must be a list")

    parts = []
    seen: set[str] = set()
    for item in parts_in:
        if len(parts) >= MAX_PARTS:
            break
        if not isinstance(item, dict):
            continue
        geometry = _geometry(item.get("geometry"))
        if geometry is None:
            continue  # unknown geometry type: rejected, never guessed into box
        pid = _slug(item.get("id"), f"part-{len(parts) + 1}")
        base = pid
        suffix = 2
        while pid in seen:
            pid = f"{base}-{suffix}"
            suffix += 1
        seen.add(pid)
        role = str(item.get("role") or "shell").strip().lower()
        position = _vec(item.get("position"), [0, 0, 0], -BOUND, BOUND)
        part_rotation = _vec(item.get("rotation"), [0, 0, 0], -math.tau * 2, math.tau * 2)
        part_scale = _vec(item.get("scale"), [1, 1, 1], 0.05, 12.0)
        explode = _vec(item.get("explodeVector"), [0, 0, 0], -8.0, 8.0)
        if explode == [0, 0, 0] and any(abs(value) > 0.05 for value in position):
            # a part placed off-centre should still separate in explode view
            explode = [round(value * 0.9, 3) for value in position]
        part = {
            "id": pid,
            "name": _text(item.get("name"), 48) or pid.replace("-", " ").title(),
            "parentId": None,
            "geometry": geometry,
            "position": position,
            "rotation": part_rotation,
            "scale": part_scale,
            "explodeVector": explode,
            "role": role if role in ROLES else "shell",
            "animation": _animation(item.get("animation")),
            "telemetry": _text(item.get("telemetry"), MAX_TELEMETRY) or None,
            "detachable": item.get("detachable") is not False,
            "homeTransform": {
                "position": list(position),
                "rotation": list(part_rotation),
                "scale": list(part_scale),
            },
        }
        parent = item.get("parentId")
        if isinstance(parent, str) and parent.strip():
            part["parentId"] = _slug(parent, "")
        parts.append(part)

    if not parts:
        raise HologramError("blueprint has no parts with a supported geometry type")

    by_id = {part["id"]: part for part in parts}
    for part in parts:
        parent = part["parentId"]
        if not parent or parent not in by_id or parent == part["id"]:
            part["parentId"] = None
            continue
        walk, cursor, cycle = {part["id"]}, parent, False
        while cursor:
            if cursor in walk:
                cycle = True
                break
            walk.add(cursor)
            cursor = by_id[cursor]["parentId"] if cursor in by_id else None
        if cycle:
            part["parentId"] = None

    return {
        "title": _text(raw.get("title"), 60) or fallback_title,
        "scale": round(_num(raw.get("scale"), 1.0, 0.2, 5.0), 3),
        "summary": _text(raw.get("summary"), 300),
        "voiceLine": _text(raw.get("voiceLine"), 120),
        "parts": parts,
    }


def validate_vfx(raw) -> dict:
    if not isinstance(raw, dict):
        raw = {}
    palette_in = raw.get("palette") if isinstance(raw.get("palette"), dict) else {}
    defaults = VFX_DEFAULTS["palette"]
    vfx = {
        "palette": {
            "primary": _hex(palette_in.get("primary"), defaults["primary"]),
            "secondary": _hex(palette_in.get("secondary"), defaults["secondary"]),
            "accent": _hex(palette_in.get("accent"), defaults["accent"]),
        }
    }
    for name, (lo, hi, whole) in VFX_RANGES.items():
        default = VFX_DEFAULTS[name]
        vfx[name] = _int(raw.get(name), default, lo, hi) if whole \
            else round(_num(raw.get(name), default, lo, hi), 3)
    return vfx


# --------------------------------------------------------------------------
# command router schema
# --------------------------------------------------------------------------

def _command_value(action, value, part_ids):
    if action in ("explode", "slice"):
        return round(_num(value, 0.6, 0.0, 1.0), 3)
    if action == "scale":
        return round(_num(value, 1.0, 0.2, 4.0), 3)
    if action == "palette":
        if isinstance(value, str) and value.strip().lower() in PALETTE_NAMES:
            return value.strip().lower()
        if isinstance(value, str) and _hex(value, None):
            return _hex(value, None)
        raise HologramError("palette value must be a preset name or a hex colour")
    if action == "rotate":
        if isinstance(value, dict):
            axis = str(value.get("axis") or "y").strip().lower()
            degrees = _num(value.get("degrees"), 45.0, -360.0, 360.0)
        else:
            axis, degrees = "y", _num(value, 45.0, -360.0, 360.0)
        if axis not in AXES:
            raise HologramError("rotate axis must be x, y or z")
        return {"axis": axis, "degrees": round(degrees, 2)}
    if action in ("telemetry", "bloom"):
        if isinstance(value, bool):
            return value
        return str(value).strip().lower() not in ("off", "false", "0", "no")
    return None


def validate_command(raw, part_ids) -> dict:
    """Strict action JSON. ``part_ids`` is the live hologram's part list."""
    if not isinstance(raw, dict):
        raise HologramError("command result must be a JSON object")
    action = str(raw.get("action") or "").strip().lower()
    if action not in ACTIONS:
        raise HologramError(f"unknown action {action!r}")

    known = {str(pid) for pid in (part_ids or []) if isinstance(pid, str)}
    target = raw.get("targetPartId")
    if target in (None, "", "all", "none"):
        target = "all" if action == "isolate" else None
    elif isinstance(target, str) and target in known:
        target = target
    else:
        raise HologramError("targetPartId is not part of this hologram")
    if action == "isolate" and target not in known and target != "all":
        raise HologramError("isolate needs a known targetPartId")

    value = _command_value(action, raw.get("value"), known)
    if action in ("explode", "slice") and raw.get("value") is None:
        value = 0.6
    return {
        "action": action,
        "targetPartId": target,
        "value": value,
        "voiceLine": _text(raw.get("voiceLine"), 120) or _default_voice(action, value, target),
    }


def _default_voice(action, value, target):
    if action == "explode":
        return f"Exploding to {int(round((value or 0) * 100))} percent."
    if action == "slice":
        return f"Slicing at {int(round((value or 0) * 100))} percent."
    if action == "isolate":
        return "Isolating " + (target.replace("-", " ") if target and target != "all" else "every part") + "."
    if action == "palette":
        return f"Palette {value}."
    if action == "reset":
        return "Reset."
    if action == "demo":
        return "Loading the Arc Core."
    if action == "rotate":
        return f"Rotating {value['degrees']} degrees."
    if action == "scale":
        return f"Scale {value}."
    if action == "telemetry":
        return "Telemetry on." if value else "Telemetry off."
    if action == "bloom":
        return "Bloom on." if value else "Bloom off."
    return "Done."


_COMMAND_PATTERNS = (
    ("reset", re.compile(r"\b(reset|clear|restore|undo|start over)\b")),
    ("demo", re.compile(r"\b(demo|arc core|showcase)\b")),
    ("telemetry", re.compile(r"\b(telemetry|labels|callouts)\b")),
    ("bloom", re.compile(r"\b(bloom|glow)\b")),
    ("explode", re.compile(r"\bexplode\b")),
    ("slice", re.compile(r"\b(slice|cut|section|cross[- ]?section)\b")),
    ("isolate", re.compile(r"\b(isolate|focus|highlight|show only)\b")),
    ("palette", re.compile(r"\b(switch|change|palette|colou?r)\b")),
    ("rotate", re.compile(r"\b(rotate|spin|turn)\b")),
    ("scale", re.compile(r"\b(scale|resize|bigger|smaller)\b")),
)


def parse_command(command: str, part_ids) -> dict | None:
    """Deterministic router used with no keys, or when the model misbehaves."""
    text = str(command or "").strip().lower()
    if not text:
        return None
    number = re.search(r"(-?\d+(?:\.\d+)?)", text)
    amount = float(number.group(1)) if number else None
    fraction = None
    if amount is not None:
        fraction = amount / 100.0 if amount > 1.0 else amount
    known = [pid for pid in (part_ids or []) if isinstance(pid, str)]

    for action, pattern in _COMMAND_PATTERNS:
        if not pattern.search(text):
            continue
        if action == "explode":
            return validate_command({"action": "explode", "value": fraction if fraction is not None else 0.6}, known)
        if action == "slice":
            return validate_command({"action": "slice", "value": fraction if fraction is not None else 0.5}, known)
        if action == "isolate":
            target = next((pid for pid in known if pid in text), None)
            if target is None:
                words = [w for w in re.findall(r"[a-z0-9-]+", text)
                         if w not in ("isolate", "focus", "highlight", "show", "only", "the", "part")]
                for word in words:
                    target = next((pid for pid in known if word in pid), None)
                    if target:
                        break
            return validate_command(
                {"action": "isolate", "targetPartId": target or "all"}, known
            )
        if action == "palette":
            name = next((n for n in PALETTE_NAMES if n in text), None)
            if name:
                return validate_command({"action": "palette", "value": name}, known)
            hexmatch = re.search(r"#[0-9a-f]{3,6}\b", text)
            if hexmatch:
                return validate_command({"action": "palette", "value": hexmatch.group(0)}, known)
            return None
        if action == "rotate":
            axis = next((a for a in AXES if re.search(rf"\b{a}\b", text)), "y")
            degrees = amount if amount is not None else 45.0
            return validate_command(
                {"action": "rotate", "value": {"axis": axis, "degrees": degrees}}, known
            )
        if action == "scale":
            factor = amount if amount is not None else 1.25
            return validate_command({"action": "scale", "value": factor}, known)
        if action == "telemetry":
            return validate_command(
                {"action": "telemetry", "value": not re.search(r"\b(off|hide|no)\b", text)}, known
            )
        if action == "bloom":
            return validate_command(
                {"action": "bloom", "value": not re.search(r"\b(off|hide|no)\b", text)}, known
            )
        if action in ("reset", "demo"):
            return validate_command({"action": action}, known)
    return None


# --------------------------------------------------------------------------
# deterministic local blueprint (no keys, offline demo)
# --------------------------------------------------------------------------

def local_blueprint(prompt: str = "") -> dict:
    """Offline Mk-85 assembly: 24 detachable, animated mechanical parts."""
    parts = [
        {
            "id": "core", "name": "Palladium Plasma Core", "role": "core",
            "geometry": {"type": "octa_core", "params": {"radius": 0.68, "detail": 1}},
            "position": [0, 0.12, 0], "explodeVector": [0, 0.25, 0],
            "animation": {"type": "pulse", "axis": "y", "speed": 1.8, "minEmissive": 0.2, "maxEmissive": 1.1},
            "telemetry": "core · 42 MW", "material": "ice",
        },
        {
            "id": "plasma-inner", "name": "Inner Plasma Globe", "role": "shell",
            "geometry": {"type": "sphere", "params": {"radius": 0.94, "widthSegments": 24, "heightSegments": 16}},
            "position": [0, 0.12, 0], "explodeVector": [0, 0.45, 0],
            "animation": {"type": "oscillate", "axis": "y", "speed": 0.45, "amplitude": 0.04},
            "telemetry": "plasma · stable", "material": "cyan",
        },
        {
            "id": "plasma-lens", "name": "Plasma Lens", "role": "emitter",
            "geometry": {"type": "cylinder", "params": {"radiusTop": 0.38, "radiusBottom": 0.5, "height": 0.16, "radialSegments": 28}},
            "position": [0, 0.12, 0.62], "rotation": [HALF_PI, 0, 0],
            "explodeVector": [0, 0, 1.2], "telemetry": "lens · focus", "material": "white",
        },
        {
            "id": "gear-ring-a", "name": "Copper Gear Ring A", "role": "ring",
            "geometry": {"type": "gear_ring", "params": {"radius": 1.18, "tube": 0.075, "teeth": 24, "radialSegments": 8, "tubularSegments": 72}},
            "position": [0, 0.12, 0], "rotation": [HALF_PI, 0, 0],
            "explodeVector": [0, 0.8, 0],
            "animation": {"type": "spin", "axis": "z", "speed": 0.8},
            "telemetry": "ring a · +0.8", "material": "amber",
        },
        {
            "id": "gear-ring-b", "name": "Counter Ring B", "role": "ring",
            "geometry": {"type": "holo_ring", "params": {"radius": 1.46, "tube": 0.022, "radialSegments": 8, "tubularSegments": 80}},
            "position": [0, 0.12, 0], "rotation": [0, 0, HALF_PI],
            "explodeVector": [0, -0.8, 0],
            "animation": {"type": "spin", "axis": "z", "speed": -0.62},
            "telemetry": "ring b · −0.62", "material": "ice",
        },
        {
            "id": "gyro-x", "name": "Gyro Gimbal X", "role": "ring",
            "geometry": {"type": "gyro_gimbal", "params": {"radius": 1.72, "tube": 0.04, "radialSegments": 10, "tubularSegments": 80}},
            "position": [0, 0.12, 0], "rotation": [0.45, 0.2, 0.1],
            "explodeVector": [0.7, 0.3, 0.7],
            "animation": {"type": "spin", "axis": "y", "speed": 0.42},
            "telemetry": "gimbal x · +0.42", "material": "emerald",
        },
        {
            "id": "gyro-y", "name": "Gyro Gimbal Y", "role": "ring",
            "geometry": {"type": "gyro_gimbal", "params": {"radius": 1.94, "tube": 0.03, "radialSegments": 10, "tubularSegments": 80}},
            "position": [0, 0.12, 0], "rotation": [-0.4, 0.6, 0.2],
            "explodeVector": [-0.7, -0.3, 0.7],
            "animation": {"type": "spin", "axis": "x", "speed": -0.36},
            "telemetry": "gimbal y · −0.36", "material": "cyan",
        },
        {
            "id": "arc-segment", "name": "Segmented Containment Arc", "role": "ring",
            "geometry": {"type": "segmented_arc", "params": {"innerRadius": 2.02, "outerRadius": 2.2, "thetaSegments": 48, "thetaStart": 0.3, "thetaLength": 4.7}},
            "position": [0, 0.12, 0], "rotation": [-HALF_PI, 0, 0],
            "explodeVector": [0, 1.2, 0],
            "animation": {"type": "spin", "axis": "z", "speed": -0.28},
            "telemetry": "arc · 98%", "material": "white",
        },
        {
            "id": "housing-back", "name": "Housing Backplate", "role": "shell",
            "geometry": {"type": "cylinder", "params": {"radiusTop": 1.82, "radiusBottom": 1.95, "height": 0.22, "radialSegments": 40}},
            "position": [0, -0.14, -0.28], "rotation": [HALF_PI, 0, 0],
            "explodeVector": [0, 0, -1.2], "telemetry": "housing · 98%", "material": "ice",
        },
    ]
    for index in range(12):
        angle = (index / 12) * math.tau
        parts.append({
            "id": f"coil-{index + 1}", "name": f"Palladium Coil {index + 1:02d}", "role": "conduit",
            "geometry": {"type": "piston_rod", "params": {"radius": 0.075, "height": 0.64, "radialSegments": 14}},
            "position": [round(math.cos(angle) * 1.35, 3), 0.12, round(math.sin(angle) * 1.35, 3)],
            "rotation": [0, -angle, 0],
            "explodeVector": [round(math.cos(angle) * 1.9, 3), 0.3, round(math.sin(angle) * 1.9, 3)],
            "animation": {
                "type": "energyFlow" if index % 3 == 0 else "oscillate",
                "axis": "y", "speed": 0.65 + (index % 4) * 0.12, "amplitude": 0.08,
            },
            "telemetry": f"coil {index + 1} · 12 kV", "material": "amber" if index % 2 else "white",
        })
    for index, (x, z) in enumerate(((2.5, 0), (-2.5, 0))):
        parts.append({
            "id": f"emitter-{index + 1}", "name": f"Emitter Node {index + 1}", "role": "emitter",
            "geometry": {"type": "octa_core", "params": {"radius": 0.28, "detail": 1}},
            "position": [x, 1.1, z],
            "explodeVector": [x * 1.1, 1.2, 0],
            "animation": {"type": "orbit", "axis": "y", "radius": 0.26, "speed": 0.7 + index * 0.15},
            "telemetry": "emitter · sync", "material": "emerald",
        })
    title = _text(prompt, 40) or "Mk-85 Arc Reactor"
    return validate_blueprint({
        "title": title.title(),
        "scale": 1.0,
        "summary": "Mk-85 reactor: counter-rotating containment rings, twelve individually detachable coils and a pulsing plasma core.",
        "voiceLine": "Mk-85 Arc Reactor online. All twenty-four parts nominal.",
        "parts": parts,
    })


# --------------------------------------------------------------------------
# prompts (static and first: prompt caching keys off the prefix)
# --------------------------------------------------------------------------

BLUEPRINT_SYSTEM = """You are the KINETIC MECHANICAL ARCHITECT for Jyro, a Stark-industry
holographic workbench. You receive a short description (and optionally a sketch
summary) and return ONE JSON assembly. The renderer can only build the geometry
types below, so design within them. Every part is individually detachable and
finger-lockable, so the assembly must read as a real machine when separated.

Coordinate space: x right, y up, z toward the viewer, origin at the model centre,
model fits inside +/-6 units. Keep the body inside +/-3.5.

Return JSON only, exactly this shape:
{
  "title": "2-4 words",
  "scale": 0.2-5,
  "summary": "one sentence",
  "voiceLine": "short spoken confirmation",
  "parts": [
    {
      "id": "unique-slug",
      "name": "Human engineering name",
      "parentId": "optional parent id",
      "geometry": {"type": "...", "params": {}},
      "position": [x, y, z],
      "rotation": [x, y, z],
      "scale": [x, y, z],
      "explodeVector": [x, y, z],
      "role": "core|shell|ring|conduit|strut|emitter|hud",
      "animation": {"type": "spin|oscillate|orbit|pulse|energyFlow|bob", "axis": "x|y|z", "speed": 0.1-3, "amplitude": 0-2, "radius": 0-4, "phase": -6.28-6.28, "minEmissive": 0-2, "maxEmissive": 0-3},
      "telemetry": "short label, at most 5 words",
      "detachable": true
    }
  ]
}

Geometry params (only these keys are read):
- box: width, height, depth
- sphere: radius, widthSegments, heightSegments
- cylinder: radiusTop, radiusBottom, height, radialSegments
- cone: radius, height, radialSegments
- torus: radius, tube, radialSegments, tubularSegments
- octahedron / icosahedron: radius, detail
- ring: innerRadius, outerRadius, thetaSegments
- tube / conduit_tube: points [[x,y,z],...], radius, tubularSegments
- lathe: points [[radius,y],...], segments
- gear_ring: radius, tube, teeth, radialSegments, tubularSegments
- segmented_arc: innerRadius, outerRadius, thetaSegments, thetaStart, thetaLength
- turbine_blade_array: radius, height, blades, hubRadius
- piston_rod: radius, height, radialSegments
- beveled_plate: width, height, depth
- gyro_gimbal: radius, tube, radialSegments, tubularSegments
- octa_core: radius, detail
- holo_ring: radius, tube, radialSegments, tubularSegments
- capsule: radius, length, capSegments, radialSegments

Design rules:
- 14 to 24 named, individually detachable sub-parts. NEVER return 3-5 boxes.
- Build an Iron-Man-caliber assembly with a clear primary silhouette, then
  secondary volumes, then small greebles: core, concentric rings, struts,
  blades/fins, outer armor plates, conduits, orbiting modules.
- At least 50% of the parts MUST have a real animation track. Use:
  spin for counter-rotating rings/turbines/rotors; oscillate for pistons/vents/
  floating armor; orbit for emitter drones; pulse for energy cores; energyFlow
  for conduits and light bands.
- Give every part a non-zero explodeVector pointing away from the centre, so
  explode view separates every part along its engineering vector.
- Counter-rotate paired rings with opposite spin speeds. Use phase offsets so a
  set of blades does not move in lockstep.
- Vary geometry: pair curved shells with boxy struts, use conduit_tube for
  conduits and lathe for nozzles or caps. At least three distinct silhouette layers.
- Use parentId only when a part should inherit another part's transform.
- Telemetry labels are short and mechanical: "core · 42 MW", "gimbal · +0.7".
- Set detachable true on every part.
- Never emit prose, markdown, code or a JavaScript expression. JSON only."""

VFX_SYSTEM = """You are the VFX DIRECTOR for Air3D, a volumetric hologram renderer.
Given a hologram description, choose the light field. Return JSON only:
{
  "palette": {"primary": "#rrggbb", "secondary": "#rrggbb", "accent": "#rrggbb"},
  "fresnelPower": 0.5-6,
  "fresnelIntensity": 0-3,
  "scanlineDensity": 0-120,
  "scanlineSpeed": 0-10,
  "flickerAmount": 0-1,
  "particleRingCount": 0-4,
  "bloomStrength": 0-3,
  "wireframeOpacity": 0-1
}
Rules:
- Dark secondary, bright primary, hotter accent.
- Machinery reads cyan or amber; organic reads emerald.
- Keep scanlineDensity under 60 and flickerAmount under 0.3 for calm subjects.
- JSON only, no prose."""

VISION_SYSTEM = """You read a single air-sketch image drawn by a fingertip on a
webcam. Describe only the silhouette and structure that is actually visible, in
at most 60 words: what the outline resembles, its symmetry, the main volumes and
any holes or handles. Do not invent details. Plain text, no JSON, no markdown."""

COMMAND_SYSTEM = """You route short hologram commands to strict JSON actions.
Return JSON only, one of:
{"action":"explode","value":0.0-1.0,"voiceLine":"..."}
{"action":"slice","value":0.0-1.0,"voiceLine":"..."}
{"action":"isolate","targetPartId":"<one of the given ids or all>","voiceLine":"..."}
{"action":"palette","value":"cyan|amber|emerald|auto|#rrggbb","voiceLine":"..."}
{"action":"rotate","value":{"axis":"x|y|z","degrees":-360..360},"voiceLine":"..."}
{"action":"scale","value":0.2-4.0,"voiceLine":"..."}
{"action":"telemetry","value":true|false,"voiceLine":"..."}
{"action":"bloom","value":true|false,"voiceLine":"..."}
{"action":"reset","voiceLine":"..."}
{"action":"demo","voiceLine":"..."}
Rules:
- targetPartId must be one of the ids in the user message.
- "top half" for slice means value 0.5. "60%" for explode means value 0.6.
- Never return prose. JSON only."""


# --------------------------------------------------------------------------
# agent plumbing
# --------------------------------------------------------------------------

def _extract_json(text: str) -> dict:
    text = (text or "").strip()
    if text.startswith("```"):
        text = text.split("```")[1]
        text = text[4:] if text.lower().startswith("json") else text
    start, end = text.find("{"), text.rfind("}")
    if start == -1 or end == -1:
        raise HologramError("the model returned no JSON object")
    try:
        value = json.loads(text[start:end + 1])
    except json.JSONDecodeError as exc:
        raise HologramError(f"the model returned invalid JSON: {exc.msg}") from exc
    if not isinstance(value, dict):
        raise HologramError("the model returned JSON that is not an object")
    return value


def _message_text(payload) -> str:
    try:
        content = payload["choices"][0]["message"].get("content")
    except (KeyError, IndexError, TypeError, AttributeError) as exc:
        raise HologramError("Groq returned a malformed completion") from exc
    if isinstance(content, list):  # some models answer with content parts
        content = "".join(part.get("text", "") for part in content if isinstance(part, dict))
    if not isinstance(content, str) or not content.strip():
        raise HologramError("Groq returned an empty completion")
    return content


def _chat_json(pool, model, system, user, *, timeout, temperature=0.5, max_tokens=4096,
               validate=None):
    """One JSON-mode call, with one repair retry on invalid JSON/schema."""
    messages = [
        {"role": "system", "content": system},  # static prefix: keeps cache hits
        {"role": "user", "content": user},
    ]
    last = None
    for attempt in (0, 1):
        try:
            result = pool.chat(
                messages=messages,
                model=model,
                temperature=temperature,
                max_tokens=max_tokens,
                json_mode=True,
                timeout=timeout,
            )
            value = _extract_json(_message_text(result["payload"]))
            return (validate(value) if validate else value), result
        except HologramError as exc:
            last = exc
            if attempt == 0:
                messages = messages[:1] + [{
                    "role": "user",
                    "content": user + "\n\nYour previous answer was rejected: "
                              + str(exc) + ". Return ONE valid JSON object only.",
                }]
        except GroqHTTPError as exc:
            if exc.status == 400 and attempt == 0:
                # a model that rejects response_format still answers JSON
                result = pool.chat(
                    messages=messages, model=model, temperature=temperature,
                    max_tokens=max_tokens, json_mode=False, timeout=timeout,
                )
                value = _extract_json(_message_text(result["payload"]))
                return (validate(value) if validate else value), result
            raise
    raise last or HologramError("the model did not return usable JSON")


def _vision_brief(pool, sketch_data_url, prompt) -> str:
    result = pool.chat(
        messages=[
            {"role": "system", "content": VISION_SYSTEM},
            {"role": "user", "content": [
                {"type": "text", "text": "Air sketch" + (f" for: {prompt}" if prompt else "")},
                {"type": "image_url", "image_url": {"url": sketch_data_url}},
            ]},
        ],
        model=VISION_MODEL,
        temperature=0.2,
        max_tokens=220,
        json_mode=False,
        timeout=VISION_SECONDS,
        attempts=1,
    )
    text = _message_text(result["payload"]).strip()
    return text[:600]


def _stroke_summary(data) -> str:
    strokes = air3d.parse_strokes(data.get("strokes"))
    if not strokes:
        return ""
    aspect = _num(data.get("aspect"), 1.6, 0.2, 5.0)
    return air3d.describe_strokes(strokes, aspect)


def _architect_user(prompt, brief, stroke_text, depth, mode):
    lines = [f"Object: {prompt or 'a compact sci-fi machine'}"]
    if brief:
        lines.append(f"Sketch silhouette (vision): {brief}")
    if stroke_text:
        lines.append("Air-stroke summary:\n" + stroke_text)
    lines.append(f"Drawing depth hint: {depth:+.2f}. Current mode: {mode or 'draw'}.")
    lines.append("Return the blueprint JSON now.")
    return "\n\n".join(lines)


def _vfx_user(prompt, brief):
    text = f"Object: {prompt or 'a compact sci-fi machine'}"
    if brief:
        text += f"\nSilhouette: {brief}"
    return text + "\n\nReturn the VFX JSON now."


def _meta(started, used_parallel, slots, degraded, notes):
    return {
        "usedParallel": bool(used_parallel),
        "latencyMs": int((time.time() - started) * 1000),
        "keySlotsUsed": sorted({slot for slot in slots if slot}),
        "degraded": bool(degraded),
        "notes": notes,
    }


def _local_payload(prompt, started, *, reason="", used_parallel=False, slots=(), degraded=True):
    notes = [reason] if reason else []
    return {
        "blueprint": local_blueprint(prompt),
        "vfx": validate_vfx({}),
        "source": "local",
        "model": None,
        "meta": _meta(started, used_parallel, slots, degraded, notes),
    }


def generate_hologram(data: dict, header_key: str = "", pool=None) -> dict:
    """Two agents in parallel on distinct keys, with a deterministic fallback."""
    started = time.time()
    prompt = _text(data.get("prompt"), MAX_PROMPT)
    depth = _num(data.get("depth"), 0.0, -1.0, 1.0)
    mode = _text(data.get("currentMode"), 24)
    sketch = data.get("sketchDataUrl") if isinstance(data.get("sketchDataUrl"), str) else ""
    pool = pool if pool is not None else groq_pool.pool_for(header_key)

    if len(pool) == 0:
        return _local_payload(prompt, started, reason="no Groq keys configured")

    stroke_text = _stroke_summary(data)
    notes: list[str] = []
    brief = ""
    slots: list[str] = []
    if sketch and VISION_MODEL:
        try:
            brief = _vision_brief(pool, sketch, prompt)
        except (GroqHTTPError, GroqUnavailable, HologramError) as exc:
            notes.append("vision: " + pool.redact(str(exc))[:160])

    used_parallel = True
    with ThreadPoolExecutor(max_workers=2) as executor:
        architect = executor.submit(
            _chat_json, pool, ARCHITECT_MODEL, BLUEPRINT_SYSTEM,
            _architect_user(prompt, brief, stroke_text, depth, mode),
            timeout=ARCHITECT_SECONDS, temperature=0.5, max_tokens=6144,
            validate=lambda raw: validate_blueprint(
                raw, fallback_title=prompt or "Untitled hologram"
            ),
        )
        director = executor.submit(
            _chat_json, pool, FAST_MODEL, VFX_SYSTEM, _vfx_user(prompt, brief),
            timeout=VFX_SECONDS, temperature=0.5, max_tokens=600,
            validate=validate_vfx,
        )

        blueprint = None
        try:
            blueprint, result = architect.result()
            slots.append(result["slot"])
        except (GroqHTTPError, GroqUnavailable, HologramError) as exc:
            notes.append("architect: " + pool.redact(str(exc))[:200])

        vfx = None
        try:
            vfx, result = director.result()
            slots.append(result["slot"])
        except (GroqHTTPError, GroqUnavailable, HologramError) as exc:
            notes.append("vfx: " + pool.redact(str(exc))[:200])
            vfx = validate_vfx({})

    if blueprint is None:
        return _local_payload(
            prompt, started, reason="; ".join(notes) or "agents unavailable",
            used_parallel=used_parallel, slots=slots,
        )
    return {
        "blueprint": blueprint,
        "vfx": vfx,
        "source": "groq",
        "model": ARCHITECT_MODEL,
        "meta": _meta(
            started, used_parallel, slots,
            any(not note.startswith("vision:") for note in notes), notes,
        ),
    }


def route_command(data: dict, header_key: str = "", pool=None) -> dict:
    command = _text(data.get("command"), 160)
    part_ids = [pid for pid in (data.get("partIds") or []) if isinstance(pid, str)][:MAX_PARTS]
    started = time.time()
    pool = pool if pool is not None else groq_pool.pool_for(header_key)

    fallback = parse_command(command, part_ids)
    if len(pool):
        try:
            action, result = _chat_json(
                pool, FAST_MODEL, COMMAND_SYSTEM,
                f"Known part ids: {json.dumps(part_ids)}\nCommand: {command}\nReturn JSON now.",
                timeout=min(12.0, VFX_SECONDS), temperature=0.1, max_tokens=300,
                validate=lambda raw: validate_command(raw, part_ids),
            )
            action["source"] = "groq"
            action["ms"] = int((time.time() - started) * 1000)
            return action
        except (GroqHTTPError, GroqUnavailable, HologramError):
            pass
    if fallback is None:
        raise HologramError(f"could not map {command!r} to an action")
    fallback["source"] = "local"
    fallback["ms"] = int((time.time() - started) * 1000)
    return fallback


# --------------------------------------------------------------------------
# voice (optional, guarded)
# --------------------------------------------------------------------------

def _multipart(fields: dict, files: dict) -> tuple[bytes, str]:
    boundary = "----air3d" + str(int(time.time() * 1000))
    chunks: list[bytes] = []
    for name, value in fields.items():
        chunks.append(
            f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"\r\n\r\n{value}\r\n'.encode()
        )
    for name, (filename, content, ctype) in files.items():
        chunks.append(
            f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"; '
            f'filename="{filename}"\r\nContent-Type: {ctype}\r\n\r\n'.encode()
            + content + b"\r\n"
        )
    chunks.append(f"--{boundary}--\r\n".encode())
    return b"".join(chunks), f"multipart/form-data; boundary={boundary}"


def _audio_bytes(data_url: str) -> tuple[bytes, str]:
    match = re.match(r"^data:(audio/[a-z0-9.+-]+);base64,(.+)$", data_url, re.I | re.S)
    if not match:
        raise HologramError("audio must be a base64 audio data URL")
    try:
        raw = base64.b64decode(match.group(2), validate=True)
    except Exception as exc:
        raise HologramError("audio data URL is not valid base64") from exc
    if len(raw) > 4 * 1024 * 1024:
        raise HologramError("audio is larger than 4 MB")
    return raw, match.group(1)


def voice_payload(data: dict, header_key: str = "", pool=None):
    """Return ("audio", bytes, mime) for TTS or ("json", dict) for a transcript."""
    pool = pool if pool is not None else groq_pool.pool_for(header_key)
    if len(pool) == 0:
        raise VoiceUnavailable("voice needs a Groq key")
    if isinstance(data.get("text"), str) and data["text"].strip():
        text = _text(data["text"], 300)
        voice = _text(data.get("voice"), 32) or "troy"
        body = json.dumps({
            "model": TTS_MODEL, "input": text, "voice": voice, "response_format": "mp3",
        }).encode()
        audio, _slot = pool.request_raw(
            "/audio/speech", body, content_type="application/json", timeout=20.0
        )
        return "audio", audio, "audio/mpeg"
    if isinstance(data.get("audio"), str) and data["audio"].strip():
        raw, ctype = _audio_bytes(data["audio"])
        ext = "wav" if "wav" in ctype else "webm" if "webm" in ctype else "ogg" if "ogg" in ctype else "mp3"
        body, content_type = _multipart(
            {"model": WHISPER_MODEL, "response_format": "json"},
            {"file": (f"voice.{ext}", raw, ctype)},
        )
        payload, _slot = pool.request_raw(
            "/audio/transcriptions", body, content_type=content_type, timeout=25.0
        )
        try:
            text = json.loads(payload).get("text", "")
        except Exception as exc:
            raise HologramError("Groq returned an unreadable transcript") from exc
        return "json", {"text": _text(text, 500), "model": WHISPER_MODEL}
    raise HologramError("send either text (for speech) or audio (for transcription)")


# --------------------------------------------------------------------------
# request validation, limiters and status
# --------------------------------------------------------------------------

def validate_hologram_request(data) -> str:
    if not isinstance(data, dict):
        return "body must be a JSON object"
    prompt = data.get("prompt")
    if prompt is not None and not isinstance(prompt, str):
        return "prompt must be text"
    if isinstance(prompt, str) and len(prompt) > MAX_PROMPT:
        return f"prompt is too long (max {MAX_PROMPT} characters)"
    depth = data.get("depth")
    if depth is not None and (not isinstance(depth, (int, float)) or isinstance(depth, bool)):
        return "depth must be a number"
    mode = data.get("currentMode")
    if mode is not None and not isinstance(mode, str):
        return "currentMode must be text"
    sketch = data.get("sketchDataUrl")
    if sketch is not None:
        if not isinstance(sketch, str):
            return "sketchDataUrl must be a string"
        if len(sketch) > MAX_SKETCH_CHARS:
            return "sketchDataUrl is too large"
        if not re.match(r"^data:image/(png|jpe?g|webp);base64,", sketch, re.I):
            return "sketchDataUrl must be a base64 png, jpeg or webp data URL"
    strokes = data.get("strokes")
    if strokes is not None:
        problem = air3d.validate_request({"strokes": strokes})
        if problem:
            return problem
    return ""


def validate_command_request(data) -> str:
    if not isinstance(data, dict):
        return "body must be a JSON object"
    command = data.get("command")
    if not isinstance(command, str) or not command.strip():
        return "command must be non-empty text"
    if len(command) > 160:
        return "command is too long (max 160 characters)"
    part_ids = data.get("partIds")
    if part_ids is not None:
        if not isinstance(part_ids, list):
            return "partIds must be a list"
        if len(part_ids) > MAX_PARTS:
            return f"too many partIds (max {MAX_PARTS})"
        for pid in part_ids:
            if not isinstance(pid, str) or len(pid) > 64:
                return "each partId must be a short string"
    return ""


def validate_voice_request(data) -> str:
    if not isinstance(data, dict):
        return "body must be a JSON object"
    text = data.get("text")
    audio = data.get("audio")
    if text is None and audio is None:
        return "send text (speech) or audio (transcription)"
    if text is not None and (not isinstance(text, str) or len(text) > 300):
        return "text must be at most 300 characters"
    if audio is not None and not isinstance(audio, str):
        return "audio must be a data URL string"
    return ""


HOLOGRAM_LIMITER = air3d.RateLimiter(
    int(os.environ.get("HOLOGRAM_RATE_PER_MINUTE", "12"))
)
COMMAND_LIMITER = air3d.RateLimiter(
    int(os.environ.get("COMMAND_RATE_PER_MINUTE", "60"))
)
VOICE_LIMITER = air3d.RateLimiter(
    int(os.environ.get("VOICE_RATE_PER_MINUTE", "20"))
)


def status_payload() -> dict:
    server = groq_pool.server_keys()
    return {
        "hologram": True,
        "version": VERSION,
        "server_keys": len(server),
        "models": {
            "architect": ARCHITECT_MODEL,
            "fast": FAST_MODEL,
            "vision": VISION_MODEL or None,
            "whisper": WHISPER_MODEL,
            "tts": TTS_MODEL,
        },
        "limits": {
            "parts": MAX_PARTS,
            "prompt_chars": MAX_PROMPT,
            "hologram_per_minute": HOLOGRAM_LIMITER.limit,
            "command_per_minute": COMMAND_LIMITER.limit,
        },
    }
