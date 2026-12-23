# Air3D — draw in the air, get a 3D model

Point a webcam at your hands, pinch your thumb and index finger together, and draw in
mid-air. All 21 landmarks of up to two hands are tracked, so every finger does something:
pinch to draw, flash two fingers to orbit, spread both hands to zoom, and touch the thumb
to the middle, ring or pinky finger to change tool, snapping or material.

Strokes are tracked in three dimensions, rendered as glowing tubes, and sent to **Groq**,
which turns the sketch into a JSON scene description — solid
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
# open http://localhost:12000/?mouse   to skip the camera and draw with the mouse
```

If the start button seems to sit there, the line under the spinner tells you which
step it is on and how long it has been there — `camera · 9s · waiting for the camera
prompt` means the browser is waiting for you to allow the camera. The button under it
skips the camera and hands you the mouse, and every step gives up on its own: 25 s for
the camera, 75 s for the hand model.

## Deploy on Vercel

The repository ships everything Vercel needs — import it in the dashboard, pick any
framework preset (none is required) and deploy. Vercel intentionally skips the
local `npm run build` gate (`vercel.json` sets a no-op build); `package.json` exists
only for local typechecking and tests.

```
vercel.json         rewrites / -> static/index.html and every ES module
api/generate.py     POST /api/generate   (legacy stroke -> scene spec)
api/hologram.py     POST /api/hologram   (parallel architect + VFX agents)
api/command.py      POST /api/command    (short command -> action JSON)
api/patch-hologram.py POST /api/patch-hologram (point + speak -> strict JSON patch ops)
api/voice.py        POST /api/voice      (guarded TTS / Whisper proxy)
api/status.py       GET  /api/status
lib/air3d.py        scene schema, local revolve, Groq call (shared)
lib/groq_pool.py    multi-key pool: round-robin, 429 cooldown, failover
lib/hologram.py     blueprint/VFX/command schemas, agents, local Arc Core
lib/patch.py        validated patch ops + local point-and-speak parser
static/compiler.js  deterministic JSON -> Three.js compiler (no eval)
static/hologram.js  volumetric shader + hand uniforms + slice
static/tracking/precision-filter.js  One Euro filter, palm-normalised gestures
static/scene/stark-manipulator.js    bimanual grab / clutch / explode scrub
static/ui/stark-hud.js               vector telemetry, callouts, radial menu
static/audio/hologram-synth.js       procedural Web Audio feedback
static/patch-apply.js                client patch apply + bounded undo history
tools/verify-build.mjs               module graph / rewrite / syntax build gate
serve.py            the same routes for local development
```

`/` is rewritten to `static/index.html` while the URL stays `/`, and the two assets
are mapped onto `/static/…`, which is why the page loads from the root domain
instead of a 404.

To use Groq in production, add `GROQ_API_KEY` under **Settings → Environment
Variables** (optionally `GROQ_MODEL`, `GROQ_BASE_URL`) and redeploy. Without a key
the function still answers: it returns the local revolve scene, so the site works
out of the box. Visitors can also paste their own key in the gear menu, which is
sent per request as `X-Groq-Key` and never stored server-side.

Optional environment variables:

| variable                 | default                                      | meaning                                      |
| ------------------------ | -------------------------------------------- | -------------------------------------------- |
| `PORT`                   | `12000`                                      | HTTP port                                    |
| `GROQ_API_KEYS`          | –                                            | comma-separated server key pool (never sent to the client) |
| `GROQ_API_KEY`           | –                                            | single server key, used when the pool is empty |
| `GROQ_MODEL`             | auto (best model your key can use)           | pin the legacy `/api/generate` model          |
| `GROQ_ARCHITECT_MODEL`   | `openai/gpt-oss-120b`                        | blueprint architect (scene-graph JSON)        |
| `GROQ_FAST_MODEL`        | `llama-3.1-8b-instant`                       | VFX director + command router                 |
| `GROQ_VISION_MODEL`      | `meta-llama/llama-4-scout-17b-16e-instruct`  | air-sketch vision brief; set to an empty string to disable |
| `GROQ_WHISPER_MODEL`     | `whisper-large-v3-turbo`                     | optional voice transcription                  |
| `GROQ_TTS_MODEL`         | `canopylabs/orpheus-v1-english`              | optional voice feedback                       |
| `GROQ_BASE_URL`          | `https://api.groq.com/openai/v1`             | override for a mock/proxy                    |
| `RATE_LIMIT_PER_MINUTE`  | `30`                                         | legacy generate requests per client per minute |
| `HOLOGRAM_RATE_PER_MINUTE` | `12`                                       | hologram generations per client per minute    |
| `COMMAND_RATE_PER_MINUTE`  | `60`                                       | commands per client per minute                |
| `VOICE_RATE_PER_MINUTE`    | `20`                                       | voice calls per client per minute             |
| `PATCH_RATE_PER_MINUTE`    | `30`                                       | point-and-speak patches per client per minute |

```bash
GROQ_API_KEYS=gsk_1,gsk_2,gsk_3 python3 serve.py
```

Verification (Node 20+):

```bash
npm install
npm run build      # tsc over the pure modules + module-graph/rewrite gate
npm test           # Node unit tests: filters, gestures, patches, HUD, audio
python3 -m unittest discover -s tests   # Python schema/endpoint suites
```

The pool rotates round-robin and parks a key for the `Retry-After` window (20 s
default) when it answers `429`; a request retries the next healthy key up to
`min(number_of_keys, 4)` times. A visitor's `X-Groq-Key` (the gear-menu key)
overrides the pool for that request only. Keys are hashed in caches and scrubbed
from every error string; `/api/status` reports only a count.

### Model selection

Groq retires model ids without notice, and a retired id answers
`404 The model ... does not exist`. The server never hard-codes one, so that error
cannot come back:

1. it asks `GET /models` with the key that will be used and caches the answer for
   ten minutes;
2. it walks a quality ranking (`openai/gpt-oss-120b`, Kimi K2, Llama 4 Maverick,
   Qwen3, GPT-OSS 20B, …) and picks the first id the key can actually reach;
3. if a model still 404s, it is remembered as dead for that key and the next
   candidate is tried in the same request — a decommissioned model costs one
   round-trip, not a failed generation;
4. parameters a model rejects (`max_completion_tokens`, `response_format`,
   `temperature`) are dropped and the request retried, so reasoning models and
   JSON-mode models both work.

`GROQ_MODEL` overrides the ranking and is always tried first. The response reports
the model that actually answered in `model`.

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
   solid parts that rebuild the form. The camera glides to frame the result, objects
   pop in one by one with a small settle, and the model auto-rotates with a slow
   breathing tilt.
5. Orbit with the mouse or your hand, toggle wireframe, **Export .glb**, **Snapshot**, or
   go back to drawing.

   **Undo, Redo and Clear live in the side rail** (and on the keyboard). Point at one
   with your fingertip and hold for 0.6 s — a ring fills around the button — to fire it.
   They are aimed actions, not poses, so opening your hand while drawing can no longer
   wipe the sketch.

### Hand gestures

| gesture                    | action                                              |
| -------------------------- | --------------------------------------------------- |
| pinch thumb + **index**    | draw / lift the pen                                 |
| pinch thumb + **middle**   | next tool (hold)                                    |
| pinch thumb + **ring**     | smart shapes on/off (hold)                          |
| pinch thumb + **pinky**    | cycle material finish (hold)                        |
| **peace** (index + middle) | orbit the view — while drawing and on a model       |
| **both hands**, spread     | zoom in / out by the distance between them          |
| **point** at a side button | hold 0.6 s to undo, redo or clear (ring fills)      |
| index tip over a model     | turn the finished model; point at **back** to leave |

Undo and clear used to fire from open-palm and fist poses. The tracker saw those poses
during ordinary drawing, so the sketch vanished on its own; they are now aimed actions
on the side rail, with a cooldown after each fire. A thumb pinch only counts when that
finger is reaching out to meet the thumb, so a peace sign is never mistaken for a tool
change. The HUD draws one dot per fingertip — bright when the finger is extended — plus
the current gesture in the top bar.

### Stark Lab precision mode

The hologram view doubles as a surgical CAD surface. It stays out of the way until a
hologram is on screen and a hand is visible.

- **Right index ray** — point at a part to draw a thin cyan beam; the raycast selects
  one compiled sub-mesh, boosts only its rim/emissive uniform, and opens a vector
  callout with its name, id, local XYZ and dimensions.
- **Pinch to extract** — pinch while hovering to lock that part and pull it out of the
  assembly. Move, rotate and inspect it in 3D. A double pinch (or `R`) springs parts
  home with a damped return.
- **Left-hand clutch** — hold a left pinch to drop sensitivity to 0.15×, snap rotation
  to 15° and translation to a 0.1-unit grid. A precision reticle and X/Y/Z ring appear
  around the active part.
- **Left two-finger lock** — drag vertically or horizontally to scrub explode and slice
  with live numeric readouts.
- **Wrist radial menu** — hold the left open palm steady for 400 ms; choose Isolate,
  Explode, Slice or Voice Edit with the right index.
- **Point + speak** — press `V`, the mic button, or Voice Edit and say “make the core
  amber and bigger”. The selected/hovered `partId` and a compact scene summary go to
  `/api/patch-hologram`, which returns validated `update_node`, `add_node`,
  `remove_node`, `set_material` and `transform` operations. Patches rebuild only the
  affected scene graph, play a scanline materialise, and push an inverse onto a
  10-entry undo stack (`Z` or the panel button).
- **Procedural audio** — hover clicks, pinch pulses and explode/reassemble noise sweeps
  are synthesised with Web Audio (no files, muted until a gesture, toggle in the HUD).

Telemetry in the top-right shows tracking confidence, active mode (`ORBIT`, `ISOLATE`,
`PRECISION`, `EXPLODE`), FPS and live XYZ/degree readouts. The 2D layer is composited
into the captured feed, so `canvas.captureStream()` and the WebM recorder keep the
gizmos, callouts and telemetry.

Tracking runs inference at 24–30 Hz (selectable) and interpolates the filtered 21
landmarks at 60 fps. Palm-scale normalisation keeps pinch thresholds stable as you move
closer or farther from the webcam.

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

Keyboard: `1`-`8` tools · `C` clear · `Z` undo (patch undo in a hologram) · `Y` redo ·
`G` generate · `P` snapshot · `T` next tool · `M` voice · `V` voice edit · `R` reassemble
extracted parts · `Esc` close panels. The last sketch is restored on reload.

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

## Hologram mode

The gear panel has **Volumetric hologram**, a palette preset (Auto, Cyan, Amber,
Emerald), **Explode view**, **Cross-section slice**, **Telemetry labels**,
**Bloom glow**, **Load Arc Core demo** and a **Hologram command** bar.

With hologram mode on, **Generate 3D** calls `POST /api/hologram`. Two agents run
in parallel on distinct pool keys:

1. **Blueprint architect** (`GROQ_ARCHITECT_MODEL`) returns a scene graph:
   `title`, `scale`, `summary`, `voiceLine`, and `parts[]` with a whitelisted
   `geometry.type` (`box`, `sphere`, `cylinder`, `cone`, `torus`, `octahedron`,
   `icosahedron`, `ring`, `tube`, `lathe`), clamped transforms, `explodeVector`,
   `role`, `animation` and `telemetry`.
2. **VFX director** (`GROQ_FAST_MODEL`) returns palette, fresnel, scanline,
   flicker, particle-ring, bloom and wireframe settings.

The server validates and clamps both (max 48 parts, bounded numbers, unknown
geometry rejected), retries once on invalid JSON, and returns
`{ blueprint, vfx, meta: { usedParallel, latencyMs, keySlotsUsed, degraded } }`.
With no keys, or if the agents fail, it returns the deterministic **Arc Core**
blueprint and `degraded: true`, so the UI never blanks.

`static/compiler.js` turns that JSON into nested `THREE.Group`s. There is no
`eval` and no generated JavaScript: every geometry comes from a factory switch,
every parameter is clamped again in the browser, and per-part metadata lives in
`userData` so explode, isolate, slice, rotate, scale and telemetry never call the
network. Replacing a model runs a full `dispose()` traversal (geometries,
materials, sprite textures).

`static/hologram.js` builds the volumetric shader:

- **Fresnel rim** — `pow(1 - |dot(normal, viewDir)|, uFresnelPower)` drives the
  colour mix and the alpha, so edges glow and the core stays thin.
- **Scanlines** — two sine bands at `uScanDensity` / `uScanSpeed`, scrolling with
  `uTime`.
- **Scan-reveal** — `uReveal` sweeps a bright line bottom-to-top over 1.2 s; every
  fragment above it is discarded.
- **Hand physics** — the four nearest MediaPipe fingertips are uploaded as
  `uHandPoints[4]` each frame. Vertices near a point repel along their normal and
  the local rim luminance spikes, so the hologram reacts to a hand without a
  single AI call.
- **Slice** — `uSliceY` discards everything above the cross-section plane.
- **Glitch** — `glitchPulse()` fires for 0.18 s every 4.2 s: a thin horizontal slice
  shifts sideways and drops in brightness.
- **Additive** — `transparent`, `AdditiveBlending`, `depthWrite: false`,
  `DoubleSide`; a crisp `EdgesGeometry` CAD overlay keeps silhouettes sharp.
- **Tints** — Auto (from the VFX director), cyan, amber, emerald.

Explode interpolates each part along its `explodeVector`; telemetry callouts are
canvas-textured sprites (capped at 8, disposed with the model); particle ticks
are one lightweight `THREE.Points` ring per `particleRingCount`. DPR is capped at 1.5 while bloom is on and 2
otherwise, and bloom disables itself before resolution drops.

Bloom is `EffectComposer` + `UnrealBloomPass` (threshold 0.82, strength 0.6) loaded
from the same CDN as three. It keeps the canvas transparent — an empty corner still
has alpha 0, so the camera shows through. If frames drop below 40 fps for two
seconds it turns itself off, and only then starts lowering the render scale; it
climbs back the same way once frames recover. `Render:` in the panel says which
combination is live.

## Virtual feed

The **Virtual feed** controls composite the camera and the holograms into one
stream:

1. `static/compositor.js` keeps a 2D canvas at 1080p, 720p (default) or 540p,
   cover-fit and mirrored to match the on-screen feed.
2. Every animation frame, after `renderScene()`, it draws the camera frame and then
   the WebGL canvas on top. `preserveDrawingBuffer` is already on for snapshots, so
   the GL layer is readable at that point.
3. `canvas.captureStream(30)` exposes it as a `MediaStream`.

**Open feed** attaches the stream to a preview and asks for picture-in-picture, which
is the window OBS or a screen share can capture. If the browser refuses, the preview
stays in the panel. **Record** wraps the same stream in `MediaRecorder` (VP9, falling
back to VP8) and downloads `air3d-holo-<stamp>.webm`; the button shows the elapsed
time while it runs.

Closing the feed stops the recorder and every track, so the camera LED goes out.
Resizing is skipped while recording, because resizing the source canvas can end a
live track.

## API

`POST /api/generate`

```json
{ "strokes": [[[x, y, z], …], …], "prompt": "optional words", "aspect": 1.78 }
```

Header `X-Groq-Key: gsk_…` overrides the server key for that request.

```json
{ "spec": { … }, "source": "groq" | "local", "model": "the model that answered",
  "ms": 812, "usage": { … }, "error": "only when Groq failed and local was used" }
```

`POST /api/hologram`

```json
{ "prompt": "a reactor", "sketchDataUrl": "data:image/png;base64,…",
  "depth": 0, "currentMode": "hand", "strokes": [[[x, y, z], …]] }
```

→ `{ "blueprint": { … }, "vfx": { … }, "source": "groq" | "local",
"meta": { "usedParallel": true, "latencyMs": 2100,
"keySlotsUsed": ["server-1", "server-2"], "degraded": false, "notes": [] } }`

`POST /api/command` — `{ "command": "explode 60%", "partIds": ["core", …] }` →
`{ "action": "explode", "targetPartId": null, "value": 0.6, "voiceLine": "…",
"source": "groq" | "local" }`. Unknown or un-targetable commands answer `422`.
`isolate` targets must be in `partIds`.

`POST /api/voice` — `{ "text": "…" }` returns `audio/mpeg`, or
`{ "audio": "data:audio/webm;base64,…" }` returns `{ "text": "…" }`. Without a
server key it answers `503 { "fallback": "speechSynthesis" }`, and the browser
speaks locally.

`GET /api/status` → `{ "ok": true, "version": "1.1.0", "server_key": bool,
"server_keys": 3, "model": "…", "preferred": ["…", …], "limits": { … },
"hologram": { "models": { … }, "limits": { … } } }`

`GET /healthz` → `{ "ok": true, "version": "…" }`, for uptime checks. No key, no
secrets, cheap enough to poll every 30 s.

Every request is validated before any work happens, and the failures say what is
wrong instead of a bare status code:

| status | when                                                                    |
| ------ | ----------------------------------------------------------------------- |
| `400`  | body is not JSON, `strokes` is not a list, a point is not `[x, y, z]`, prompt over 300 chars |
| `404`  | unknown `/api/…` path                                                   |
| `405`  | wrong method, with an `Allow` header                                    |
| `413`  | body over 4 MB (the bytes are drained first, then the socket closes)    |
| `429`  | more than 30 requests a minute from one client, with `Retry-After`      |
| `500`  | the generator itself threw; the body carries a `request_id`             |

Limits live in `air3d.LIMITS`: 16 strokes, 400 points per stroke, a 300-character
prompt, 4 MB bodies, 30 requests per minute. Over-limit input is refused, not
silently truncated, so a client learns it is sending too much.

Groq gets a 45 s budget per request (`LIMITS["groq_seconds"]`), inside the 60 s
function limit, and the model walk stops when the budget is gone rather than
starting an attempt it cannot finish.

### Headers

The dev server and `vercel.json` send the same set: a Content-Security-Policy that
only opens jsdelivr, Google storage, Google fonts and blob workers; `nosniff`;
`frame-ancestors 'none'`; `Referrer-Policy: strict-origin-when-cross-origin`; and a
`Permissions-Policy` that allows the camera and nothing else.

### Tests

```bash
python3 -m unittest discover -s tests -v   # 117 tests
node --test tests/holo-utils.test.mjs      # 12 tests
```

The Python suite is stdlib only: spec sanitising, stroke parsing, request validation,
the rate limiter, model ranking and dead-model memory, an HTTP test that starts the
real handler on a random port and checks every route, status code and security
header, plus deploy checks that every module the shell imports has a Vercel rewrite
and a rewrite target that exists.

The node suite covers the pure helpers the shaders and the feed depend on: palettes,
the glitch envelope, composite sizing, the quality ladder, recorder mime choice.

The hologram suite adds key-pool rotation, `Retry-After` cooldown, retry exhaustion,
BYOK override, key redaction, blueprint/VFX/command schema clamping, the local
command parser, parallel-agent repair/fallback, every new HTTP route, and static
checks that `compiler.js` has no `eval`/`Function`/`innerHTML` and that
`vercel.json` rewrites every module the shell imports.

## Query parameters

`?holo` starts in hologram mode, `?holo=amber` picks the palette. With no Groq
keys configured, hologram mode loads the built-in Arc Core demo immediately;
`?demo` loads it on demand.
`?finish=glass` opens the app with a material finish already applied (`metal`,
`chrome`, `glass`, `ceramic`, `plastic`, `matte`, `stone`, `hologram`, `velvet`).
Handy for sharing a look.

## Layout

```
serve.py           dev server: static files, /api routes, /healthz, security headers
lib/air3d.py       scene-spec sanitiser, local fallback, Groq client, limits
lib/http_util.py   security headers, JSON responses, body parsing, rate-limit key
api/generate.py    serverless POST /api/generate
api/status.py      serverless GET /api/status
tests/             stdlib unittest suite, including an HTTP smoke test
vercel.json        rewrites, security headers, function config
static/index.html  shell, meta tags, import map for three.js
static/styles.css  HUD, glass panels, gate, toasts
static/app.js      three.js scene, tools, stroke rendering, hand tracking, model assembly
static/hologram.js volumetric shader material (fresnel, scanlines, glitch)
static/compositor.js  camera + WebGL composite canvas, captureStream
static/holo-utils.js  pure helpers: presets, glitch envelope, sizing, quality, mimes
static/icon.svg    app icon, favicon and manifest icon
static/manifest.webmanifest
```

Privacy: the video stream never leaves the browser. Only the stroke coordinates and
your optional text hint are posted to the server, and only those are forwarded to Groq.