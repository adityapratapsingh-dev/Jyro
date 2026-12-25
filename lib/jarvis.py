"""JARVIS co-pilot: strict action JSON, Groq failover, local fallback and TTS.

The model never writes JavaScript. It returns a short spoken line plus a small
list of whitelisted actions; the browser validates the same contract again and
executes each action against the live scene.
"""

from __future__ import annotations

import json
import math
import os
import re
import time

from . import air3d, groq_pool
from .groq_pool import GroqHTTPError, GroqUnavailable
from .hologram import (
    FAST_MODEL, HologramError, VoiceUnavailable, TTS_MODEL,
    _chat_json, _text, voice_payload,
)

VERSION = "1.0.0"
MAX_BODY = 96 * 1024
MAX_COMMAND = 280
MAX_SCENE_PARTS = 48
MAX_ACTIONS = 6
MAX_REPLY_WORDS = 20
MAX_REPLY_CHARS = 180
MAX_ADD_PARTS = 8

ACTIONS = (
    "explode", "reassemble", "toggle_stress_test", "toggle_xray_slice",
    "isolate_part", "rotate_to", "load_blueprint", "patch_part", "undo",
)
MATERIALS = ("cyan", "ice", "amber", "emerald", "magenta", "white")
AXES = ("x", "y", "z")
GEOMETRY_TYPES = (
    "box", "sphere", "cylinder", "cone", "torus",
    "octahedron", "icosahedron", "ring", "tube", "lathe",
)

JARVIS_SYSTEM = """You are JARVIS, the voice co-pilot in a Stark-lab holographic
CAD bay. The user speaks a short command. Answer in under 20 words: crisp,
witty, competent, never cartoonish. Return ONE JSON object only:

{
  "spokenReply": "Short reply under 20 words",
  "actions": [
    {"action":"explode","factor":0.0-1.0},
    {"action":"reassemble"},
    {"action":"toggle_stress_test","enabled":true|false},
    {"action":"toggle_xray_slice","enabled":true|false},
    {"action":"isolate_part","partId":"<known id>"},
    {"action":"rotate_to","axis":"x|y|z","degrees":-720..720},
    {"action":"load_blueprint","name":"reactor|turbofan|gauntlet"},
    {"action":"patch_part","partId":"<known id>","patch":{
      "scale":[x,y,z],"material":"cyan|ice|amber|emerald|magenta|white",
      "ringCount":0-4,"spinSpeed":-6..6,"wireframe":true|false,
      "addParts":[{"id":"...","name":"...","type":"box|sphere|cylinder|cone|torus","position":[x,y,z],"scale":[x,y,z],"material":"cyan"}],
      "removeParts":["known-id"]
    }},
    {"action":"undo"}
  ]
}

Rules:
- 0 to 4 actions. Use only the actions above.
- partId MUST be one of the scene ids in the context, or null for isolate.
- "explode 60%" -> factor 0.6. "reassemble" -> reassemble. "stress" ->
  toggle_stress_test. "slice" / "cross-section" / "x-ray" -> toggle_xray_slice.
- "load the reactor" -> load_blueprint reactor. "turbofan" -> turbofan.
  "gauntlet" -> gauntlet.
- A colour or scale change to "this/it/the selected part" is patch_part.
- Never return prose outside the JSON. JSON only."""


def _num(value, default, lo, hi):
    try:
        out = float(value)
    except (TypeError, ValueError):
        return default
    if not math.isfinite(out):
        return default
    return max(lo, min(hi, out))


def _slug(value, fallback=""):
    text = re.sub(r"[^a-z0-9_-]+", "-", str(value or "").strip().lower()).strip("-")
    return text[:64] or fallback


def _part_ids(summary) -> list[str]:
    if not isinstance(summary, dict):
        return []
    ids = []
    for part in summary.get("parts") or []:
        if isinstance(part, dict) and isinstance(part.get("id"), str) and part["id"]:
            ids.append(part["id"])
    return ids[:MAX_SCENE_PARTS]


def _clean_patch(raw, known):
    if not isinstance(raw, dict):
        raise HologramError("patch_part needs a patch object")
    out = {}
    if "scale" in raw:
        value = raw.get("scale")
        if isinstance(value, list):
            out["scale"] = [_num(value[i] if i < len(value) else 1, 1, 0.05, 8) for i in range(3)]
        else:
            s = _num(value, 1, 0.05, 8)
            out["scale"] = [s, s, s]
    if "material" in raw:
        material = str(raw.get("material") or "").lower()
        if material not in MATERIALS:
            raise HologramError("patch_part material is not whitelisted")
        out["material"] = material
    if "ringCount" in raw:
        out["ringCount"] = int(round(_num(raw.get("ringCount"), 1, 0, 4)))
    if "spinSpeed" in raw:
        out["spinSpeed"] = round(_num(raw.get("spinSpeed"), 1, -6, 6), 3)
    if "wireframe" in raw:
        out["wireframe"] = bool(raw.get("wireframe"))
    if "addParts" in raw:
        parts = raw.get("addParts")
        if not isinstance(parts, list):
            raise HologramError("patch_part.addParts must be a list")
        clean = []
        for part in parts[:MAX_ADD_PARTS]:
            if not isinstance(part, dict):
                continue
            gtype = str(part.get("type") or part.get("geometry") or "box").lower()
            if gtype not in GEOMETRY_TYPES:
                gtype = "box"
            pos = part.get("position") if isinstance(part.get("position"), list) else [0, 0, 0]
            scale = part.get("scale") if isinstance(part.get("scale"), list) else [1, 1, 1]
            material = str(part.get("material") or "cyan").lower()
            clean.append({
                "id": _slug(part.get("id"), "jarvis-part"),
                "name": _text(part.get("name") or part.get("id") or "JARVIS Part", 48),
                "type": gtype,
                "position": [_num(pos[i] if i < len(pos) else 0, 0, -8, 8) for i in range(3)],
                "scale": [_num(scale[i] if i < len(scale) else 1, 1, 0.05, 8) for i in range(3)],
                "material": material if material in MATERIALS else "cyan",
            })
        if clean:
            out["addParts"] = clean
    if "removeParts" in raw:
        parts = raw.get("removeParts")
        if not isinstance(parts, list):
            raise HologramError("patch_part.removeParts must be a list")
        out["removeParts"] = [pid for pid in (_slug(v) for v in parts[:MAX_ADD_PARTS]) if pid in known]
    if not out:
        raise HologramError("patch_part changed nothing")
    return out


def validate_action(raw, part_ids) -> dict:
    if not isinstance(raw, dict):
        raise HologramError("each JARVIS action must be an object")
    action = re.sub(r"[\s-]+", "_", str(raw.get("action") or raw.get("type") or "").strip().lower())
    if action not in ACTIONS:
        raise HologramError(f"unknown JARVIS action {action!r}")
    known = {str(pid) for pid in (part_ids or []) if isinstance(pid, str)}

    if action == "explode":
        return {"action": action, "factor": round(_num(raw.get("factor", raw.get("value")), 0.65, 0.0, 1.0), 3)}
    if action in ("reassemble", "undo"):
        return {"action": action}
    if action in ("toggle_stress_test", "toggle_xray_slice"):
        enabled = raw.get("enabled")
        return {"action": action, "enabled": True if enabled is None else bool(enabled)}
    if action == "isolate_part":
        part = raw.get("partId", raw.get("targetPartId"))
        if part in (None, "", "all", "none"):
            return {"action": action, "partId": None}
        part = _slug(part)
        if part not in known:
            raise HologramError("isolate_part partId is not in this scene")
        return {"action": action, "partId": part}
    if action == "rotate_to":
        axis = str(raw.get("axis") or "y").lower()
        if axis not in AXES:
            raise HologramError("rotate_to axis must be x, y or z")
        return {"action": action, "axis": axis, "degrees": round(_num(raw.get("degrees", raw.get("value")), 90, -720, 720), 2)}
    if action == "load_blueprint":
        name = _slug(raw.get("name") or raw.get("blueprint"), "")
        if not name:
            raise HologramError("load_blueprint needs a name")
        return {"action": action, "name": name[:32]}
    if action == "patch_part":
        part = _slug(raw.get("partId", raw.get("targetPartId")), "")
        if part and part not in known:
            raise HologramError("patch_part partId is not in this scene")
        return {"action": action, "partId": part or None, "patch": _clean_patch(raw.get("patch") or raw, known)}
    raise HologramError("unreachable JARVIS action")


def validate_jarvis_result(raw, part_ids) -> dict:
    if not isinstance(raw, dict):
        raise HologramError("JARVIS result must be a JSON object")
    reply = _text(raw.get("spokenReply") or raw.get("reply"), MAX_REPLY_CHARS)
    words = reply.split()
    if len(words) > MAX_REPLY_WORDS:
        reply = " ".join(words[:MAX_REPLY_WORDS])
    if not reply:
        reply = "At your service, sir."
    actions = raw.get("actions")
    if actions is None:
        actions = []
    if not isinstance(actions, list):
        raise HologramError("JARVIS actions must be a list")
    if len(actions) > MAX_ACTIONS:
        raise HologramError(f"too many JARVIS actions (max {MAX_ACTIONS})")
    clean = [validate_action(action, part_ids) for action in actions]
    return {"spokenReply": reply, "actions": clean}


def local_reply(command: str, context: dict | None = None) -> dict:
    text = str(command or "").strip().lower()
    context = context if isinstance(context, dict) else {}
    ids = _part_ids(context.get("sceneSummary"))
    selected = _slug(context.get("selectedPartId"), "")
    part = selected if selected in ids else (ids[0] if ids else None)
    if re.search(r"\b(undo|revert|roll back|back)\b", text):
        return {"spokenReply": "Rolling the last change back.", "actions": [{"action": "undo"}], "source": "local"}
    if re.search(r"\b(reassemble|reset|home|snap back|return)\b", text):
        return {"spokenReply": "Magnetic reassembly engaged.", "actions": [{"action": "reassemble"}], "source": "local"}
    if re.search(r"\b(explode|separate|apart|tear down)\b", text):
        match = re.search(r"(\d+(?:\.\d+)?)\s*%?", text)
        factor = 0.65
        if match:
            n = float(match.group(1))
            factor = n / 100 if n > 1 else n
        return {"spokenReply": f"Separating the assembly to {round(factor * 100)} percent.",
                "actions": [{"action": "explode", "factor": factor}], "source": "local"}
    if re.search(r"\b(stress|thermal|integrity)\b", text):
        return {"spokenReply": "Thermal stress telemetry on the glass.",
                "actions": [{"action": "toggle_stress_test", "enabled": True}], "source": "local"}
    if re.search(r"\b(slice|x-ray|xray|cross[- ]?section|cut)\b", text):
        return {"spokenReply": "X-ray slice plane armed.",
                "actions": [{"action": "toggle_xray_slice", "enabled": True}], "source": "local"}
    if re.search(r"\b(reactor|arc)\b", text):
        return {"spokenReply": "Bringing up the Mk-85 Arc Reactor.",
                "actions": [{"action": "load_blueprint", "name": "reactor"}], "source": "local"}
    if re.search(r"\b(turbofan|turbine|engine)\b", text):
        return {"spokenReply": "Axial turbofan spinning up.",
                "actions": [{"action": "load_blueprint", "name": "turbofan"}], "source": "local"}
    if re.search(r"\b(gauntlet|exosuit|repulsor|armor|armour)\b", text):
        return {"spokenReply": "Tactical gauntlet online, repulsor armed.",
                "actions": [{"action": "load_blueprint", "name": "gauntlet"}], "source": "local"}
    if re.search(r"\b(isolate|focus|show only)\b", text) and part:
        return {"spokenReply": f"Isolating {part.replace('-', ' ')}.",
                "actions": [{"action": "isolate_part", "partId": part}], "source": "local"}
    material = re.search(r"\b(amber|cyan|emerald|magenta|white|ice)\b", text)
    if material and part:
        return {"spokenReply": f"Tinting the selected part {material.group(1)}.",
                "actions": [{"action": "patch_part", "partId": part,
                             "patch": {"material": material.group(1)}}], "source": "local"}
    if re.search(r"\b(rotate|turn|spin)\b", text):
        axis = (re.search(r"\b([xyz])\b", text) or [None, "y"])[1]
        number = re.search(r"(-?\d+(?:\.\d+)?)", text)
        degrees = float(number.group(1)) if number else 90.0
        return {"spokenReply": f"Rotating {axis.upper()} by {degrees:g} degrees.",
                "actions": [{"action": "rotate_to", "axis": axis, "degrees": degrees}], "source": "local"}
    return {"spokenReply": "Standing by. Give me a system command, sir.", "actions": [], "source": "local"}


def validate_request(data) -> str:
    if not isinstance(data, dict):
        return "body must be a JSON object"
    command = data.get("command")
    if not isinstance(command, str) or not command.strip():
        return "command must be non-empty text"
    if len(command) > MAX_COMMAND:
        return f"command is too long (max {MAX_COMMAND} characters)"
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
        try:
            if len(json.dumps(summary)) > 24_000:
                return "sceneSummary is too large"
        except (TypeError, ValueError):
            return "sceneSummary must be serialisable"
    selected = data.get("selectedPartId")
    if selected is not None and (not isinstance(selected, str) or len(selected) > 64):
        return "selectedPartId must be a short string"
    mode = data.get("mode")
    if mode is not None and (not isinstance(mode, str) or len(mode) > 32):
        return "mode must be short text"
    return ""


def _meta(started, slots, degraded, notes):
    return {
        "latencyMs": int((time.time() - started) * 1000),
        "keySlotsUsed": sorted({slot for slot in slots if slot}),
        "degraded": bool(degraded),
        "notes": notes,
    }


def generate_command(data: dict, header_key: str = "", pool=None) -> dict:
    started = time.time()
    command = _text(data.get("command"), MAX_COMMAND)
    context = {
        "sceneSummary": data.get("sceneSummary") if isinstance(data.get("sceneSummary"), dict) else {},
        "selectedPartId": data.get("selectedPartId") if isinstance(data.get("selectedPartId"), str) else None,
        "mode": _text(data.get("mode"), 32) or "HOLOGRAM",
    }
    ids = _part_ids(context["sceneSummary"])
    local = local_reply(command, context)
    fallback = validate_jarvis_result(local, ids)
    fallback["source"] = "local"
    pool = pool if pool is not None else groq_pool.pool_for(header_key)
    notes: list[str] = []
    slots: list[str] = []

    if len(pool):
        user = (
            f"Context: {json.dumps(context, separators=(',', ':'))[:20000]}\n"
            f"Command: {command}\nReturn the JARVIS JSON now."
        )
        try:
            result, call = _chat_json(
                pool, FAST_MODEL, JARVIS_SYSTEM, user,
                timeout=14.0, temperature=0.2, max_tokens=900,
                validate=lambda raw: validate_jarvis_result(raw, ids),
            )
            slots.append(call["slot"])
            return {
                **result,
                "source": "groq",
                "model": FAST_MODEL,
                "meta": _meta(started, slots, False, notes),
            }
        except (GroqHTTPError, GroqUnavailable, HologramError) as exc:
            notes.append("jarvis: " + pool.redact(str(exc))[:200])

    return {
        **fallback,
        "model": None,
        "meta": _meta(started, slots, True, notes),
    }


def validate_tts_request(data) -> str:
    if not isinstance(data, dict):
        return "body must be a JSON object"
    text = data.get("text")
    if not isinstance(text, str) or not text.strip():
        return "text must be non-empty"
    if len(text) > 300:
        return "text must be at most 300 characters"
    return ""


def tts_payload(data: dict, header_key: str = "", pool=None):
    """Return ("audio", bytes, mime) using Groq Orpheus via the shared pool."""
    text = _text(data.get("text"), 300)
    return voice_payload({"text": text, "voice": _text(data.get("voice"), 32) or "troy"},
                         header_key, pool)


JARVIS_LIMITER = air3d.RateLimiter(
    int(os.environ.get("JARVIS_RATE_PER_MINUTE", "40"))
)
TTS_LIMITER = air3d.RateLimiter(
    int(os.environ.get("JARVIS_TTS_RATE_PER_MINUTE", "30"))
)


def status_payload() -> dict:
    return {
        "version": VERSION,
        "actions": list(ACTIONS),
        "max_actions": MAX_ACTIONS,
        "per_minute": JARVIS_LIMITER.limit,
        "tts_model": TTS_MODEL,
    }
