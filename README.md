# Air3D — draw in the air, get a 3D model

Point a webcam at your hand, pinch your thumb and index finger together, and draw in
mid-air. The strokes are tracked in three dimensions, rendered as glowing tubes, and
sent to **Groq** (`llama-3.3-70b-versatile`), which turns the sketch into a JSON scene
description. The browser rebuilds that scene with three.js: an orbitable, animated 3D
model you can export as `.glb`.

```
webcam ──▶ MediaPipe HandLandmarker ──▶ 3D stroke polylines ──▶ Groq LLM ──▶ JSON scene ──▶ three.js
```

## Run it

```bash
python3 server.py            # no dependencies, stdlib only
# open http://localhost:12000
```

Optional environment variables:

| variable        | default                                   | meaning                          |
| --------------- | ----------------------------------------- | -------------------------------- |
| `PORT`          | `12000`                                   | HTTP port                        |
| `GROQ_API_KEY`  | –                                         | server-side key (skips the UI)   |
| `GROQ_MODEL`    | `llama-3.3-70b-versatile`                 | chat model used for the scene    |
| `GROQ_BASE_URL` | `https://api.groq.com/openai/v1`          | override for a mock/proxy        |

```bash
GROQ_API_KEY=gsk_... python3 server.py
```

Without a key the app still runs: it falls back to a deterministic **local extruder**
that turns your strokes into a neon wireframe sculpture, so the whole pipeline can be
tried without an account. Add a key from the gear menu (it stays in `localStorage` and
is forwarded per request) to get real AI interpretation.

## Using it

1. **Enable camera** — MediaPipe downloads once (~8 MB model) and tracks 21 hand
   landmarks at webcam frame rate.
2. **Pinch to draw** — thumb tip to index tip starts a stroke; release to lift the pen.
   Moving your hand toward/away from the camera moves the stroke in depth, so the
   drawing is a real 3D curve, not a flat 2D sketch.
3. **Generate 3D** — strokes (plus an optional text hint) go to Groq, which returns
   primitives and tube paths that rebuild the form. The camera frames the result,
   objects pop in one by one, and the model auto-rotates.
4. Orbit with the mouse, toggle wireframe, **Export .glb**, or go back to drawing.

Keyboard: `C` clear · `Z` undo · `G` generate · `Esc` close panels.

No camera? **Draw with mouse** works everywhere (the depth slider supplies the z axis),
and **Demo sketch** loads a sample drawing instantly.

## How the generation works

The server sends Groq a system prompt describing the coordinate space (x right, y up,
z toward the viewer, ~8 units tall) plus the user's polylines, resampled to 26 points
per stroke. Groq answers in JSON mode with:

```json
{
  "title": "Helix Bloom",
  "description": "…",
  "palette": ["#7df9ff", "#ff4ecd"],
  "objects": [
    { "shape": "sphere", "pos": [0, 1.6, 0], "scale": [0.6, 0.6, 0.6],
      "color": "#ffe66d", "metalness": 0.9, "roughness": 0.1 },
    { "shape": "stroke", "points": [[-1,0,0],[0,1,0.4]], "radius": 0.06,
      "color": "#7df9ff", "emissiveIntensity": 1.2 }
  ],
  "animation": { "type": "spin", "speed": 0.8 }
}
```

Every field is re-validated server-side (`normalize_spec`): shapes are whitelisted,
coordinates clamped, colours parsed, degenerate slivers dropped, object count capped.
A bad or missing key, a rate limit, or malformed JSON falls back to the local extruder
with the error surfaced as a toast — the UI never breaks.

## API

`POST /api/generate`

```json
{ "strokes": [[[x, y, z], …], …], "prompt": "optional words", "aspect": 1.78 }
```

Header `X-Groq-Key: gsk_…` overrides the server key for that request.

```json
{ "spec": { … }, "source": "groq" | "local", "model": "…", "ms": 812,
  "usage": { … }, "error": "only when Groq failed and local was used" }
```

`GET /api/status` → `{ "server_key": bool, "model": "…" }`

## Layout

```
server.py          static server + Groq proxy + scene-spec sanitiser + local fallback
static/index.html  shell, import map for three.js
static/styles.css  HUD, glass panels, gate, toasts
static/app.js      three.js scene, stroke rendering, MediaPipe tracking, model assembly
```

Privacy: the video stream never leaves the browser. Only the stroke coordinates and
your optional text hint are posted to the server, and only those are forwarded to Groq.