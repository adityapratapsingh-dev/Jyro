# Air3D — draw in the air, get a 3D model

Point a webcam at your hands, pinch your thumb and index finger together, and draw in
mid-air. All 21 landmarks of up to two hands are tracked, so every finger does something:
pinch to draw, flash two fingers to orbit, spread both hands to zoom, and touch the thumb
to the middle, ring or pinky finger to change tool, snapping or material.

Strokes are tracked in three dimensions, rendered as glowing tubes, and sent to **Groq**
(`llama-3.3-70b-versatile`), which turns the sketch into a JSON scene description — solid
parts built from boxes, lathed profiles and extruded outlines. The browser rebuilds that
scene with three.js: an orbitable, shadowed, animated model with metal, glass, ceramic,
hologram and neon materials, which you can export as `.glb` or snapshot as `.png`.

```
webcam ──▶ MediaPipe HandLandmarker ──▶ 3D stroke polylines ──▶ Groq LLM ──▶ JSON scene ──▶ three.js
```

## Run it

```bash
python3 serve.py             # no dependencies, stdlib only
# open http://localhost:12000
```

## Deploy on Vercel

The repository ships everything Vercel needs — import it in the dashboard, pick any
framework preset (none is required) and deploy. No build step, no dependencies.

```
vercel.json        rewrites / -> static/index.html, /app.js and /styles.css
api/generate.py    POST /api/generate  (Python serverless function)
api/status.py      GET  /api/status
lib/air3d.py       scene schema, local revolve, Groq call (shared)
serve.py           the same routes for local development
```

`/` is rewritten to `static/index.html` while the URL stays `/`, and the two assets
are mapped onto `/static/…`, which is why the page loads from the root domain
instead of a 404.

To use Groq in production, add `GROQ_API_KEY` under **Settings → Environment
Variables** (optionally `GROQ_MODEL`, `GROQ_BASE_URL`) and redeploy. Without a key
the function still answers: it returns the local extruder scene, so the site works
out of the box. Visitors can also paste their own key in the gear menu, which is
sent per request as `X-Groq-Key` and never stored server-side.

Optional environment variables:

| variable        | default                                   | meaning                          |
| --------------- | ----------------------------------------- | -------------------------------- |
| `PORT`          | `12000`                                   | HTTP port                        |
| `GROQ_API_KEY`  | –                                         | server-side key (skips the UI)   |
| `GROQ_MODEL`    | `llama-3.3-70b-versatile`                 | chat model used for the scene    |
| `GROQ_BASE_URL` | `https://api.groq.com/openai/v1`          | override for a mock/proxy        |

```bash
GROQ_API_KEY=gsk_... python3 serve.py
```

Without a key the app still runs: it falls back to a deterministic **local revolve**
that reads the silhouette of your drawing and lathes it into a solid — a vase, a bowl, a
lamp — then keeps your lines as a neon echo behind it. The whole pipeline can be tried
without an account. Add a key from the gear menu (it stays in `localStorage` and is
forwarded per request) to get real AI interpretation.

## Using it

1. **Enable camera** — asks for the widest 1080p stream the camera offers, turns
   continuous autofocus/exposure on, and zooms all the way out. The whole sensor frame
   is mapped onto the screen (`object-fit: contain`), so the usable drawing area is the
   full camera view rather than a cropped centre. MediaPipe downloads once (~9 MB
   wasm runtime + ~8 MB model, cached afterwards) and tracks 21 hand landmarks at
   webcam frame rate.

   That first download is the slow part, so the loader reports real progress
   (`downloading hand model… 43%`), counts the seconds spent on the camera, gives up
   after 120 s instead of spinning forever, and offers **Use the mouse instead** so
   you are never stuck behind it. If the model or camera can't start, the app drops
   into mouse mode and says why.
2. **Pinch to draw** — thumb tip to index tip starts a stroke; release to lift the pen.
   Moving your hand toward/away from the camera moves the stroke in depth, so the
   drawing is a real 3D curve, not a flat 2D sketch.
3. **Pick a tool** — `Free`, `Line`, `Rect`, `Circle`, `Tri`, `Star`, `Arc`, `Helix` in the
   toolbar (or keys `1`-`8`, or hold thumb + middle finger). Shape tools draw from where
   you press to where you release; `Helix` draws a real 3D coil through the depth axis.
4. **Generate 3D** — strokes (plus an optional text hint) go to Groq, which returns
   solid parts that rebuild the form. The camera frames the result, objects pop in one
   by one, and the model auto-rotates.
5. Orbit with the mouse or your hand, toggle wireframe, **Export .glb**, **Snapshot**, or
   go back to drawing.

### Hand gestures

| gesture                    | action                                              |
| -------------------------- | --------------------------------------------------- |
| pinch thumb + **index**    | draw / lift the pen                                 |
| pinch thumb + **middle**   | next tool (hold)                                    |
| pinch thumb + **ring**     | smart shapes on/off (hold)                          |
| pinch thumb + **pinky**    | cycle material finish (hold)                        |
| **peace** (index + middle) | orbit the view — while drawing and on a model       |
| **both hands**, spread     | zoom in / out by the distance between them          |
| **open palm**, hold        | clear the sketch (progress ring on the HUD)         |
| **fist**, hold             | undo the last stroke                                |
| index tip over a model     | turn the finished model; fist-hold goes back        |

Holds need a steady hand for 1.1 s and are ignored for a moment after a stroke, so
opening your fingers does not wipe the drawing by accident. A thumb pinch only counts
when that finger is reaching out to meet the thumb, so a peace sign is never mistaken
for a tool change. The HUD draws one dot per fingertip — bright when the finger is
extended — plus the current gesture in the top bar.

### Smart shapes

With **Smart shapes** on (default), a freehand stroke is fitted when you lift the pen:
a near-straight line snaps straight, a closed loop with a steady radius snaps to a
circle, and a four-cornered loop snaps to a rectangle. Anything else stays exactly as
drawn. Toggle it in the gear menu, with a thumb + ring pinch, or leave it off when you
want the raw gesture.

### Voice

- **Voice feedback** (on by default, `M` toggles) speaks the generated title and
  description, plus confirmations for clear, undo and finish changes.
- **Voice commands** listens for "generate", "clear", "undo", "back to drawing",
  "spin" and "stop" (Chrome/Edge; needs microphone permission).

Keyboard: `1`-`8` tools · `C` clear · `Z` undo · `Y` redo · `G` generate · `P` snapshot ·
`T` next tool · `M` voice · `Esc` close panels. The last sketch is restored on reload.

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
      "color": "#7df9ff", "emissiveIntensity": 1.2 },
    { "shape": "lathe", "profile": [[0,0],[0.5,0.3],[0.35,1.6],[0,1.8]],
      "pos": [0, -0.9, 0], "scale": [1, 1, 1], "material": "ceramic" }
  ],
  "animation": { "type": "spin", "speed": 0.8 }
}
```

Two shapes carry most of the realism:

- `lathe` — a `profile` of `[radius, y]` points revolved around the Y axis. This is how
  bottles, vases, cups, lamps, bells, rockets and helmets come out round and solid.
- `extrude` — a flat `profile` of `[x, y]` points pushed out by `depth`, with a small
  bevel: plates, wings, blades, signs, gears, fins.

The prompt asks for one recognisable object rather than an abstract pile, with correct
proportions, mirror-symmetric pairs, and parts that touch so the result reads as a single
solid. Materials are lit by a room environment with a shadow-casting key light and a
contact shadow under the model.

Objects may also name a `material` — `metal`, `chrome`, `glass`, `ceramic`, `plastic`,
`matte`, `neon`, `stone`, `hologram` or `velvet` — which the client maps to a
`MeshPhysicalMaterial` preset (clearcoat, iridescence, sheen, opacity). The **Material
finish** control in the gear menu overrides that choice for every part and re-materialises
the model instantly.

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

## Query parameters

`?finish=glass` opens the app with a material finish already applied (`metal`,
`chrome`, `glass`, `ceramic`, `plastic`, `matte`, `stone`, `hologram`, `velvet`).
Handy for sharing a look.

## Layout

```
serve.py           dev server: static files + the two /api routes
lib/air3d.py       scene-spec sanitiser, local fallback, Groq client
api/generate.py    serverless POST /api/generate
api/status.py      serverless GET /api/status
vercel.json        rewrites + function config
static/index.html  shell, import map for three.js
static/styles.css  HUD, glass panels, gate, toasts
static/app.js      three.js scene, tools, stroke rendering, hand tracking, model assembly
```

Privacy: the video stream never leaves the browser. Only the stroke coordinates and
your optional text hint are posted to the server, and only those are forwarded to Groq.