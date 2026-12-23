"""Surgical JSON-patch engine for hologram scene graphs.

The model returns a small list of whitelisted operations against the live part
ids; it never regenerates the model. Every number, id, material and geometry is
validated and clamped here before the browser applies it. Keys come from the
same ``GROQ_API_KEYS`` round-robin pool as the other agents.
"""

from __future__ import annotations

import json
import os
import re
import time

from . import air3d, groq_pool
from .groq_pool import GroqHTTPError, GroqUnavailable
from .hologram import HologramError, FAST_MODEL, _chat_json, _text, _vec

VERSION = "1.0.0"
MAX_BODY = 64 * 1024
MAX_INSTRUCTION = 280
MAX_OPS = 8
MAX_SCENE_PARTS = 48
MAX_VOICE = 120

PATCH_OPS = ("update_node", "add_node", "remove_node", "set_material", "transform")
MATERIALS = ("cyan", "ice", "amber", "emerald", "magenta", "white")
ROLES = ("core", "shell", "ring", "conduit", "strut", "emitter", "hud")
GEOMETRY_TYPES = (
    "box", "sphere", "cylinder", "cone", "torus",
    "octahedron", "icosahedron", "ring", "tube", "lathe",
)

PATCH_SYSTEM = """You are the SURGICAL PATCH AGENT for a holographic CAD scene.
Edit only what the instruction asks. Never regenerate the whole model.
Return JSON only:
{"ops":[ ... ], "voiceLine":"short confirmation"}
Allowed ops, 1 to 5:
{"op":"transform","nodeId":"<existing id>","position":[x,y,z],"rotation":[rx,ry,rz],"scale":[sx,sy,sz]}
{"op":"set_material","nodeId":"<existing id>","material":"cyan|ice|amber|emerald|magenta|white"}
{"op":"update_node","nodeId":"<existing id>","patch":{"name":"...","telemetry":"...","role":"core|shell|ring|conduit|strut|emitter|hud","explodeVector":[x,y,z]}}
{"op":"remove_node","nodeId":"<existing id>"}
{"op":"add_node","node":{"id":"short-id","name":"...","geometry":{"type":"box|sphere|cylinder|cone|torus|octahedron|icosahedron|ring|tube|lathe","params":{...}},"position":[x,y,z],"rotation":[rx,ry,rz],"scale":[sx,sy,sz],"material":"cyan"}}
Rules:
- nodeId MUST be one of the scene ids in the user message.
- Prefer the selected part when the instruction says "this", "it" or "the part".
- Distances are scene units (model is roughly 8 units tall). Rotations are radians.
- Omit fields you do not change. JSON only, no prose, no markdown."""


def validate_patch_request(data) -> str:
    if not isinstance(data, dict):
        return "body must be a JSON object"
    instruction = data.get("instruction")
    if not isinstance(instruction, str) or not instruction.strip():
        return "instruction must be non-empty text"
    if len(instruction) > MAX_INSTRUCTION:
        return f"instruction is too long (max {MAX_INSTRUCTION} characters)"
    selected = data.get("selectedPartId")
    if selected is not None and (not isinstance(selected, str) or len(selected) > 64):
        return "selectedPartId must be a short string"
    summary = data.get("sceneSummary")
    if summary is not None:
        if not isinstance(summary, dict):
            return "sceneSummary must be an object"
        parts = summary.get("parts")
        if parts is not None:
            if not isinstance(parts, list):
                return "sceneSummary.parts must be a list"
            if len(parts) > MAX_SCENE_PARTS:
                return f"too many scene parts (max {MAX_SCENE_PARTS})"
            for part in parts:
                if not isinstance(part, dict):
                    return "each scene part must be an object"
                if not isinstance(part.get("id"), str) or not part["id"]:
                    return "each scene part needs an id"
                if len(part["id"]) > 64:
                    return "scene part ids must be short strings"
        try:
            size = len(json.dumps(summary))
        except (TypeError, ValueError):
            return "sceneSummary must be serialisable"
        if size > 24_000:
            return "sceneSummary is too large"
    return ""


def _part_ids(summary) -> list[str]:
    if not isinstance(summary, dict):
        return []
    ids = []
    for part in summary.get("parts") or []:
        if isinstance(part, dict) and isinstance(part.get("id"), str) and part["id"]:
            ids.append(part["id"])
    return ids[:MAX_SCENE_PARTS]


def _material(value):
    text = str(value or "").strip().lower()
    return text if text in MATERIALS else None


def _clean_node(raw, ids):
    if not isinstance(raw, dict):
        raise HologramError("add_node needs a node object")
    geometry = air3d_hologram_geometry(raw.get("geometry"))
    if geometry is None:
        raise HologramError("add_node geometry.type is not supported")
    node_id = _slug_id(raw.get("id"), "node")
    if node_id in ids:
        suffix = 2
        base = node_id
        while f"{base}-{suffix}" in ids:
            suffix += 1
        node_id = f"{base}-{suffix}"
    parent = raw.get("parentId")
    parent = _slug_id(parent, "") if isinstance(parent, str) else ""
    if parent not in ids or parent == node_id:
        parent = None
    role = str(raw.get("role") or "shell").lower()
    material = _material(raw.get("material"))
    animation = _animation(raw.get("animation"))
    return {
        "id": node_id,
        "name": _text(raw.get("name") or node_id, 48),
        "parentId": parent,
        "geometry": geometry,
        "position": _vec(raw.get("position"), [0.0, 0.0, 0.0], -air3d_hologram_bound(), air3d_hologram_bound()),
        "rotation": _vec(raw.get("rotation"), [0.0, 0.0, 0.0], -12.6, 12.6),
        "scale": [max(0.05, min(12.0, n)) for n in _vec(raw.get("scale"), [1.0, 1.0, 1.0], 0.05, 12.0)],
        "explodeVector": _vec(raw.get("explodeVector"), [0.0, 0.0, 0.0], -8.0, 8.0),
        "role": role if role in ROLES else "shell",
        "animation": animation,
        "telemetry": _text(raw.get("telemetry"), 48) or None,
        "material": material,
    }


def air3d_hologram_geometry(raw):
    from . import hologram
    return hologram._geometry(raw)


def air3d_hologram_bound():
    from . import hologram
    return hologram.BOUND


def _animation(raw):
    from . import hologram
    return hologram._animation(raw)


def _slug_id(value, fallback):
    text = re.sub(r"[^a-z0-9_-]+", "-", str(value or "").strip().lower()).strip("-")
    return text[:32] or fallback


def _normalise_op(raw, ids):
    if not isinstance(raw, dict):
        raise HologramError("each op must be an object")
    op = str(raw.get("op") or "").strip().lower()
    if op not in PATCH_OPS:
        raise HologramError(f"unknown op {op!r}")
    if op == "add_node":
        node = _clean_node(raw.get("node") if isinstance(raw.get("node"), dict) else raw, ids)
        return {"op": op, "node": node}
    node_id = raw.get("nodeId")
    if not isinstance(node_id, str) or node_id not in ids:
        raise HologramError(f"{op} needs a nodeId from this scene")

    if op == "remove_node":
        return {"op": op, "nodeId": node_id}
    if op == "set_material":
        material = _material(raw.get("material"))
        if not material:
            raise HologramError("set_material needs a whitelisted material")
        return {"op": op, "nodeId": node_id, "material": material}
    if op == "transform":
        out = {"op": op, "nodeId": node_id}
        if raw.get("position") is not None:
            out["position"] = _vec(raw.get("position"), [0.0, 0.0, 0.0], -air3d_hologram_bound(), air3d_hologram_bound())
        if raw.get("rotation") is not None:
            out["rotation"] = _vec(raw.get("rotation"), [0.0, 0.0, 0.0], -12.6, 12.6)
        if raw.get("scale") is not None:
            out["scale"] = [max(0.05, min(12.0, n)) for n in _vec(raw.get("scale"), [1.0, 1.0, 1.0], 0.05, 12.0)]
        if not any(key in out for key in ("position", "rotation", "scale")):
            raise HologramError("transform needs position, rotation or scale")
        return out

    patch_raw = raw.get("patch") if isinstance(raw.get("patch"), dict) else {}
    patch = {}
    if "name" in patch_raw:
        patch["name"] = _text(patch_raw.get("name"), 48)
    if "telemetry" in patch_raw:
        patch["telemetry"] = _text(patch_raw.get("telemetry"), 48) or None
    if "role" in patch_raw and str(patch_raw.get("role")).lower() in ROLES:
        patch["role"] = str(patch_raw.get("role")).lower()
    if "material" in patch_raw and _material(patch_raw.get("material")):
        patch["material"] = _material(patch_raw.get("material"))
    if "explodeVector" in patch_raw:
        patch["explodeVector"] = _vec(patch_raw.get("explodeVector"), [0.0, 0.0, 0.0], -8.0, 8.0)
    if "animation" in patch_raw:
        patch["animation"] = _animation(patch_raw.get("animation"))
    if not patch:
        raise HologramError("update_node changed nothing")
    return {"op": op, "nodeId": node_id, "patch": patch}


def validate_patch_result(raw, part_ids) -> dict:
    if not isinstance(raw, dict):
        raise HologramError("patch result must be a JSON object")
    ops = raw.get("ops")
    if not isinstance(ops, list) or not ops:
        raise HologramError("patch result needs a non-empty ops list")
    if len(ops) > MAX_OPS:
        raise HologramError(f"too many ops (max {MAX_OPS})")
    known = {str(pid) for pid in (part_ids or []) if isinstance(pid, str)}
    clean = [_normalise_op(op, known) for op in ops]
    return {
        "ops": clean,
        "voiceLine": _text(raw.get("voiceLine"), MAX_VOICE) or "Patch applied.",
    }


# --------------------------------------------------------------------------
# deterministic local patcher (no keys, offline demo, or a model failure)
# --------------------------------------------------------------------------

def _find_target(text, selected, part_ids, summary):
    by_name = {}
    for part in (summary or {}).get("parts") or []:
        pid = part.get("id")
        if isinstance(pid, str):
            by_name[str(part.get("name") or "").lower()] = pid
    for pid in part_ids:
        if re.search(rf"\b{re.escape(pid)}\b", text):
            return pid
    for name, pid in by_name.items():
        if not name:
            continue
        if name in text or any(word in text for word in name.split() if len(word) > 3):
            return pid
    for part in (summary or {}).get("parts") or []:
        role = str(part.get("role") or "").lower()
        pid = part.get("id")
        if role and re.search(rf"\b{re.escape(role)}\b", text) and pid in part_ids:
            return pid
    if selected in part_ids:
        return selected
    return part_ids[0] if part_ids else None


def _part_position(summary, part_id):
    for part in (summary or {}).get("parts") or []:
        if part.get("id") == part_id:
            pos = part.get("position")
            if isinstance(pos, list) and len(pos) == 3:
                return [_num(pos[i], 0.0, -12, 12) for i in range(3)]
    return [0.0, 0.0, 0.0]


def _num(value, default, lo, hi):
    try:
        out = float(value)
    except (TypeError, ValueError):
        return default
    return max(lo, min(hi, out))


_LOCAL_PATTERNS = {
    "remove": re.compile(r"\b(remove|delete|erase|drop)\b"),
    "add": re.compile(r"\b(add|create|insert|attach)\b"),
    "rename": re.compile(r"\b(rename|call it|name it|called)\b"),
    "scale": re.compile(r"\b(scale|bigger|smaller|larger|shrink|grow|double|half)\b"),
    "rotate": re.compile(r"\b(rotate|turn|tilt|spin)\b"),
    "move": re.compile(r"\b(move|shift|nudge|push|slide)\b"),
    "material": re.compile(r"\b(material|paint|colou?r|make|finish|alloy)\b"),
}

_MATERIAL_WORDS = (
    ("emerald", ("emerald", "green")),
    ("amber", ("amber", "orange", "gold")),
    ("magenta", ("magenta", "pink", "red")),
    ("ice", ("ice", "blue", "pale")),
    ("white", ("white", "bright")),
    ("cyan", ("cyan", "teal")),
)

_GEOMETRY_WORDS = (
    ("sphere", ("sphere", "ball", "orb")),
    ("cylinder", ("cylinder", "tube", "coil")),
    ("cone", ("cone", "spike", "nose")),
    ("torus", ("torus", "ring", "donut")),
    ("icosahedron", ("icosahedron", "crystal")),
    ("octahedron", ("octahedron", "diamond")),
    ("box", ("box", "cube", "plate")),
)


def local_patch(instruction, selected_part_id, part_ids, summary=None):
    text = str(instruction or "").strip().lower()
    if not text:
        return None
    target = _find_target(text, selected_part_id, part_ids, summary)
    ops = []
    notes = []

    if _LOCAL_PATTERNS["remove"].search(text) and target:
        ops.append({"op": "remove_node", "nodeId": target})
        notes.append("removed")

    if _LOCAL_PATTERNS["add"].search(text):
        gtype = next((name for name, words in _GEOMETRY_WORDS if any(w in text for w in words)), "sphere")
        base = _part_position(summary, target)
        lift = 1.4 if re.search(r"\b(above|over|top)\b", text) else 0.0
        drop = 1.4 if re.search(r"\b(below|under|beneath)\b", text) else 0.0
        node = {
            "id": gtype,
            "name": gtype.capitalize(),
            "geometry": {"type": gtype, "params": {}},
            "position": [base[0] + (0.0 if lift or drop else 1.4), base[1] + lift - drop, base[2]],
            "material": "cyan",
        }
        ops.append({"op": "add_node", "node": node})
        notes.append(f"added {gtype}")

    if _LOCAL_PATTERNS["material"].search(text):
        material = next((name for name, words in _MATERIAL_WORDS if any(w in text for w in words)), None)
        if material and target:
            ops.append({"op": "set_material", "nodeId": target, "material": material})
            notes.append(material)

    if _LOCAL_PATTERNS["rename"].search(text) and target:
        match = re.search(
            r"(?:rename(?: [a-z0-9_-]+)? to|call it|name it|called)\s+[\"']?([a-z0-9 _-]{2,40})",
            text,
        )
        if match:
            name = match.group(1).strip().title()[:48]
            ops.append({"op": "update_node", "nodeId": target, "patch": {"name": name}})
            notes.append("renamed")

    if _LOCAL_PATTERNS["scale"].search(text) and target:
        factor = 1.2
        if "smaller" in text or "shrink" in text:
            factor = 0.8
        elif "bigger" in text or "larger" in text or "grow" in text:
            factor = 1.25
        elif "double" in text:
            factor = 2.0
        elif "half" in text:
            factor = 0.5
        number = re.search(r"(-?\d+(?:\.\d+)?)", text)
        if number:
            value = float(number.group(1))
            factor = value if value > 0 else factor
        ops.append({
            "op": "transform", "nodeId": target,
            "scale": [round(factor, 3)] * 3,
        })
        notes.append(f"scale ×{factor}")

    if _LOCAL_PATTERNS["rotate"].search(text) and target:
        axis = next((a for a in ("x", "y", "z") if re.search(rf"\b{a}\b", text)), "y")
        number = re.search(r"(-?\d+(?:\.\d+)?)", text)
        degrees = float(number.group(1)) if number else 45.0
        rotation = [0.0, 0.0, 0.0]
        rotation["xyz".index(axis)] = round(degrees * 3.141592653589793 / 180, 4)
        ops.append({"op": "transform", "nodeId": target, "rotation": rotation})
        notes.append(f"rotate {axis} {degrees:g}°")

    if _LOCAL_PATTERNS["move"].search(text) and target:
        axis = 1 if re.search(r"\b(up|raise)\b", text) else 0
        direction = -1 if re.search(r"\b(left|down|back)\b", text) else 1
        number = re.search(r"(-?\d+(?:\.\d+)?)", text)
        distance = float(number.group(1)) if number else 0.4
        base = _part_position(summary, target)
        base[axis] = round(base[axis] + direction * distance, 3)
        ops.append({"op": "transform", "nodeId": target, "position": base})
        notes.append("moved")

    if not ops:
        return None
    ops = ops[:5]
    voice = "Patch: " + ", ".join(notes) + "."
    try:
        return validate_patch_result({"ops": ops, "voiceLine": voice}, part_ids)
    except HologramError:
        return None


# --------------------------------------------------------------------------
# generation
# --------------------------------------------------------------------------

def _meta(started, slots, degraded, notes):
    return {
        "latencyMs": int((time.time() - started) * 1000),
        "keySlotsUsed": sorted({slot for slot in slots if slot}),
        "degraded": bool(degraded),
        "notes": notes,
    }


def generate_patch(data: dict, header_key: str = "", pool=None) -> dict:
    started = time.time()
    instruction = _text(data.get("instruction"), MAX_INSTRUCTION)
    summary = data.get("sceneSummary") if isinstance(data.get("sceneSummary"), dict) else {}
    part_ids = _part_ids(summary)
    selected = data.get("selectedPartId") if isinstance(data.get("selectedPartId"), str) else None
    if selected and selected not in part_ids:
        selected = None
    pool = pool if pool is not None else groq_pool.pool_for(header_key)

    fallback = local_patch(instruction, selected, part_ids, summary)
    notes: list[str] = []
    slots: list[str] = []
    if len(pool):
        user = (
            f"Selected part: {selected or 'none'}\n"
            f"Scene: {json.dumps(summary, separators=(',', ':'))[:20000]}\n"
            f"Instruction: {instruction}\nReturn the patch JSON now."
        )
        try:
            result, call = _chat_json(
                pool, FAST_MODEL, PATCH_SYSTEM, user,
                timeout=14.0, temperature=0.1, max_tokens=900,
                validate=lambda raw: validate_patch_result(raw, part_ids),
            )
            slots.append(call["slot"])
            return {
                "ops": result["ops"],
                "voiceLine": result["voiceLine"],
                "source": "groq",
                "model": FAST_MODEL,
                "meta": _meta(started, slots, False, notes),
            }
        except (GroqHTTPError, GroqUnavailable, HologramError) as exc:
            notes.append("patch: " + pool.redact(str(exc))[:200])

    if fallback is None:
        raise HologramError(f"could not map {instruction!r} to a patch")
    return {
        "ops": fallback["ops"],
        "voiceLine": fallback["voiceLine"],
        "source": "local",
        "model": None,
        "meta": _meta(started, slots, True, notes),
    }


PATCH_LIMITER = air3d.RateLimiter(
    int(os.environ.get("PATCH_RATE_PER_MINUTE", "30"))
)


def status_payload() -> dict:
    return {
        "version": VERSION,
        "ops": list(PATCH_OPS),
        "materials": list(MATERIALS),
        "max_ops": MAX_OPS,
        "per_minute": PATCH_LIMITER.limit,
    }
