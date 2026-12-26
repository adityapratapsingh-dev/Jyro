import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";
import { GLTFExporter } from "three/addons/exporters/GLTFExporter.js";
import {
  createHologramMaterial, updateHologram, isHologramMaterial,
  setReveal, setRevealRange, setSlice, setHandPoints, clearHandPoints,
} from "./hologram.js";
import { createCompositor } from "./compositor.js";
import {
  compileBlueprint, DEMO_BLUEPRINT, DEFAULT_VFX, setExplode, animateParts,
  animateRings, setTelemetryVisible, isolatePart, setPalette, partIds,
  materializeParts, animateMaterialize, clearMaterialize, findPart, applyDiagnostics,
} from "./compiler.js";
import {
  createLandmarkFilter, createPoseInterpolator, GestureStateMachine, GESTURES, KineticInertia,
} from "./tracking/precision-filter.js";
import { handBasis, handWorldMatrix, fingerCurlAngles } from "./tracking/hand-physics.js";
import { HandFilter } from "./tracking/handFilter.js";
import { getHeroBlueprint, HERO_BLUEPRINT_LIST } from "./scene/blueprints.js";
import {
  DIAGNOSTIC_MODES, nextDiagnosticMode, caliperPoints,
} from "./scene/diagnostic-shaders.js";
import {
  JarvisController, JarvisUndoStack, validateJarvisResult, localJarvisReply,
} from "./jarvis/controller.js";
import { StarkManipulator } from "./scene/stark-manipulator.js";
import { HoloShelfView } from "./scene/holo-shelf-view.js";
import { ShelfOverlay } from "./ui/shelf-overlay.js";
import { HoloBinView } from "./scene/holo-bin-view.js";
import { BIN_ZONE, BinState, isBinToss } from "./scene/holo-bin.js";
import { StarkHUD, formatXyz } from "./ui/stark-hud.js";
import { HologramSynth } from "./audio/hologram-synth.js";
import { applyPatchOps, PatchHistory, PatchError } from "./patch-apply.js";
import {
  presetFor, fitToHeight, nextQuality, pickRecorderMime, formatDuration, fileNameFor,
  normalizeApiKey,
} from "./holo-utils.js";

/* ------------------------------------------------------------------ dom */

const $ = (id) => document.getElementById(id);
const stage = $("stage");
const video = $("cam");
const glCanvas = $("gl");
const hudCanvas = $("hud");
const hud = hudCanvas.getContext("2d");
const promptInput = $("prompt");
const loader = $("loader");
const loaderText = $("loader-text");
const loaderCancel = $("btn-loader-cancel");
const resultCard = $("result");
const gate = $("gate");

/* ---------------------------------------------------------------- state */

const CAM_DIST = 8.6;
const FOV = 46;
const VISIBLE_H = 2 * Math.tan(THREE.MathUtils.degToRad(FOV / 2)) * CAM_DIST;
const DEPTH_GAIN = VISIBLE_H * 1.7;
const STROKE_RADIUS = 0.05;
const MAX_STROKES = 60;
const MAX_POINTS = 700;
const STORED_KEY = normalizeApiKey(localStorage.getItem("air3d.key") || "");
if (STORED_KEY !== (localStorage.getItem("air3d.key") || "")) {
  localStorage.setItem("air3d.key", STORED_KEY);
}

const S = {
  mode: "idle", // idle | hand | pointer
  hand: null,
  hands: [],
  read: null,
  handSeen: 0,
  tool: "free",
  snap: true,
  redo: [],
  zoomRef: 0,
  zoomRadius: CAM_DIST,
  orbitPrev: null,
  drawing: false,
  live: null,
  strokes: [],
  smooth: new THREE.Vector3(),
  smoothed: false,
  generated: false,
  spec: null,
  busy: false,
  fps: 0,
  key: STORED_KEY,
  serverKey: false,
  autoRotate: true,
  wireframe: false,
  showVideo: true,
  showSkeleton: true,
  camReady: false,
  depth: 0,
  pops: [],
  finish: "auto",
  gesture: "none",
  holdKind: "",
  holdStart: 0,
  holdAnchor: null,
  graceUntil: 0,
  handModel: false,
  modelYawBase: 0,
  modelYaw: 0,
  modelPitch: 0,
  lastModelYaw: null,
  voice: true,
  holo: false,
  holoTint: "auto",
  holoBlueprint: null,
  holoVfx: null,
  compiled: null,
  legacySpec: null,
  explode: 0,
  explodeTarget: 0,
  slice: 0.5,
  telemetry: true,
  revealing: false,
  revealStart: 0,
  isolateRestore: null,
  serverKeys: 0,
  quality: { scale: 1, bloom: true },
  listening: false,
  dwell: null,
  dwellLock: 0,
  camTween: null,
  zoomTarget: null,
  dust: null,
  serverModel: "",
  handHz: 30,
  lastDetectAt: 0,
  handKeys: [],
  trackConfidence: 0,
  diagnostic: DIAGNOSTIC_MODES.HOLOGRAM,
  integrity: 100,
  ar: false,
  sliceMode: false,
  bursts: [],
  handLock: 0,
  lastDiagnosticAt: 0,
  lastTelemetryAt: 0,
  inertia: new KineticInertia({ damping: 5.2, minVelocity: 0.05, maxVelocity: 10 }),
  jarvis: {
    controller: null,
    history: new JarvisUndoStack(12),
    transcript: "JARVIS standby",
    level: 0,
    listening: false,
    speaking: false,
    audio: null,
    audioCtx: null,
    analyser: null,
    source: null,
    levelAt: 0,
  },
  stark: {
    on: true,
    hud: new StarkHUD(),
    synth: new HologramSynth(),
    manipulator: null,
    history: new PatchHistory(10),
    hovered: null,
    selected: null,
    callout: null,
    aim: { x: 0, y: 0, state: "idle", label: "" },
    mode: "ORBIT",
    lastHudAt: 0,
    voiceEdit: false,
    busy: false,
  },
};

/* ---------------------------------------------------------------- three */

const renderer = new THREE.WebGLRenderer({
  canvas: glCanvas,
  antialias: true,
  alpha: true,
  preserveDrawingBuffer: true, // snapshots read the canvas after the frame
});
renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.75));
renderer.setClearAlpha(0);
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.0;
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;

const scene = new THREE.Scene();
scene.fog = new THREE.FogExp2(0x05070d, 0.014);

const camera = new THREE.PerspectiveCamera(FOV, 1, 0.1, 120);
camera.position.set(0, 0.4, CAM_DIST);

const controls = new OrbitControls(camera, glCanvas);
controls.enableDamping = true;
controls.dampingFactor = 0.07;
controls.minDistance = 2.5;
controls.maxDistance = 26;
controls.enablePan = false;
controls.enabled = false;
controls.target.set(0, 0.2, 0);

const pmrem = new THREE.PMREMGenerator(renderer);
scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.05).texture;

scene.add(new THREE.HemisphereLight(0x9fdcff, 0x080a12, 0.6));

const keyLight = new THREE.DirectionalLight(0xffffff, 1.5);
keyLight.position.set(5, 8, 7);
keyLight.castShadow = true;
keyLight.shadow.mapSize.set(2048, 2048);
keyLight.shadow.camera.near = 1;
keyLight.shadow.camera.far = 40;
keyLight.shadow.camera.left = -9;
keyLight.shadow.camera.right = 9;
keyLight.shadow.camera.top = 9;
keyLight.shadow.camera.bottom = -9;
keyLight.shadow.bias = -0.0006;
keyLight.shadow.normalBias = 0.02;
keyLight.shadow.radius = 3;
scene.add(keyLight);

// contact shadow under the model, so parts read as sitting in space
const shadowCatcher = new THREE.Mesh(
  new THREE.PlaneGeometry(60, 60),
  new THREE.ShadowMaterial({ opacity: 0.42, color: 0x000000 })
);
shadowCatcher.rotation.x = -Math.PI / 2;
shadowCatcher.receiveShadow = true;
shadowCatcher.visible = false;
scene.add(shadowCatcher);

const rimA = new THREE.PointLight(0x7df9ff, 22, 26, 2);
rimA.position.set(-6, 3, 5);
scene.add(rimA);

const rimB = new THREE.PointLight(0xff4ecd, 16, 24, 2);
rimB.position.set(6, -3, 4);
scene.add(rimB);

const grid = new THREE.GridHelper(44, 44, 0x2c4a66, 0x131b26);
grid.position.y = -3.9;
grid.material.transparent = true;
grid.material.opacity = 0.55;
grid.visible = false;
scene.add(grid);

const sketchGroup = new THREE.Group();
const modelGroup = new THREE.Group();
scene.add(sketchGroup, modelGroup);

const viewDepth = () => camera.position.distanceTo(controls.target);
const shelf = new HoloShelfView({ scene, camera, canvas: glCanvas, getDepth: viewDepth });
const shelfUi = new ShelfOverlay(6);
const binState = new BinState({ capacity: 16 });
const holoBin = new HoloBinView({ scene, camera, canvas: glCanvas, getDepth: viewDepth });
S.shelf = shelf;
S.shelfUi = shelfUi;
S.bin = holoBin;
S.binState = binState;
shelfUi.bays.forEach((bay, index) => {
  bay.addEventListener("click", () => onShelfBayClick(index));
});

// slow drifting motes: they give the empty space depth and parallax while the
// view orbits, at the cost of one draw call
function dustSprite() {
  const size = 64;
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext("2d");
  const glow = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
  glow.addColorStop(0, "rgba(255,255,255,1)");
  glow.addColorStop(0.35, "rgba(200,240,255,0.55)");
  glow.addColorStop(1, "rgba(160,220,255,0)");
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, size, size);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

function makeDust(count = 420) {
  const positions = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) {
    const radius = 6 + Math.random() * 16;
    const angle = Math.random() * Math.PI * 2;
    positions[i * 3] = Math.cos(angle) * radius;
    positions[i * 3 + 1] = (Math.random() - 0.5) * 14;
    positions[i * 3 + 2] = Math.sin(angle) * radius;
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  const material = new THREE.PointsMaterial({
    color: 0x9fd8ff,
    map: dustSprite(),
    size: 0.14,
    sizeAttenuation: true,
    transparent: true,
    opacity: 0.2,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    toneMapped: false,
  });
  const points = new THREE.Points(geometry, material);
  points.frustumCulled = false;
  return points;
}

S.dust = makeDust();
scene.add(S.dust);

/* --------------------------------------------------------------- helpers */

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const easeOutBack = (t) => 1 + 2.70158 * Math.pow(t - 1, 3) + 1.70158 * Math.pow(t - 1, 2);
const easeInOutCubic = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
// frame-rate independent approach: same feel at 30 and 120 fps
const damp = (current, target, rate, dt) => current + (target - current) * (1 - Math.exp(-rate * dt));

const _ray = new THREE.Raycaster();
const _plane = new THREE.Plane();
const _hit = new THREE.Vector3();
const _normal = new THREE.Vector3();
const _anchor = new THREE.Vector3();
const _ndc = new THREE.Vector2();
const _spherical = new THREE.Spherical();
const _offset = new THREE.Vector3();
const _orbitPos = new THREE.Vector3();
const _tipPool = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()];
const _tips = [null, null, null, null];

// Screen point -> world point on a plane that always faces the camera, so
// drawing keeps working after the view has been orbited by hand. Returns a
// shared vector; callers copy it if they keep it.
function normToWorld(nx, ny, z) {
  camera.getWorldDirection(_normal);
  _anchor.copy(camera.position).addScaledVector(_normal, CAM_DIST + z);
  _plane.setFromNormalAndCoplanarPoint(_normal, _anchor);
  _ndc.set(nx * 2 - 1, -(ny * 2 - 1));
  _ray.setFromCamera(_ndc, camera);
  return _ray.ray.intersectPlane(_plane, _hit) || _hit.set(0, 0, 0);
}

S.stark.manipulator = new StarkManipulator({
  camera,
  canvas: glCanvas,
  scene,
  modelRoot: modelGroup,
  callbacks: {
    onHover: starkHover,
    onGrab: starkGrab,
    onRelease: starkRelease,
    onReassemble: starkReassemble,
    onScrub: starkScrub,
    onToss: starkToss,
    onBimanual: starkBimanual,
    onDrop: starkDrop,
    onSnap: starkSnap,
    onSocketLock: starkSocketLock,
    onOrbit: starkOrbit,
  },
});

function videoRect() {
  const cw = glCanvas.clientWidth;
  const ch = glCanvas.clientHeight;
  const vw = video.videoWidth || 1280;
  const vh = video.videoHeight || 720;
  const scale = Math.min(cw / vw, ch / vh);
  const w = vw * scale;
  const h = vh * scale;
  return { x: (cw - w) / 2, y: (ch - h) / 2, w, h };
}

function toast(message, kind = "", ms = 3600) {
  const el = document.createElement("div");
  el.className = "toast " + kind;
  el.textContent = message;
  $("toasts").appendChild(el);
  setTimeout(() => {
    el.classList.add("out");
    setTimeout(() => el.remove(), 320);
  }, ms);
}

/* ---------------------------------------------------------------- voice */

const speech = {
  voice: null,
  busy: false,
  pick() {
    const list = window.speechSynthesis?.getVoices?.() || [];
    this.voice =
      list.find((v) => /^en/i.test(v.lang) && /samantha|google|aria|zira|female/i.test(v.name)) ||
      list.find((v) => /^en/i.test(v.lang)) ||
      null;
  },
  say(text) {
    if (!S.voice || !text || !window.speechSynthesis) return;
    try {
      const synth = window.speechSynthesis;
      synth.cancel();
      const utter = new SpeechSynthesisUtterance(String(text).slice(0, 240));
      if (this.voice) utter.voice = this.voice;
      utter.rate = 1.05;
      utter.pitch = 1;
      utter.volume = 0.95;
      utter.onstart = () => (this.busy = true);
      utter.onend = () => (this.busy = false);
      utter.onerror = () => (this.busy = false);
      synth.speak(utter);
    } catch {
      this.busy = false;
    }
  },
};

if (window.speechSynthesis) {
  speech.pick();
  window.speechSynthesis.onvoiceschanged = () => speech.pick();
}

let recognizer = null;

function startListening() {
  const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!Recognition) {
    $("opt-listen").checked = false;
    toast("Voice commands need Chrome or Edge", "warn");
    return;
  }
  recognizer = new Recognition();
  recognizer.lang = "en-US";
  recognizer.continuous = true;
  recognizer.interimResults = false;
  recognizer.onresult = (event) => {
    if (speech.busy) return;
    for (let i = event.resultIndex; i < event.results.length; i++) {
      if (event.results[i].isFinal) runVoiceCommand(event.results[i][0].transcript.toLowerCase());
    }
  };
  recognizer.onerror = (event) => {
    // no-speech is normal silence; anything else means we should stop trying
    if (event.error === "no-speech" || event.error === "aborted") return;
    stopListening();
    $("opt-listen").checked = false;
    toast(`Voice commands off (${event.error})`, "warn");
  };
  recognizer.onend = () => {
    if (S.listening) {
      try {
        recognizer.start();
      } catch {
        /* already restarted */
      }
    }
  };
  S.listening = true;
  try {
    recognizer.start();
  } catch {
    /* start() can throw while the previous session shuts down */
  }
  toast('Listening — say "generate", "clear", "undo"', "", 3200);
}

function stopListening() {
  S.listening = false;
  try {
    recognizer?.stop();
  } catch {
    /* ignore */
  }
  recognizer = null;
}

function runVoiceCommand(text) {
  if (/\b(clear|erase|reset|start over|delete all)\b/.test(text)) clearStrokes();
  else if (/\bundo\b/.test(text)) undo();
  else if (/\bredo\b/.test(text)) redoStroke();
  else if (/\b(line|circle|square|rectangle|box|triangle|star|helix|spiral|arc|freehand|pen)\b/.test(text)) {
    const word = text.match(/\b(line|circle|square|rectangle|box|triangle|star|helix|spiral|arc|freehand|pen)\b/)[1];
    const map = { square: "rect", box: "rect", rectangle: "rect", spiral: "helix", coil: "helix", pen: "free", freehand: "free" };
    setTool(map[word] || word);
  }
  else if (/\b(zoom in|closer|nearer)\b/.test(text)) zoomCamera(camera.position.distanceTo(controls.target) * 0.75);
  else if (/\b(zoom out|further|back off)\b/.test(text)) zoomCamera(camera.position.distanceTo(controls.target) * 1.35);
  else if (/\b(snapshot|photo|screenshot|picture)\b/.test(text)) snapshot();
  else if (/\b(generate|build|render)\b/.test(text)) generate();
  else if (/\b(back to drawing|draw again|edit)\b/.test(text)) backToDrawing();
  else if (/\b(stop|freeze)\b/.test(text)) setAutoRotate(false);
  else if (/\b(spin|rotate|turn)\b/.test(text)) setAutoRotate(true);
  else return;
  toast(`“${text.trim()}”`, "", 1600);
}

/* ---------------------------------------------------------------- tools */

const TOOLS = [
  { id: "free", label: "Free" },
  { id: "line", label: "Line" },
  { id: "rect", label: "Rect" },
  { id: "circle", label: "Circle" },
  { id: "triangle", label: "Tri" },
  { id: "star", label: "Star" },
  { id: "arc", label: "Arc" },
  { id: "helix", label: "Helix" },
];

const FINISHES = ["auto", "metal", "chrome", "glass", "ceramic", "plastic", "matte", "stone", "hologram", "velvet"];

function setTool(id, announce = true) {
  if (!TOOLS.some((t) => t.id === id)) return;
  S.tool = id;
  for (const btn of document.querySelectorAll("#toolset [data-tool]")) {
    const on = btn.dataset.tool === id;
    btn.classList.toggle("on", on);
    btn.setAttribute("aria-pressed", on ? "true" : "false");
  }
  if (announce) {
    const label = TOOLS.find((t) => t.id === id).label;
    toast(`Tool: ${label}`, "", 1500);
    speech.say(`${label} tool`);
  }
}

function cycleTool(dir = 1) {
  const i = TOOLS.findIndex((t) => t.id === S.tool);
  setTool(TOOLS[(i + dir + TOOLS.length) % TOOLS.length].id);
}

function toggleSnap() {
  S.snap = !S.snap;
  const box = $("opt-snap");
  if (box) box.checked = S.snap;
  toast(`Smart shapes ${S.snap ? "on" : "off"}`, "", 1800);
  speech.say(`Smart shapes ${S.snap ? "on" : "off"}`);
}

function cycleFinish() {
  const next = FINISHES[(FINISHES.indexOf(S.finish) + 1) % FINISHES.length];
  const select = $("opt-finish");
  select.value = next;
  select.dispatchEvent(new Event("change"));
}

/* --- parametric shapes: drag from a to b, get a clean stroke --- */

function shapePoints(tool, a, b) {
  const pts = [];
  const z = a.z;
  const V = (x, y, zz = z) => new THREE.Vector3(x, y, zz);
  const cx = (a.x + b.x) / 2;
  const cy = (a.y + b.y) / 2;
  const rx = Math.max(Math.abs(b.x - a.x) / 2, 0.02);
  const ry = Math.max(Math.abs(b.y - a.y) / 2, 0.02);

  if (tool === "line") return [a.clone(), b.clone()];

  if (tool === "rect") {
    const steps = 20;
    for (let i = 0; i <= steps; i++) pts.push(V(a.x + ((b.x - a.x) * i) / steps, a.y));
    for (let i = 1; i <= steps; i++) pts.push(V(b.x, a.y + ((b.y - a.y) * i) / steps));
    for (let i = 1; i <= steps; i++) pts.push(V(b.x + ((a.x - b.x) * i) / steps, b.y));
    for (let i = 1; i <= steps; i++) pts.push(V(a.x, b.y + ((a.y - b.y) * i) / steps));
    return pts;
  }

  if (tool === "circle") {
    for (let i = 0; i <= 96; i++) {
      const t = (i / 96) * Math.PI * 2;
      pts.push(V(cx + Math.cos(t) * rx, cy + Math.sin(t) * ry));
    }
    return pts;
  }

  if (tool === "triangle") {
    const corners = [V(cx, Math.max(a.y, b.y)), V(b.x, Math.min(a.y, b.y)), V(a.x, Math.min(a.y, b.y))];
    for (let i = 0; i < 3; i++) {
      const p = corners[i];
      const q = corners[(i + 1) % 3];
      for (let s = 0; s < 18; s++) pts.push(p.clone().lerp(q, s / 18));
    }
    pts.push(corners[0].clone());
    return pts;
  }

  if (tool === "star") {
    for (let i = 0; i <= 10; i++) {
      const t = (i / 10) * Math.PI * 2 - Math.PI / 2;
      const k = i % 2 === 0 ? 1 : 0.42;
      pts.push(V(cx + Math.cos(t) * rx * k, cy + Math.sin(t) * ry * k));
    }
    return pts;
  }

  if (tool === "arc") {
    for (let i = 0; i <= 64; i++) {
      const t = i / 64;
      const ang = Math.PI - t * Math.PI;
      pts.push(V(cx + Math.cos(ang) * rx, cy + Math.sin(ang) * ry));
    }
    return pts;
  }

  // helix: a real 3D coil from the drag start up to the drag end
  const turns = 3;
  for (let i = 0; i <= 140; i++) {
    const t = i / 140;
    const ang = t * Math.PI * 2 * turns;
    const r = Math.max(rx, 0.12);
    pts.push(V(cx + Math.cos(ang) * r, a.y + (b.y - a.y) * t, z + Math.sin(ang) * r));
  }
  return pts;
}

/* --- smart shapes: recognise what a freehand stroke meant --- */

function distToSegment(p, a, b) {
  const ab = b.clone().sub(a);
  const len2 = ab.lengthSq() || 1e-6;
  const t = clamp(p.clone().sub(a).dot(ab) / len2, 0, 1);
  return p.distanceTo(a.clone().addScaledVector(ab, t));
}

function simplifyPath(points, eps) {
  if (points.length < 3) return points.slice();
  const keep = new Array(points.length).fill(false);
  keep[0] = keep[points.length - 1] = true;
  const stack = [[0, points.length - 1]];
  while (stack.length) {
    const [first, last] = stack.pop();
    let far = -1;
    let dist = eps;
    for (let i = first + 1; i < last; i++) {
      const d = distToSegment(points[i], points[first], points[last]);
      if (d > dist) { dist = d; far = i; }
    }
    if (far !== -1) {
      keep[far] = true;
      stack.push([first, far], [far, last]);
    }
  }
  return points.filter((_, i) => keep[i]);
}

function recognizeStroke(points) {
  if (points.length < 6) return null;
  const a = points[0];
  const b = points[points.length - 1];
  let perimeter = 0;
  for (let i = 1; i < points.length; i++) perimeter += points[i].distanceTo(points[i - 1]);
  if (perimeter < 0.8) return null;

  const chord = a.distanceTo(b);
  let dev = 0;
  for (const p of points) dev = Math.max(dev, distToSegment(p, a, b));
  if (chord > 0.4 && dev < chord * 0.055) {
    return { label: "line", points: [a.clone(), b.clone()] };
  }

  if (a.distanceTo(b) > perimeter * 0.25) return null;

  const cx = points.reduce((s, p) => s + p.x, 0) / points.length;
  const cy = points.reduce((s, p) => s + p.y, 0) / points.length;
  const radii = points.map((p) => Math.hypot(p.x - cx, p.y - cy));
  const mean = radii.reduce((s, r) => s + r, 0) / radii.length;
  const spread = Math.sqrt(radii.reduce((s, r) => s + (r - mean) ** 2, 0) / radii.length);

  const rMax = Math.max(...radii);
  const rMin = Math.min(...radii);
  // a square also has a steady mean radius, so require a steady radius in every
  // direction: its corners are ~1.41x the edge distance, a circle's are not
  if (mean > 0.25 && spread / mean < 0.17 && rMax / Math.max(rMin, 1e-6) < 1.2) {
    const xs = points.map((p) => p.x);
    const ys = points.map((p) => p.y);
    const rx = (Math.max(...xs) - Math.min(...xs)) / 2;
    const ry = (Math.max(...ys) - Math.min(...ys)) / 2;
    const centre = new THREE.Vector3(cx, cy, points[0].z);
    return { label: "circle", points: shapePoints("circle", centre.clone().add(new THREE.Vector3(-rx, -ry, 0)), centre.clone().add(new THREE.Vector3(rx, ry, 0))) };
  }

  const corners = simplifyPath(points, perimeter * 0.035);
  const ring = corners.slice(0, -1);
  if (ring.length >= 4 && ring.length <= 6) {
    const right = ring.every((p, i) => {
      const prev = ring[(i - 1 + ring.length) % ring.length];
      const next = ring[(i + 1) % ring.length];
      const u = prev.clone().sub(p).normalize();
      const v = next.clone().sub(p).normalize();
      return Math.abs(u.dot(v)) < 0.5; // roughly 60°..120°
    });
    if (right) {
      const xs = points.map((p) => p.x);
      const ys = points.map((p) => p.y);
      const lo = new THREE.Vector3(Math.min(...xs), Math.min(...ys), points[0].z);
      const hi = new THREE.Vector3(Math.max(...xs), Math.max(...ys), points[0].z);
      return { label: ring.length === 3 ? "triangle" : "rectangle", points: shapePoints(ring.length === 3 ? "triangle" : "rect", lo, hi) };
    }
  }
  return null;
}

/* ------------------------------------------------------------ strokes */

function makeStrokeMaterial(color) {
  if (S.holo) {
    return createHologramMaterial({ preset: S.holoTint, tint: color, scan: 34, speed: 1.8 });
  }
  return new THREE.MeshStandardMaterial({
    color: color.clone().multiplyScalar(0.22),
    emissive: color,
    emissiveIntensity: 0.72,
    metalness: 0.15,
    roughness: 0.35,
    envMapIntensity: 0.2,
    toneMapped: false,
  });
}

function strokeColorFor(z, index = 0) {
  const hue = (0.5 + z * 0.08 + index * 0.11 + 1) % 1;
  return new THREE.Color().setHSL(hue, 0.95, 0.62);
}

function tubeFromPoints(points, radius, segments = 8) {
  const curve = new THREE.CatmullRomCurve3(points);
  const tubular = clamp(Math.round(points.length * 5), 16, 500);
  return new THREE.TubeGeometry(curve, tubular, radius, segments, false);
}

function haloLayer(points, color, radius, opacity) {
  const tint = S.holo ? new THREE.Color(presetFor(S.holoTint).accent) : color;
  return new THREE.Mesh(
    tubeFromPoints(points, radius, 6),
    new THREE.MeshBasicMaterial({
      color: tint,
      transparent: true,
      opacity,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      toneMapped: false,
    })
  );
}

function buildStrokeMesh(points, index = 0) {
  const group = new THREE.Group();
  const z = points.reduce((acc, p) => acc + p.z, 0) / points.length;
  const color = strokeColorFor(z / 2.5, index);

  const core = new THREE.Mesh(tubeFromPoints(points, STROKE_RADIUS, 12), makeStrokeMaterial(color));
  const glowA = haloLayer(points, color, STROKE_RADIUS * 2.0, 0.5);
  const glowB = haloLayer(points, color, STROKE_RADIUS * 3.4, 0.12);
  group.add(core, glowA, glowB);

  const capGeometry = new THREE.SphereGeometry(STROKE_RADIUS, 12, 8);
  const capMaterial = makeStrokeMaterial(color);
  for (const end of [points[0], points[points.length - 1]]) {
    const cap = new THREE.Mesh(capGeometry, capMaterial);
    cap.position.copy(end);
    group.add(cap);
  }
  return group;
}

function disposeGroup(group) {
  group.traverse((obj) => {
    obj.geometry?.dispose();
    const materials = Array.isArray(obj.material)
      ? obj.material
      : obj.material ? [obj.material] : [];
    for (const material of materials) {
      material.map?.dispose();
      material.dispose();
    }
  });
  group.clear();
}

function startStroke(point) {
  if (S.generated || S.strokes.length >= MAX_STROKES) return;
  S.drawing = true;
  S.shapeAnchor = point.clone();
  S.live = [point.clone()];
  S.liveMesh = new THREE.Group();
  sketchGroup.add(S.liveMesh);
}

function addStrokePoint(point) {
  if (!S.drawing || !S.live) return;
  if (S.tool !== "free" && S.shapeAnchor) {
    S.live = shapePoints(S.tool, S.shapeAnchor, point);
    refreshLiveMesh();
    return;
  }
  const last = S.live[S.live.length - 1];
  if (last.distanceTo(point) < 0.018) return;
  S.live.push(point.clone());
  if (S.live.length > MAX_POINTS) S.live.shift();
  refreshLiveMesh();
}

let liveStamp = 0;
function refreshLiveMesh() {
  const now = performance.now();
  if (now - liveStamp < 60 || !S.live || S.live.length < 2) return;
  liveStamp = now;
  if (S.liveMesh) {
    disposeGroup(S.liveMesh);
    sketchGroup.remove(S.liveMesh);
  }
  S.liveMesh = buildStrokeMesh(S.live, S.strokes.length);
  sketchGroup.add(S.liveMesh);
}

function endStroke() {
  S.drawing = false;
  if (S.liveMesh) {
    disposeGroup(S.liveMesh);
    sketchGroup.remove(S.liveMesh);
    S.liveMesh = null;
  }
  if (S.live && S.live.length >= 2) {
    let points = S.live;
    if (S.tool === "free" && S.snap) {
      const hit = recognizeStroke(points);
      if (hit) {
        points = hit.points;
        toast(`Snapped to ${hit.label}`, "", 1400);
      }
    }
    S.redo = [];
    S.strokes.push(points);
    sketchGroup.add(buildStrokeMesh(points, S.strokes.length - 1));
    S.graceUntil = performance.now() + 900;
    updateCount();
    navigator.vibrate?.(8);
    saveSketch();
  }
  S.live = null;
  S.shapeAnchor = null;
}

function undo() {
  if (S.generated) return;
  if (S.drawing) endStroke();
  const last = S.strokes.pop();
  if (!last) return;
  S.redo.push(last);
  S.graceUntil = performance.now() + 700;
  toast("Undone", "", 1200);
  speech.say("Undone");
  const meshes = sketchGroup.children;
  const mesh = meshes[meshes.length - 1];
  if (mesh) {
    disposeGroup(mesh);
    sketchGroup.remove(mesh);
  }
  updateCount();
  saveSketch();
}

function redoStroke() {
  if (S.generated) return;
  const next = S.redo.pop();
  if (!next) {
    toast("Nothing to redo", "warn", 1400);
    return;
  }
  S.strokes.push(next);
  sketchGroup.add(buildStrokeMesh(next, S.strokes.length - 1));
  S.graceUntil = performance.now() + 700;
  toast("Redone", "", 1200);
  updateCount();
  saveSketch();
}

function clearStrokes(announce = true) {
  if (announce && !S.strokes.length) return;
  S.drawing = false;
  S.live = null;
  S.liveMesh = null;
  S.strokes = [];
  S.redo = [];
  disposeGroup(sketchGroup);
  updateCount();
  saveSketch();
  if (announce) {
    toast("Sketch cleared", "", 1400);
    speech.say("Cleared");
  }
}

/* the last sketch survives a reload, so an accidental refresh costs nothing */
function saveSketch() {
  try {
    const data = S.strokes.slice(-24).map((stroke) =>
      stroke.filter((_, i) => i % 3 === 0 || i === stroke.length - 1)
        .map((p) => [+p.x.toFixed(2), +p.y.toFixed(2), +p.z.toFixed(2)])
    );
    localStorage.setItem("air3d.sketch", JSON.stringify(data));
  } catch {
    /* storage full or blocked — the sketch is still on screen */
  }
}

function loadSketch() {
  try {
    const raw = JSON.parse(localStorage.getItem("air3d.sketch") || "[]");
    if (!Array.isArray(raw) || !raw.length) return;
    for (const stroke of raw.slice(0, MAX_STROKES)) {
      if (!Array.isArray(stroke) || stroke.length < 2) continue;
      const pts = stroke
        .filter((p) => Array.isArray(p) && p.length >= 3)
        .map((p) => new THREE.Vector3(+p[0] || 0, +p[1] || 0, +p[2] || 0));
      if (pts.length < 2) continue;
      S.strokes.push(pts);
      sketchGroup.add(buildStrokeMesh(pts, S.strokes.length - 1));
    }
    if (S.strokes.length) {
      updateCount();
      toast(`Restored ${S.strokes.length} strokes from last time`, "", 3200);
    }
  } catch {
    /* nothing saved, or the JSON is stale */
  }
}

function updateCount() {
  const n = S.strokes.length;
  $("stroke-count").textContent = `${n} stroke${n === 1 ? "" : "s"}`;
  refreshQuickbar();
}

/* --------------------------------------------------------- hand tracking */

const HAND_CONNECTIONS = [
  [0, 1], [1, 2], [2, 3], [3, 4], [0, 5], [5, 6], [6, 7], [7, 8],
  [5, 9], [9, 10], [10, 11], [11, 12], [9, 13], [13, 14], [14, 15], [15, 16],
  [13, 17], [17, 18], [18, 19], [19, 20], [0, 17],
];

let handLandmarker = null;
let lastVideoTime = -1;
let camStream = null;

function cameraReason(err) {
  switch (err?.name) {
    case "NotAllowedError":
    case "PermissionDeniedError":
      return "camera permission was blocked";
    case "NotFoundError":
    case "DevicesNotFoundError":
      return "no camera found";
    case "NotReadableError":
    case "TrackStartError":
      return "the camera is busy in another app";
    case "OverconstrainedError":
      return "the camera rejected the requested video mode";
    case "SecurityError":
      return "camera access needs https";
    default:
      return err?.message || "camera failed to start";
  }
}

async function initCamera() {
  if (!window.isSecureContext && !["localhost", "127.0.0.1"].includes(location.hostname)) {
    const err = new Error("camera access needs https");
    err.name = "SecurityError";
    throw err;
  }
  if (!navigator.mediaDevices?.getUserMedia) throw new Error("this browser exposes no camera API");
  const wide = {
    video: {
      facingMode: "user",
      width: { ideal: 1920 },
      height: { ideal: 1080 },
      frameRate: { ideal: 30 },
      resizeMode: "none",
    },
    audio: false,
  };
  const attempts = [
    wide,
    { video: { facingMode: "user" }, audio: false },
    { video: true, audio: false },
  ];
  let lastError = null;
  for (const constraints of attempts) {
    try {
      camStream = await navigator.mediaDevices.getUserMedia(constraints);
      lastError = null;
      break;
    } catch (err) {
      lastError = err;
      // Asking again cannot undo a denied permission or an insecure page.
      if (["NotAllowedError", "PermissionDeniedError", "SecurityError"].includes(err?.name)) break;
    }
  }
  if (lastError) throw lastError;
  await tuneTrack();
  video.srcObject = camStream;
  await video.play().catch(() => {});
  // loadedmetadata can fire before this line runs, so listen for data instead
  // and cap the wait: a stream that never delivers must not stall the loader.
  if (video.readyState < 2) {
    await new Promise((resolve) => {
      const done = () => {
        video.removeEventListener("loadeddata", done);
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(done, 4000);
      video.addEventListener("loadeddata", done);
    });
  }
  S.camReady = true;
}

async function tuneTrack() {
  const track = camStream?.getVideoTracks?.()[0];
  if (!track) return;
  const caps = track.getCapabilities?.() || {};
  const advanced = [];
  if (caps.zoom) advanced.push({ zoom: caps.zoom.min });
  if (caps.focusMode?.includes("continuous")) advanced.push({ focusMode: "continuous" });
  if (caps.exposureMode?.includes("continuous")) advanced.push({ exposureMode: "continuous" });
  if (caps.whiteBalanceMode?.includes("continuous")) {
    advanced.push({ whiteBalanceMode: "continuous" });
  }
  if (advanced.length) {
    try {
      await track.applyConstraints({ advanced });
    } catch {
      /* the camera does not have to honour every hint */
    }
  }
  const settings = track.getSettings?.() || {};
  if (settings.width) S.camRes = `${settings.width}x${settings.height}`;
}

const HAND_MODEL_URL =
  "https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task";

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${Math.round(ms / 1000)}s`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// ~8 MB model: fetch it here so the loader can show progress, and so MediaPipe
// finds it in the HTTP cache instead of downloading it behind a silent spinner.
async function preloadModel(url, onProgress) {
  try {
    const res = await fetch(url);
    if (!res.ok || !res.body) return;
    const total = Number(res.headers.get("Content-Length")) || 0;
    const reader = res.body.getReader();
    let got = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      got += value.length;
      if (total) onProgress(got, total);
    }
  } catch {
    /* no progress pass is fine — MediaPipe will fetch it itself */
  }
}

async function initHands(onProgress) {
  const vision = await import(
    "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/vision_bundle.mjs"
  );
  if (onProgress) await preloadModel(HAND_MODEL_URL, onProgress);
  const fileset = await vision.FilesetResolver.forVisionTasks(
    "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm"
  );
  const options = {
    baseOptions: {
      modelAssetPath: HAND_MODEL_URL,
      delegate: "GPU",
    },
    runningMode: "VIDEO",
    numHands: 2,
    minHandDetectionConfidence: 0.55,
    minHandPresenceConfidence: 0.5,
    minTrackingConfidence: 0.5,
  };
  try {
    handLandmarker = await vision.HandLandmarker.createFromOptions(fileset, options);
  } catch (err) {
    options.baseOptions.delegate = "CPU";
    handLandmarker = await vision.HandLandmarker.createFromOptions(fileset, options);
  }
}

/* One filter / state machine / pose interpolator per handedness label, so a
   hand keeps its identity when MediaPipe reorders the array. */
const handTrackers = new Map();

function trackerFor(label) {
  let tracker = handTrackers.get(label);
  if (!tracker) {
    tracker = {
      filter: createLandmarkFilter(),
      handFilter: new HandFilter(),
      handFrame: null,
      machine: new GestureStateMachine(),
      interpolator: createPoseInterpolator({ maxExtrapolationMs: 55 }),
      worldFilter: createLandmarkFilter({ minCutoff: 1.5, beta: 0.02, dCutoff: 1.2 }),
      worldInterpolator: createPoseInterpolator({ maxExtrapolationMs: 55 }),
      lastSeen: 0,
      seeded: false,
      worldSeeded: false,
    };
    handTrackers.set(label, tracker);
  }
  return tracker;
}

function pruneTrackers(now) {
  for (const [label, tracker] of handTrackers) {
    if (now - tracker.lastSeen > 600) handTrackers.delete(label);
  }
}

function trackHands() {
  if (!handLandmarker || video.readyState < 2) return;
  if (video.currentTime === lastVideoTime) return;
  const now = performance.now();
  // Inference is capped at 24-30 Hz; the render loop fills the gaps at 60 fps.
  if (now - S.lastDetectAt < 1000 / Math.max(12, S.handHz)) return;
  try {
    const res = handLandmarker.detectForVideo(video, now);
    if (video.currentTime === lastVideoTime) return;
    lastVideoTime = video.currentTime;
    S.lastDetectAt = now;
    const landmarks = res?.landmarks || [];
    const worldLandmarks = res?.worldLandmarks || [];
    const handedness = res?.handedness || [];
    const byLabel = new Map();
    let confidence = 0;
    landmarks.slice(0, 2).forEach((lm, i) => {
      const label = handedness[i]?.[0]?.categoryName || `hand-${i}`;
      const score = Number(handedness[i]?.[0]?.score) || 0.65;
      confidence = Math.max(confidence, score);
      let key = label;
      let suffix = 2;
      while (byLabel.has(key)) key = `${label}-${suffix++}`;
      byLabel.set(key, { lm, world: worldLandmarks[i] || null });
    });
    S.trackConfidence = confidence;
    if (byLabel.size) {
      S.lastDetectAt = now;
      const hands = [];
      const keys = [];
      for (const [key, entry] of byLabel) {
        const tracker = trackerFor(key);
        if (!tracker.seeded) {
          tracker.filter.reset(entry.lm);
          tracker.seeded = true;
        }
        const pose = tracker.filter.filter(entry.lm, now);
        tracker.interpolator.push(pose, now);
        const worldSource = entry.world || entry.lm;
        tracker.handFrame = tracker.handFilter.update(entry.lm, worldSource, now);
        if (!tracker.worldSeeded) {
          tracker.worldFilter.reset(worldSource);
          tracker.worldSeeded = true;
        }
        const worldPose = tracker.worldFilter.filter(worldSource, now);
        tracker.worldInterpolator.push(worldPose, now);
        tracker.lastSeen = now;
        hands.push(pose);
        keys.push(key);
      }
      S.hands = hands;
      S.handKeys = keys;
      S.hand = hands[0];
      S.handSeen = now;
      pruneTrackers(now);
    } else if (now - S.handSeen > 350) {
      S.hand = null;
      S.hands = [];
      S.handKeys = [];
      S.trackConfidence = 0;
      pruneTrackers(now);
      if (S.drawing) endStroke();
    }
  } catch (err) {
    /* a dropped frame is not fatal */
  }
}

const dist2 = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);

function landmarkToWorld(lm, distance = CAM_DIST, target = _hit) {
  const r = videoRect();
  const px = r.x + (1 - lm.x) * r.w;
  const py = r.y + lm.y * r.h;
  const nx = px / Math.max(glCanvas.clientWidth, 1);
  const ny = py / Math.max(glCanvas.clientHeight, 1);
  let z = -(lm.z || 0) * DEPTH_GAIN;
  if (Math.abs(z) < 0.12) z = 0;
  z = clamp(z, -2.6, 2.6);
  camera.getWorldDirection(_normal);
  _anchor.copy(camera.position).addScaledVector(_normal, distance + z);
  _plane.setFromNormalAndCoplanarPoint(_normal, _anchor);
  _ndc.set(nx * 2 - 1, -(ny * 2 - 1));
  _ray.setFromCamera(_ndc, camera);
  return _ray.ray.intersectPlane(_plane, target) || target.set(0, 0, 0);
}

const HOLD_MS = 1100;

const FINGERS = [
  { key: "thumb", tip: 4, pip: 3, color: "#ffe66d" },
  { key: "index", tip: 8, pip: 6, color: "#7df9ff" },
  { key: "middle", tip: 12, pip: 10, color: "#8affc1" },
  { key: "ring", tip: 16, pip: 14, color: "#c9a7ff" },
  { key: "pinky", tip: 20, pip: 18, color: "#ff4ecd" },
];
const FINGER_TIPS = new Set(FINGERS.map((finger) => finger.tip));

const GESTURE_LABEL = {
  "pinch-index": "pinch · draw",
  "pinch-middle": "pinch · tool",
  "pinch-ring": "pinch · snap",
  "pinch-pinky": "pinch · finish",
  peace: "peace · orbit",
  palm: "palm · aim",
  point: "point · aim",
  fist: "",
  none: "",
};

const PINCH_FINGERS = FINGERS.slice(1);
const PINCH_KEYS = ["index", "middle", "ring", "pinky"];
const readCache = [];
const readsPool = [];
const NOOP = () => {};
const palmPrev = { x: 0, y: 0 };

// Reads all 21 landmarks into something the rest of the app can act on:
// which fingers are extended, how far the thumb is from each fingertip, and
// which fingertip the thumb is actually touching. The result object is reused
// so the 60 fps path does not allocate.
function readHand(lm, out) {
  const read = out || {};
  const extended = read.extended || (read.extended = [false, false, false, false, false]);
  const pinch = read.pinch || (read.pinch = { index: 9, middle: 9, ring: 9, pinky: 9 });
  const palm = Math.max(dist2(lm[0], lm[9]), 0.02);
  for (let i = 0; i < FINGERS.length; i += 1) {
    const f = FINGERS[i];
    extended[i] = f.key === "thumb"
      ? dist2(lm[4], lm[5]) / palm > 0.85
      : dist2(lm[f.tip], lm[0]) > dist2(lm[f.pip], lm[0]) * 1.12;
  }
  for (let i = 0; i < PINCH_FINGERS.length; i += 1) {
    const f = PINCH_FINGERS[i];
    pinch[f.key] = dist2(lm[f.tip], lm[4]) / palm;
  }

  let closest = "index";
  for (const key of ["middle", "ring", "pinky"]) {
    if (pinch[key] < pinch[closest]) closest = key;
  }
  let runnerUp = 9;
  for (const key of PINCH_KEYS) {
    if (key !== closest) runnerUp = Math.min(runnerUp, pinch[key]);
  }
  const FINGER_AT = { index: 1, middle: 2, ring: 3, pinky: 4 };
  // the thumb must clearly favour one finger, and the target finger has to reach
  // out to meet it — a curled finger resting against the thumb is a peace sign,
  // not a pinch
  const pinching =
    pinch[closest] < 0.5 &&
    runnerUp > pinch[closest] * 1.3 &&
    (closest === "index" || extended[FINGER_AT[closest]]);

  let held = 0;
  for (let i = 0; i < extended.length; i += 1) if (extended[i]) held += 1;
  let gesture = "none";
  // a closed fist rests the thumb against the index, so it must win over "pinch"
  if (held === 0) gesture = "fist";
  else if (pinching) gesture = `pinch-${closest}`;
  else if (extended[1] && extended[2] && !extended[3] && !extended[4]) gesture = "peace";
  else if (extended[1] && !extended[2] && !extended[3] && !extended[4]) gesture = "point";
  else if (held >= 4) gesture = "palm";

  read.lm = lm;
  read.palm = palm;
  read.held = held;
  read.closest = closest;
  read.gesture = gesture;
  read.pinching = pinching;
  return read;
}

function tickHold(kind, onFire) {
  if (!kind) {
    S.holdKind = "";
    S.holdStart = 0;
    S.holdAnchor = null;
    return;
  }
  const wrist = S.hand[0];
  if (S.holdKind !== kind) {
    S.holdKind = kind;
    S.holdStart = performance.now();
    S.holdAnchor = { x: wrist.x, y: wrist.y };
    return;
  }
  const drift = Math.hypot(wrist.x - S.holdAnchor.x, wrist.y - S.holdAnchor.y);
  if (drift > 0.09) {
    S.holdStart = performance.now();
    S.holdAnchor = { x: wrist.x, y: wrist.y };
    return;
  }
  if (performance.now() - S.holdStart < HOLD_MS) return;
  S.holdKind = "";
  S.holdStart = 0;
  S.holdAnchor = null;
  onFire();
}

function holdProgress() {
  if (!S.holdKind) return 0;
  return clamp((performance.now() - S.holdStart) / HOLD_MS, 0, 1);
}

let chipLabel = "";
function updateGestureChip() {
  const chip = $("chip-gest");
  const show = S.mode === "hand" && !!S.hand;
  chip.classList.toggle("show", show);
  chip.classList.toggle("act", !!S.holdKind);
  const label = show ? GESTURE_LABEL[S.gesture] || S.gesture : "";
  if (label !== chipLabel) {
    chipLabel = label;
    chip.textContent = label;
  }
}

/* ---------------------------------------------------------- quick actions */

const DWELL_MS = 620;

const QUICK_ACTIONS = {
  undo: () => undo(),
  redo: () => redoStroke(),
  clear: () => clearStrokes(),
  back: () => backToDrawing(),
  shot: () => snapshot(),
};

function quickButtons() {
  return Array.from(document.querySelectorAll("#quickbar [data-action]"));
}

function clearDwell() {
  if (!S.dwell) return;
  S.dwell.el?.classList.remove("aim");
  S.dwell.el?.style.setProperty("--dwell", "0");
  S.dwell = null;
}

function refreshQuickbar() {
  const bar = $("quickbar");
  if (!bar) return;
  bar.hidden = S.mode === "idle";
  for (const btn of quickButtons()) {
    const action = btn.dataset.action;
    if (action === "back" || action === "shot") btn.hidden = !S.generated;
    else btn.hidden = S.generated;
    if (action === "undo") btn.disabled = !S.strokes.length;
    else if (action === "redo") btn.disabled = !S.redo.length;
    else if (action === "clear") btn.disabled = !S.strokes.length;
  }
}

// Undo and clear used to fire from open-palm and fist poses, which the tracker
// read during ordinary drawing. Now the fingertip has to be aimed at a button
// and held there: nothing destructive happens without a deliberate target.
function updateQuickDwell(read) {
  const aiming =
    S.mode === "hand" && read && !S.drawing &&
    (read.gesture === "point" || read.gesture === "palm");
  if (!aiming || performance.now() < S.dwellLock) {
    clearDwell();
    return;
  }

  const r = videoRect();
  const tip = read.lm[8];
  const x = r.x + (1 - tip.x) * r.w;
  const y = r.y + tip.y * r.h;

  let hit = null;
  for (const btn of quickButtons()) {
    if (btn.hidden || btn.disabled) continue;
    const box = btn.getBoundingClientRect();
    if (x >= box.left - 12 && x <= box.right + 12 && y >= box.top - 12 && y <= box.bottom + 12) {
      hit = btn;
      break;
    }
  }
  if (!hit) {
    clearDwell();
    return;
  }

  if (!S.dwell || S.dwell.id !== hit.dataset.action) {
    clearDwell();
    S.dwell = { id: hit.dataset.action, start: performance.now(), el: hit };
    hit.classList.add("aim");
  }
  const t = clamp((performance.now() - S.dwell.start) / DWELL_MS, 0, 1);
  hit.style.setProperty("--dwell", t.toFixed(3));
  if (t >= 1) {
    const fire = QUICK_ACTIONS[S.dwell.id];
    clearDwell();
    S.dwellLock = performance.now() + 1100; // one action per deliberate aim
    fire?.();
  }
}

/* --------------------------------------------------------- camera by hand */

function cameraSpherical() {
  return _spherical.setFromVector3(_offset.copy(camera.position).sub(controls.target));
}

function orbitCamera(dx, dy) {
  const sph = cameraSpherical();
  sph.theta -= dx * 5.2;
  sph.phi = clamp(sph.phi - dy * 4.2, 0.18, Math.PI - 0.18);
  sph.radius = clamp(sph.radius, controls.minDistance, controls.maxDistance);
  camera.position.copy(controls.target).add(_orbitPos.setFromSpherical(sph));
  camera.lookAt(controls.target);
}

function zoomCamera(radius) {
  _offset.copy(camera.position).sub(controls.target);
  const len = _offset.length() || 1;
  const want = clamp(radius, controls.minDistance, controls.maxDistance);
  camera.position.copy(controls.target).add(_offset.multiplyScalar(want / len));
  camera.lookAt(controls.target);
}

function processHand() {
  const hands = S.hands || [];
  if (!hands.length) {
    S.smoothed = false;
    S.gesture = "none";
    S.handModel = false;
    S.lastModelYaw = null;
    S.read = null;
    readsPool.length = 0;
    S.reads = readsPool;
    S.zoomRef = 0;
    S.orbitPrev = null;
    clearDwell();
    tickHold("", NOOP);
    updateGestureChip();
    return;
  }

  readsPool.length = hands.length;
  for (let i = 0; i < hands.length; i += 1) {
    readCache[i] = readCache[i] || {};
    readsPool[i] = readHand(hands[i], readCache[i]);
  }
  S.reads = readsPool;
  let drawing = -1;
  for (let i = 0; i < readsPool.length; i += 1) {
    if (readsPool[i].gesture === "pinch-index") { drawing = i; break; }
  }
  const active = readsPool[drawing >= 0 ? drawing : 0];
  S.hand = active.lm;
  S.read = active;
  S.gesture = active.gesture;
  updateGestureChip();

  const lm = active.lm;
  palmPrev.x = lm[9].x;
  palmPrev.y = lm[9].y;

  // two open hands: the spread between them is the zoom ring
  let bothFree = hands.length === 2;
  if (bothFree) {
    for (let i = 0; i < readsPool.length; i += 1) {
      if (readsPool[i].gesture === "pinch-index") { bothFree = false; break; }
    }
  }
  if (bothFree) {
    const spread = dist2(hands[0][0], hands[1][0]);
    if (!S.zoomRef) {
      S.zoomRef = spread;
      S.zoomRadius = camera.position.distanceTo(controls.target);
    }
    if (S.zoomRef > 0.02) {
      // aim for a target radius and let the frame loop ease into it, so a
      // shaky second hand does not jolt the camera
      S.zoomTarget = clamp(
        S.zoomRadius * (S.zoomRef / Math.max(spread, 0.05)),
        controls.minDistance,
        controls.maxDistance
      );
    }
  } else {
    S.zoomRef = 0;
  }

  // peace: palm movement orbits the camera
  if (active.gesture === "peace") {
    if (S.orbitPrev) orbitCamera(palmPrev.x - S.orbitPrev.x, palmPrev.y - S.orbitPrev.y);
    if (!S.orbitPrev) S.orbitPrev = { x: 0, y: 0 };
    S.orbitPrev.x = palmPrev.x;
    S.orbitPrev.y = palmPrev.y;
  } else {
    S.orbitPrev = null;
  }

  updateQuickDwell(active);

  if (S.generated) {
    if (starkActive()) {
      // the manipulator owns part-level transforms; do not also steer the model
      S.handModel = false;
      S.lastModelYaw = null;
    } else {
      if (!S.handModel) {
        S.handModel = true;
        S.modelYawBase = modelGroup.rotation.y;
      }
      if (active.gesture !== "peace" && !S.dwell) {
        const nextYaw = (1 - lm[8].x - 0.5) * 2.6;
        if (S.lastModelYaw !== null) S.inertia.push(nextYaw - S.lastModelYaw, 1 / 30);
        S.lastModelYaw = nextYaw;
        S.modelYaw = nextYaw;
        S.modelPitch = clamp((lm[8].y - 0.5) * 1.1, -0.55, 0.55);
      }
    }
    tickHold("", NOOP);
    return;
  }

  S.handModel = false;
  S.lastModelYaw = null;
  const raw = landmarkToWorld(lm[8]);
  if (!S.smoothed || !S.drawing) {
    S.smooth.copy(raw);
    S.smoothed = true;
  } else {
    S.smooth.lerp(raw, 0.32);
  }

  const canHold = performance.now() > S.graceUntil;
  const indexPinch = active.closest === "index" ? active.pinch.index : 9;
  const penDown = active.held > 0 && indexPinch < (S.drawing ? 0.72 : 0.5);

  if (penDown && !S.drawing) {
    tickHold("", NOOP);
    startStroke(S.smooth.clone());
  } else if (!penDown && S.drawing) {
    tickHold("", NOOP);
    endStroke();
  } else if (penDown) {
    tickHold("", NOOP);
    addStrokePoint(S.smooth);
  } else if (canHold && active.gesture === "pinch-middle") {
    tickHold("tool", () => cycleTool(1));
  } else if (canHold && active.gesture === "pinch-ring") {
    tickHold("snap", () => toggleSnap());
  } else if (canHold && active.gesture === "pinch-pinky") {
    tickHold("finish", () => cycleFinish());
  } else {
    tickHold("", NOOP);
  }
}

/* ------------------------------------------------------ stark manipulation */

const starkInput = {
  right: null, left: null, explode: 0, slice: 0,
};
const radialInput = {
  wrist: { x: 0, y: 0 }, leftGesture: "", index: { x: 0, y: 0 }, indexGesture: "", now: 0,
};
const telemetryInput = { confidence: 0, mode: "ORBIT", fps: 0 };
function makeStarkHand() {
  return {
    present: false, lm: null, gesture: "", label: "", screenX: 0, screenY: 0, wristX: 0, wristY: 0,
    indexX: 0, indexY: 0, ndcX: 0, ndcY: 0, pinching: false, pinchStarted: false,
    pinchReleased: false, palmScale: 1,
    worldLm: null, curl: null, pinchDistance: 9,
    handPos: new THREE.Vector3(), handMatrix: new THREE.Matrix4(),
    handQuat: new THREE.Quaternion(), hasHandQuat: false,
  };
}
const starkRight = makeStarkHand();
const starkLeft = makeStarkHand();
const _handAnchor = new THREE.Vector3();

const formatDims = (d) =>
  `${(d?.[0] || 0).toFixed(2)} × ${(d?.[1] || 0).toFixed(2)} × ${(d?.[2] || 0).toFixed(2)}`;

function starkActive() {
  return !!(S.stark.on && S.holo && S.generated && S.compiled && S.mode === "hand");
}

function fillStarkHand(target, key, now) {
  const tracker = handTrackers.get(key);
  if (!tracker) return false;
  const pose = tracker.interpolator.sample(now) || tracker.filter.pose;
  const worldPose = tracker.worldInterpolator.sample(now) || tracker.worldFilter.pose;
  target.present = true;
  target.lm = pose;
  target.worldLm = worldPose;
  target.label = key;
  target.gesture = tracker.machine.update(pose);
  const handFrame = tracker.handFrame;
  const r = videoRect();
  target.indexX = r.x + (1 - pose[8].x) * r.w;
  target.indexY = r.y + pose[8].y * r.h;
  target.wristX = r.x + (1 - pose[0].x) * r.w;
  target.wristY = r.y + pose[0].y * r.h;
  target.pinching = handFrame ? handFrame.pinching : target.gesture === "PINCH_GRAB";
  target.pinchStarted = !!handFrame?.pinchStarted;
  target.pinchReleased = !!handFrame?.pinchReleased;
  target.palmScale = handFrame?.palmScale || 1;
  target.pinchDistance = handFrame?.pinchRatio
    ?? dist2(pose[4], pose[8]) / Math.max(dist2(pose[0], pose[9]), 0.02);
  target.curl = fingerCurlAngles(worldPose?.[5] ? worldPose : pose);
  target.ndcX = handFrame?.ndcX ?? ((1 - (pose[4].x + pose[8].x) * 0.5) * 2 - 1);
  target.ndcY = handFrame?.ndcY ?? (-(((pose[4].y + pose[8].y) * 0.5) * 2 - 1));
  if (handFrame?.quaternion) {
    target.handQuat.copy(handFrame.quaternion);
    target.hasHandQuat = true;
  }

  // The rigid anchor sits midway between thumb and index tips, not on the
  // wrist: that is the point the user perceives as "between my fingers".
  const ax = handFrame?.midpoint?.x ?? (pose[4].x + pose[8].x) * 0.5;
  const ay = handFrame?.midpoint?.y ?? (pose[4].y + pose[8].y) * 0.5;
  const px = r.x + (1 - ax) * r.w;
  const py = r.y + ay * r.h;
  target.screenX = px;
  target.screenY = py;
  const width = glCanvas.clientWidth || 1;
  const height = glCanvas.clientHeight || 1;
  const depth = camera.position.distanceTo(controls.target);
  normToWorld(px / width, py / height, depth - CAM_DIST);
  _handAnchor.copy(_hit);
  if (worldPose?.[5]) {
    _handAnchor.z += Math.max(-3, Math.min(3, (worldPose[5].z || 0) * 6));
  }
  target.handPos.copy(_handAnchor);
  const basis = handBasis(worldPose?.[5] ? worldPose : pose);
  target.handMatrix.fromArray(handWorldMatrix(basis, [_handAnchor.x, _handAnchor.y, _handAnchor.z]));
  return true;
}

/* Left hand is the clutch when both are visible. With one hand, that hand is
   the primary manipulator and the modifier simply reports absent. */
function sampleStarkHands(now) {
  const keys = S.handKeys || [];
  starkRight.present = false;
  starkLeft.present = false;
  if (!keys.length) return;
  let rightKey = keys[0];
  let leftKey = null;
  for (let i = 0; i < keys.length; i += 1) {
    if (/right/i.test(keys[i])) { rightKey = keys[i]; break; }
  }
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    if (key === rightKey) continue;
    if (!leftKey || /left/i.test(key)) leftKey = key;
    if (/left/i.test(key)) break;
  }
  fillStarkHand(starkRight, rightKey, now);
  if (leftKey) fillStarkHand(starkLeft, leftKey, now);
}

function processStark(now, dt) {
  const manipulator = S.stark.manipulator;
  if (!manipulator) return;
  const hud = S.stark.hud;
  if (!starkActive()) {
    starkInput.right = null;
    starkInput.left = null;
    manipulator.update(starkInput, dt, now);
    S.stark.mode = "ORBIT";
    S.stark.hovered = null;
    S.stark.callout = null;
    hud.closeMenu();
    hud.setCallout(null);
    hud.setReticle(null);
    hud.setAimReticle(null);
    hud.setScrub(null);
    hud.setBeam(null);
    return;
  }

  sampleStarkHands(now);
  const shelfWidth = glCanvas.clientWidth || 1;
  if (!manipulator.grab && shelf.state.occupiedCount > 0
      && starkRight.present && starkRight.screenX > shelfWidth * 0.9) {
    shelfUi.reveal(true);
  }
  if (starkRight.present && starkRight.pinching && !manipulator.grab
      && shelfUi.revealed) {
    const bay = shelfUi.hitTest(starkRight.screenX, starkRight.screenY);
    if (bay >= 0 && shelf.state.has(bay)) retrieveFromShelf(bay);
  }
  if (S.sliceMode && starkLeft.present && starkLeft.gesture === "OPEN_PALM") {
    S.slice = clamp(starkLeft.wristX / Math.max(glCanvas.clientWidth, 1), 0, 1);
    const sliceBox = $("opt-slice");
    if (sliceBox && !sliceBox.checked) sliceBox.checked = true;
    syncSlice();
  }
  starkInput.right = starkRight.present ? starkRight : null;
  starkInput.left = starkLeft.present ? starkLeft : null;
  starkInput.explode = S.explodeTarget;
  starkInput.slice = S.slice;
  const state = manipulator.update(starkInput, dt, now);
  S.stark.mode = state.mode;
  S.stark.selected = state.selected;
  hud.setBeam(state.beam);

  if (starkRight.present) {
    const aimPart = manipulator.grab?.part
      || (manipulator.hoveredId ? findPart(S.compiled, manipulator.hoveredId) : null);
    S.stark.aim.x = starkRight.screenX;
    S.stark.aim.y = starkRight.screenY;
    S.stark.aim.state = manipulator.grab ? "lock" : aimPart ? "hover" : "idle";
    S.stark.aim.label = aimPart?.holder?.userData?.partName
      || aimPart?.holder?.userData?.name || aimPart?.id || "";
    hud.setAimReticle(S.stark.aim);
  } else {
    hud.setAimReticle(null);
  }

  const wrist = radialInput.wrist;
  if (starkLeft.present) {
    wrist.x = starkLeft.wristX;
    wrist.y = starkLeft.wristY;
  }
  radialInput.wrist = starkLeft.present ? wrist : null;
  radialInput.leftGesture = starkLeft.gesture;
  if (starkRight.present) {
    radialInput.index.x = starkRight.indexX;
    radialInput.index.y = starkRight.indexY;
  }
  radialInput.indexGesture = starkRight.pinching ? "PINCH_GRAB" : starkRight.gesture;
  radialInput.now = now;
  const action = hud.updateRadial(radialInput);
  radialInput.wrist = wrist;
  if (action) runRadialAction(action);

  if (now - S.stark.lastHudAt < 90) return;
  S.stark.lastHudAt = now;
  telemetryInput.confidence = S.trackConfidence;
  telemetryInput.mode = state.mode;
  telemetryInput.fps = S.fps;
  hud.setTelemetry(telemetryInput);
  hud.setPose(state.position, state.rotation);
  hud.setReticle(state.reticle);
  hud.setScrub(state.scrub);
  const hoverId = manipulator.hoveredId;
  const hovered = hoverId ? findPart(S.compiled, hoverId) : null;
  if (hovered) {
    const info = manipulator.info;
    S.stark.callout = {
      x: info.screenX,
      y: info.screenY,
      name: info.name,
      id: info.id,
      role: info.role,
      local: formatXyz(info.local),
      dims: formatDims(info.dims),
    };
    hud.setCallout(S.stark.callout);
  } else {
    S.stark.callout = null;
    hud.setCallout(null);
  }
}

function starkHover(info) {
  S.stark.hovered = info?.id || null;
  if (!info) {
    S.stark.callout = null;
    S.stark.hud.setCallout(null);
    return;
  }
  S.stark.synth.hover(performance.now());
  S.stark.callout = {
    x: info.screenX,
    y: info.screenY,
    name: info.name,
    id: info.id,
    role: info.role,
    local: formatXyz(info.local),
    dims: formatDims(info.dims),
  };
  S.stark.hud.setCallout(S.stark.callout);
}

function starkGrab(info) {
  S.stark.selected = info?.id || null;
  S.stark.synth.lock();
}

function starkRelease(info) {
  S.stark.synth.release();
  if (info?.id) S.stark.selected = info.id;
}

function starkReassemble(id) {
  S.stark.synth.reassemble();
  S.stark.synth.materialize();
  S.stark.synth.sweep(-1);
  S.stark.selected = null;
  S.stark.callout = null;
  S.stark.hud.setCallout(null);
  toast(id === "all" ? "Reassembled — every part home" : `Reassembled ${id}`, "", 2200);
}

function starkScrub(payload) {
  if (!payload) return;
  if (payload.mode === "explode") {
    S.explodeTarget = payload.value;
    syncExplode();
    S.stark.synth.sweep(1);
  } else {
    S.slice = payload.value;
    const box = $("opt-slice");
    if (box && !box.checked) box.checked = true;
    syncSlice();
    S.stark.synth.sweep(-1);
  }
}


/* ------------------------------------------------------ diagnostics + AR */

function setDiagnosticMode(mode, announce = true) {
  const known = Object.values(DIAGNOSTIC_MODES);
  S.diagnostic = known.includes(mode) ? mode : DIAGNOSTIC_MODES.HOLOGRAM;
  if (S.compiled) {
    const info = applyDiagnostics(S.compiled, S.diagnostic, performance.now() / 1000);
    S.integrity = info.integrity;
  }
  S.stark.hud.setDiagnostic(S.diagnostic, S.integrity);
  document.querySelectorAll("#jarvis-rail [data-diag]").forEach((btn) => {
    btn.classList.toggle("on", btn.dataset.diag === S.diagnostic);
  });
  const stress = $("opt-stress");
  if (stress) stress.checked = S.diagnostic === DIAGNOSTIC_MODES.STRESS_TEST;
  const cad = $("opt-wire-cad");
  if (cad) cad.checked = S.diagnostic === DIAGNOSTIC_MODES.WIREFRAME_CAD;
  if (S.diagnostic !== DIAGNOSTIC_MODES.WIREFRAME_CAD) S.stark.hud.setCaliper(null);
  if (announce) {
    const label = S.diagnostic === DIAGNOSTIC_MODES.STRESS_TEST
      ? "Stress-test thermal map" : S.diagnostic === DIAGNOSTIC_MODES.WIREFRAME_CAD
        ? "Wireframe CAD calibration" : "Hologram light field";
    toast(label, "", 1800);
  }
}

function setAR(on, announce = true) {
  S.ar = !!on;
  document.body.classList.toggle("ar-passthrough", S.ar);
  const box = $("opt-ar");
  if (box) box.checked = S.ar;
  $("rail-ar")?.classList.toggle("on", S.ar);
  if (announce) toast(S.ar ? "AR room passthrough" : "AR passthrough off", "", 1800);
}

function setSliceMode(on, announce = true) {
  S.sliceMode = !!on;
  $("rail-slice")?.classList.toggle("on", S.sliceMode);
  const box = $("opt-slice");
  if (box) box.checked = S.sliceMode;
  if (S.sliceMode) {
    S.slice = S.slice > 0.05 && S.slice < 0.95 ? S.slice : 0.5;
    syncSlice();
  } else {
    applySlice();
  }
  if (announce) toast(S.sliceMode ? "Laser slicer armed — left open palm scans" : "Laser slicer off", "", 2400);
}

function loadHeroBlueprint(id) {
  const blueprint = getHeroBlueprint(id);
  if (!blueprint) {
    toast("No such blueprint in the Stark library", "warn", 2600);
    return null;
  }
  S.stark.history.clear();
  const compiled = loadHologram(blueprint, S.holoVfx || DEFAULT_VFX, {
    source: "hero", announce: true, keepHistory: false,
  });
  if (compiled) {
    setDiagnosticMode(S.diagnostic, false);
    toast(`${blueprint.title} · ${compiled.parts.length} parts`, "", 2600);
  }
  return compiled;
}

/* ----------------------------------------------------------- JARVIS voice */

function setJarvisTranscript(text, listening = false) {
  S.jarvis.transcript = String(text || "JARVIS standby").slice(0, 120);
  S.jarvis.listening = !!listening;
  const live = $("jarvis-live");
  if (live) live.textContent = S.jarvis.transcript;
  S.stark.hud.setJarvis({
    transcript: S.jarvis.transcript,
    level: S.jarvis.level,
    listening: S.jarvis.listening,
  });
}

function jarvisSnapshot(label) {
  const blueprint = liveBlueprint() || S.holoBlueprint;
  if (!blueprint) return;
  S.jarvis.history.push({
    label,
    blueprint: JSON.parse(JSON.stringify(blueprint)),
    state: {
      diagnostic: S.diagnostic,
      explode: S.explodeTarget,
      slice: S.slice,
      ar: S.ar,
      sliceMode: S.sliceMode,
    },
  });
}

function jarvisUndo() {
  const entry = S.jarvis.history.undo();
  if (!entry) {
    undoPatch();
    return false;
  }
  if (entry.blueprint) {
    loadHologram(entry.blueprint, S.holoVfx, {
      source: "jarvis-undo", announce: false, fly: false, reveal: false, keepHistory: true,
    });
  }
  const state = entry.state || {};
  if (state.diagnostic) setDiagnosticMode(state.diagnostic, false);
  if (Number.isFinite(state.explode)) { S.explodeTarget = state.explode; syncExplode(); }
  if (Number.isFinite(state.slice)) { S.slice = state.slice; syncSlice(); }
  setAR(!!state.ar, false);
  setSliceMode(!!state.sliceMode, false);
  toast(entry.label ? `Undid ${entry.label}` : "JARVIS change undone", "", 2400);
  return true;
}

function jarvisPatchActions(action) {
  const partId = action.partId || patchContext();
  const patch = action.patch || {};
  const ops = [];
  if (!partId && (patch.material || patch.scale || patch.spinSpeed)) return ops;
  if (patch.material) ops.push({ op: "set_material", nodeId: partId, material: patch.material });
  if (patch.scale) ops.push({ op: "transform", nodeId: partId, scale: patch.scale });
  if (patch.spinSpeed !== undefined) {
    ops.push({
      op: "update_node", nodeId: partId,
      patch: { animation: { type: "spin", axis: "y", speed: patch.spinSpeed } },
    });
  }
  if (patch.removeParts) {
    for (const id of patch.removeParts) ops.push({ op: "remove_node", nodeId: id });
  }
  if (patch.addParts) {
    for (const part of patch.addParts) {
      ops.push({
        op: "add_node",
        node: {
          id: part.id, name: part.name,
          geometry: { type: part.type, params: {} },
          position: part.position, scale: part.scale, material: part.material,
        },
      });
    }
  }
  return ops;
}

function applyJarvisAction(action) {
  if (!action || !action.action) return;
  switch (action.action) {
    case "explode":
      S.explodeTarget = clamp(Number(action.factor) || 0, 0, 1);
      syncExplode();
      S.stark.synth.explode(S.explodeTarget);
      break;
    case "reassemble":
      S.explodeTarget = 0;
      syncExplode();
      S.stark.manipulator?.reassembleAll();
      S.stark.synth.reassemble();
      break;
    case "toggle_stress_test":
      setDiagnosticMode(action.enabled === false
        ? DIAGNOSTIC_MODES.HOLOGRAM : DIAGNOSTIC_MODES.STRESS_TEST);
      break;
    case "toggle_xray_slice":
      setSliceMode(!!action.enabled);
      break;
    case "isolate_part":
      if (!S.compiled) break;
      S.isolateRestore?.();
      S.isolateRestore = isolatePart(S.compiled, action.partId || "all");
      break;
    case "rotate_to":
      if (action.axis) {
        modelGroup.rotation[action.axis] += THREE.MathUtils.degToRad(Number(action.degrees) || 0);
        S.inertia.push(THREE.MathUtils.degToRad(Number(action.degrees) || 0) * 0.18, 1 / 60);
      }
      break;
    case "load_blueprint":
      loadHeroBlueprint(action.name);
      break;
    case "patch_part": {
      if (!S.holoBlueprint) break;
      const ops = jarvisPatchActions(action);
      const patch = action.patch || {};
      const before = liveBlueprint() || S.holoBlueprint;
      if (patch.ringCount !== undefined) {
        S.holoVfx = { ...(S.holoVfx || DEFAULT_VFX), particleRingCount: patch.ringCount };
      }
      if (patch.wireframe) setDiagnosticMode(DIAGNOSTIC_MODES.WIREFRAME_CAD, false);
      if (!ops.length) {
        if (patch.ringCount !== undefined) {
          rebuildFromPatch(before, [], { label: "JARVIS ring count" });
        }
        break;
      }
      try {
        const result = applyPatchOps(before, ops);
        rebuildFromPatch(result.blueprint, result.affected, {
          label: "JARVIS patch", ops: result.inverse,
        });
      } catch (err) {
        toast(`JARVIS patch rejected: ${err.message}`, "err", 4200);
      }
      break;
    }
    case "undo":
      jarvisUndo();
      break;
    default:
      break;
  }
}

function applyJarvisResult(result) {
  if (!result) return;
  setJarvisTranscript(result.spokenReply, false);
  if (result.actions?.length) jarvisSnapshot(result.spokenReply);
  for (const action of result.actions || []) applyJarvisAction(action);
  speakJarvis(result.spokenReply);
  toast(`JARVIS · ${result.spokenReply}`, "", 3600);
  S.stark.hud.setTelemetry({
    confidence: S.trackConfidence,
    mode: S.stark.mode,
    fps: S.fps,
  });
}

async function playJarvisAudio(blob) {
  const url = URL.createObjectURL(blob);
  const audio = new Audio(url);
  S.jarvis.audio = audio;
  S.jarvis.speaking = true;
  try {
    const Ctor = window.AudioContext || window.webkitAudioContext;
    if (Ctor) {
      if (!S.jarvis.audioCtx) S.jarvis.audioCtx = new Ctor();
      const ctx = S.jarvis.audioCtx;
      if (ctx.state === "suspended") await ctx.resume().catch(() => {});
      const source = ctx.createMediaElementSource(audio);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 64;
      source.connect(analyser);
      analyser.connect(ctx.destination);
      S.jarvis.source = source;
      S.jarvis.analyser = analyser;
    }
  } catch {
    /* analyser is optional; playback is not */
  }
  await new Promise((resolve) => {
    audio.onended = resolve;
    audio.onerror = resolve;
    audio.play().catch(resolve);
  });
  S.jarvis.speaking = false;
  S.jarvis.analyser = null;
  S.jarvis.source = null;
  URL.revokeObjectURL(url);
}

async function speakJarvis(text) {
  const line = String(text || "").trim();
  if (!line || !S.voice) {
    S.jarvis.level = 0;
    return;
  }
  S.jarvis.speaking = true;
  S.jarvis.level = 0.55;
  if (!S.key && !S.serverKeys) {
    speech.say(line);
    setTimeout(() => {
      S.jarvis.speaking = false;
      S.jarvis.level = 0;
    }, Math.min(9000, 1200 + line.length * 55));
    return;
  }
  try {
    const res = await fetch("/api/jarvis-tts", {
      method: "POST",
      signal: AbortSignal.timeout(12000),
      headers: { "Content-Type": "application/json", ...groqHeaders() },
      body: JSON.stringify({ text: line, voice: "troy" }),
    });
    if (res.ok && (res.headers.get("Content-Type") || "").startsWith("audio/")) {
      await playJarvisAudio(await res.blob());
      return;
    }
  } catch {
    /* fall through to the browser voice */
  }
  speech.say(line);
  setTimeout(() => {
    S.jarvis.speaking = false;
    S.jarvis.level = 0;
  }, Math.min(9000, 1200 + line.length * 55));
}

function updateJarvisContext() {
  const controller = S.jarvis.controller;
  if (!controller) return;
  controller.setContext({
    sceneSummary: patchSceneSummary(),
    selectedPartId: patchContext(),
    mode: S.diagnostic,
  });
}

function submitJarvis(text) {
  updateJarvisContext();
  if (!S.jarvis.controller) {
    const result = validateJarvisResult(localJarvisReply(text, {
      selectedPartId: patchContext(),
      sceneSummary: patchSceneSummary(),
    }));
    applyJarvisResult(result);
    return Promise.resolve(result);
  }
  return S.jarvis.controller.submit(text);
}


/* -------------------------------------------------------- trash particles */

function spawnShatter(position, color = "#7ffcff") {
  const count = 46;
  const positions = new Float32Array(count * 3);
  const velocities = new Float32Array(count * 3);
  for (let i = 0; i < count; i += 1) {
    const a = Math.random() * Math.PI * 2;
    const b = Math.acos(2 * Math.random() - 1);
    const speed = 0.8 + Math.random() * 2.5;
    velocities[i * 3] = Math.sin(b) * Math.cos(a) * speed;
    velocities[i * 3 + 1] = Math.cos(b) * speed + 0.6;
    velocities[i * 3 + 2] = Math.sin(b) * Math.sin(a) * speed;
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  const material = new THREE.PointsMaterial({
    color: new THREE.Color(color), size: 0.06, transparent: true, opacity: 0.95,
    blending: THREE.AdditiveBlending, depthWrite: false, sizeAttenuation: true,
  });
  const points = new THREE.Points(geometry, material);
  points.position.copy(position);
  points.frustumCulled = false;
  scene.add(points);
  S.bursts.push({ points, geometry, material, velocities, life: 0.9, age: 0 });
}

function updateBursts(dt) {
  for (let i = S.bursts.length - 1; i >= 0; i -= 1) {
    const burst = S.bursts[i];
    burst.age += dt;
    const attr = burst.geometry.getAttribute("position");
    const arr = attr.array;
    for (let p = 0; p < arr.length; p += 3) {
      burst.velocities[p + 1] -= 2.2 * dt;
      arr[p] += burst.velocities[p] * dt;
      arr[p + 1] += burst.velocities[p + 1] * dt;
      arr[p + 2] += burst.velocities[p + 2] * dt;
    }
    attr.needsUpdate = true;
    burst.material.opacity = Math.max(0, 1 - burst.age / burst.life);
    if (burst.age >= burst.life) {
      scene.remove(burst.points);
      burst.geometry.dispose();
      burst.material.dispose();
      S.bursts.splice(i, 1);
    }
  }
}

function trashPart(id, velocity = null, at = null, { effect = "trash" } = {}) {
  if (!S.compiled || !S.holoBlueprint) return false;
  const part = findPart(S.compiled, id);
  if (!part) return false;
  const before = liveBlueprint() || S.holoBlueprint;
  S.stark.history.record(before, { affected: [id], label: `trash ${id}` });
  jarvisSnapshot(`Discarded ${id}`);
  if (shelf.isParked(id)) {
    shelf.remove(id);
    shelfUi.update(shelf.state);
  }
  const position = new THREE.Vector3();
  part.holder.getWorldPosition(position);
  spawnShatter(at || position, S.holoVfx?.palette?.accent || "#7ffcff");
  const removedSprites = new Set();
  part.holder.traverse((node) => { if (node.isSprite) removedSprites.add(node); });
  const parent = part.holder.parent;
  if (parent) parent.remove(part.holder);
  disposeGroup(part.holder);
  S.compiled.parts = S.compiled.parts.filter((p) => p.id !== id);
  S.compiled.sprites = (S.compiled.sprites || []).filter((sprite) => !removedSprites.has(sprite));
  S.holoBlueprint = {
    ...S.holoBlueprint,
    parts: (S.holoBlueprint.parts || []).filter((p) => p.id !== id)
      .map((p) => (p.parentId === id ? { ...p, parentId: null } : p)),
  };
  S.stark.manipulator?.setCompiled(S.compiled);
  S.stark.hovered = null;
  S.stark.selected = null;
  S.stark.callout = null;
  S.stark.hud.setCallout(null);
  S.stark.hud.setBeam(null);
  if (effect && typeof S.stark.synth[effect] === "function") S.stark.synth[effect]();
  else S.stark.synth.trash();
  updateUndoUi();
  const speed = velocity ? ` · ${Math.round(Math.hypot(velocity.x, velocity.y) / 100) / 10} u/s` : "";
  toast(`Trashed ${id}${speed} — Z to undo`, "warn", 3200);
  speech.say("Part discarded.");
  setJarvisTranscript(`Part ${id.replace(/-/g, " ")} discarded.`, false);
  return true;
}

function updateUndoUi() {
  const button = $("rail-undo");
  if (button) button.disabled = !S.stark.history.canUndo();
}

function starkDrop(id, point, velocity) {
  if (!point) return null;
  const width = glCanvas.clientWidth || 1;
  const height = glCanvas.clientHeight || 1;
  if (holoBin.contains(point.x, point.y) || isBinToss(point, velocity, width, height)) {
    disposeToBin(id, velocity);
    return "bin";
  }
  if (shelfUi.revealed) {
    const bay = shelfUi.hitTest(point.x, point.y);
    if (bay >= 0) {
      parkOnShelf(id, bay);
      return "shelf";
    }
  }
  return null;
}

function disposeToBin(id, velocity = null) {
  if (!S.compiled) return false;
  const at = holoBin.worldPosition.clone();
  const disposed = trashPart(id, velocity, at, { effect: "vortexShatter" });
  if (disposed) {
    binState.dispose({ id, velocity: velocity ? { ...velocity } : null });
    holoBin.update({ active: true, proximity: 1 }, 1 / 60);
  }
  return disposed;
}

function parkOnShelf(partId, bay = -1) {
  const part = findPart(S.compiled, partId);
  if (!part) return false;
  const entry = shelf.park(part, bay);
  if (!entry) {
    toast("Every shelf bay is occupied", "warn", 2200);
    return false;
  }
  shelfUi.update(shelf.state);
  S.stark.synth.snap();
  S.stark.selected = null;
  toast(`Stored ${entry.name} in bay ${String(entry.bay + 1).padStart(2, "0")}`, "", 2400);
  return true;
}

function retrieveFromShelf(bay) {
  const entry = shelf.retrieve(bay);
  if (!entry) return false;
  shelfUi.update(shelf.state);
  if (!starkRight.present) {
    S.stark.synth.materialize();
    toast(`Retrieved ${entry.name}`, "", 1800);
    return true;
  }
  const grabbed = S.stark.manipulator?.beginExternalGrab(
    entry.part.id, starkRight, performance.now()
  );
  if (grabbed) {
    S.stark.selected = entry.part.id;
    S.stark.synth.lock();
    toast(`Retrieved ${entry.name}`, "", 1800);
  }
  return grabbed;
}

function toggleShelf() {
  const open = shelfUi.toggle();
  toast(open ? "Storage shelf open — pick a bay" : "Storage shelf stowed", "", 1800);
}

function onShelfBayClick(index) {
  if (shelf.state.has(index)) {
    retrieveFromShelf(index);
    return;
  }
  if (S.stark.selected) {
    parkOnShelf(S.stark.selected, index);
    return;
  }
  toast("Pinch a part or select one before storing it", "warn", 2200);
}

function starkToss(id, velocity, point = null) {
  const width = glCanvas.clientWidth || 1;
  const height = glCanvas.clientHeight || 1;
  if (isBinToss(point, velocity, width, height)) return disposeToBin(id, velocity);
  return trashPart(id, velocity);
}

function starkSnap(id) {
  S.stark.synth.socketLock();
  toast(`Socket lock · ${id}`, "", 1500);
}

function starkSocketLock() {
  S.stark.synth.socketLock();
}

function starkOrbit(delta) {
  if (!delta) return;
  modelGroup.rotation.y += delta.dx * 2.6;
  modelGroup.rotation.x = clamp(modelGroup.rotation.x + delta.dy * 1.2, -0.62, 0.62);
  S.inertia.push(delta.dx * 2.6, 1 / 30);
}

function updateShelfAndBin(now, dt) {
  const manipulator = S.stark.manipulator;
  const holding = !!manipulator?.grab;
  const right = starkRight.present ? starkRight : null;
  const width = glCanvas.clientWidth || 1;
  const height = glCanvas.clientHeight || 1;
  const nearRight = !!right && right.screenX > width * 0.76;
  const retrieveHover = !!right && !holding && right.screenX > width * 0.9
    && right.gesture === "POINT" && shelf.state.occupiedCount > 0;
  const wantShelf = shelfUi.pinned || (!!right && ((holding && nearRight) || retrieveHover));
  if (wantShelf !== shelfUi.revealed) {
    shelfUi.reveal(wantShelf);
    S.stark.synth.shelfSlide(wantShelf);
  }
  if (shelf.entries.size) {
    if (now - (S.shelf.lastCentersAt || 0) > 80) {
      S.shelf.lastCentersAt = now;
      S.shelf.centers = shelfUi.centers();
    }
    shelf.update(S.shelf.centers, dt);
  }
  let proximity = 0;
  if (right) {
    const bx = width * (BIN_ZONE.x + BIN_ZONE.radius * 0.5);
    const by = height * (BIN_ZONE.y + BIN_ZONE.radius * 0.5);
    proximity = clamp(1 - Math.hypot(right.screenX - bx, right.screenY - by) / (Math.min(width, height) * 0.34), 0, 1);
  }
  binState.setActive(holding, holding ? proximity : 0);
  holoBin.update({ active: holding, proximity: holding ? proximity : 0 }, dt);
  holoBin.group.visible = !!S.generated;
}

function starkBimanual(value) {
  if (!Number.isFinite(value) || value < 0.01) return;
  S.explodeTarget = clamp(value, 0, 1);
  syncExplode();
  const now = performance.now();
  if (!S.stark.lastBimanualAt || now - S.stark.lastBimanualAt > 180) {
    S.stark.lastBimanualAt = now;
    S.stark.synth.explode(S.explodeTarget);
  }
}

function updateStarkTelemetry() {
  const mode = S.stark.manipulator?.grab ? "6DOF"
    : shelfUi.revealed ? "SHELF"
    : S.diagnostic === DIAGNOSTIC_MODES.STRESS_TEST ? "STRESS"
    : S.diagnostic === DIAGNOSTIC_MODES.WIREFRAME_CAD ? "CAD" : "HOLO";
  const modeEl = $("stark-mode");
  if (modeEl) modeEl.textContent = mode;
  const integrityEl = $("stark-integrity");
  if (integrityEl) {
    integrityEl.textContent = `${Math.round(S.integrity)}%`;
    integrityEl.classList.toggle("warn", S.integrity < 75 && S.integrity >= 50);
    integrityEl.classList.toggle("hot", S.integrity < 50);
  }
  const fpsEl = $("stark-fps");
  if (fpsEl) fpsEl.textContent = String(Math.round(S.fps));
  const lockEl = $("stark-lock");
  if (lockEl) {
    const locked = S.handLock > 0.35;
    lockEl.textContent = S.stark.manipulator?.grab ? "RIGID" : locked ? "LOCK" : "SEEK";
    lockEl.classList.toggle("locked", locked);
  }
  S.stark.hud.setHandLock(S.handLock);
  S.stark.hud.setDiagnostic(S.diagnostic, S.integrity);
}

function updateDiagnosticHud(now) {
  if (!S.compiled) {
    S.stark.hud.setCaliper(null);
    return;
  }
  if (S.diagnostic === DIAGNOSTIC_MODES.STRESS_TEST) {
    if (now - S.lastDiagnosticAt > 90) {
      S.lastDiagnosticAt = now;
      const info = applyDiagnostics(S.compiled, S.diagnostic, now / 1000);
      S.integrity = info.integrity;
    }
    S.stark.hud.setCaliper(null);
  } else if (S.diagnostic === DIAGNOSTIC_MODES.WIREFRAME_CAD) {
    const corners = caliperPoints(S.compiled.bounds);
    if (corners) {
      const min = new THREE.Vector3(...corners.min).project(camera);
      const max = new THREE.Vector3(...corners.max).project(camera);
      const w = glCanvas.clientWidth;
      const h = glCanvas.clientHeight;
      S.stark.hud.setCaliper({
        x0: (min.x * 0.5 + 0.5) * w,
        y0: (-min.y * 0.5 + 0.5) * h,
        x1: (max.x * 0.5 + 0.5) * w,
        y1: (-max.y * 0.5 + 0.5) * h,
        label: `BBOX ${corners.size.map((v) => v.toFixed(2)).join(" × ")}`,
      });
    }
  } else {
    S.stark.hud.setCaliper(null);
  }
}

function updateJarvisLevel(now, dt) {
  const analyser = S.jarvis.analyser;
  if (analyser) {
    if (!S.jarvis.levelData || S.jarvis.levelData.length !== analyser.frequencyBinCount) {
      S.jarvis.levelData = new Uint8Array(analyser.frequencyBinCount);
    }
    const data = S.jarvis.levelData;
    analyser.getByteFrequencyData(data);
    let total = 0;
    for (let i = 0; i < data.length; i += 1) total += data[i];
    S.jarvis.level = damp(S.jarvis.level, clamp((total / data.length) / 120, 0.08, 1), 12, dt);
  } else if (S.jarvis.speaking) {
    S.jarvis.level = 0.38 + 0.28 * Math.abs(Math.sin(now / 150));
  } else if (S.jarvis.listening) {
    S.jarvis.level = 0.22 + 0.12 * Math.abs(Math.sin(now / 260));
  } else {
    S.jarvis.level = damp(S.jarvis.level, 0, 6, dt);
  }
  S.stark.hud.setJarvis({
    transcript: S.jarvis.transcript,
    level: S.jarvis.level,
    listening: S.jarvis.listening || S.jarvis.speaking,
  });
}

function wireJarvisUI() {
  S.jarvis.controller = new JarvisController({
    onResult: applyJarvisResult,
    onState: (state) => {
      S.jarvis.listening = !!state.listening;
      $("btn-jarvis")?.setAttribute("aria-pressed", String(S.jarvis.listening));
      $("btn-jarvis")?.classList.toggle("live", S.jarvis.listening);
      const wake = $("opt-wake");
      if (wake) wake.checked = !!S.jarvis.controller?.wake;
      if (state.transcript) setJarvisTranscript(state.transcript, S.jarvis.listening);
    },
    onTranscript: (text) => setJarvisTranscript(`“${text}”`, true),
  });

  document.querySelectorAll("#jarvis-rail [data-blueprint]").forEach((btn) => {
    btn.addEventListener("click", () => loadHeroBlueprint(btn.dataset.blueprint));
  });
  document.querySelectorAll("#jarvis-rail [data-diag]").forEach((btn) => {
    btn.addEventListener("click", () => setDiagnosticMode(btn.dataset.diag));
  });
  $("rail-slice")?.addEventListener("click", () => setSliceMode(!S.sliceMode));
  $("rail-ar")?.addEventListener("click", () => setAR(!S.ar));
  $("rail-reassemble")?.addEventListener("click", () => {
    S.explodeTarget = 0;
    syncExplode();
    S.stark.manipulator?.reassembleAll();
    S.stark.synth.reassemble();
    setJarvisTranscript("Magnetic reassembly complete.", false);
  });
  $("rail-shelf")?.addEventListener("click", toggleShelf);
  $("rail-undo")?.addEventListener("click", () => {
    undoPatch();
    updateUndoUi();
  });
  $("rail-record")?.addEventListener("click", () => {
    toggleRecord();
    $("rail-record")?.classList.toggle("rec", feed.recorder?.state === "recording");
  });
  $("btn-jarvis")?.addEventListener("click", () => {
    S.stark.synth.unlock();
    if (S.jarvis.controller) S.jarvis.controller.toggleListening();
  });
  $("opt-stress")?.addEventListener("change", (e) => {
    setDiagnosticMode(e.target.checked ? DIAGNOSTIC_MODES.STRESS_TEST : DIAGNOSTIC_MODES.HOLOGRAM);
  });
  $("opt-wire-cad")?.addEventListener("change", (e) => {
    setDiagnosticMode(e.target.checked ? DIAGNOSTIC_MODES.WIREFRAME_CAD : DIAGNOSTIC_MODES.HOLOGRAM);
  });
  $("opt-ar")?.addEventListener("change", (e) => setAR(e.target.checked));
  $("opt-wake")?.addEventListener("change", (e) => {
    if (!S.jarvis.controller) return;
    if (e.target.checked) S.jarvis.controller.startListening({ wake: true });
    else S.jarvis.controller.stopListening();
  });
}




function runRadialAction(action) {
  if (action === "isolate") {
    const id = S.stark.hovered || S.stark.manipulator?.activeId || S.stark.selected;
    if (!id || !S.compiled) {
      toast("Point at a part, then choose Isolate", "warn", 2600);
      return;
    }
    S.isolateRestore?.();
    S.isolateRestore = isolatePart(S.compiled, id);
    S.stark.selected = id;
    S.stark.synth.snap();
    toast(`Isolated ${id}`, "", 2000);
  } else if (action === "explode") {
    S.explodeTarget = S.explodeTarget > 0.05 ? 0 : 0.65;
    syncExplode();
    S.stark.synth.sweep(S.explodeTarget ? 1 : -1);
  } else if (action === "slice") {
    const box = $("opt-slice");
    if (box) box.checked = !box.checked;
    if (box?.checked) {
      S.slice = S.slice > 0.05 && S.slice < 0.95 ? S.slice : 0.5;
      syncSlice();
    } else {
      applySlice();
    }
    S.stark.synth.sweep(box?.checked ? 1 : -1);
    toast(`Slice ${box?.checked ? "on" : "off"}`, "", 1800);
  } else if (action === "voice") {
    captureVoiceEdit();
  }
}

/* ------------------------------------------------------------- hud canvas */

function drawHud() {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const w = hudCanvas.clientWidth;
  const h = hudCanvas.clientHeight;
  if (hudCanvas.width !== Math.round(w * dpr) || hudCanvas.height !== Math.round(h * dpr)) {
    hudCanvas.width = Math.round(w * dpr);
    hudCanvas.height = Math.round(h * dpr);
  }
  hud.setTransform(dpr, 0, 0, dpr, 0, 0);
  hud.clearRect(0, 0, w, h);

  if (S.mode === "hand" && S.showSkeleton && S.reads?.length) {
    const r = videoRect();
    const pt = (lm) => [r.x + (1 - lm.x) * r.w, r.y + lm.y * r.h];

    S.reads.forEach((read, hi) => {
      const hand = read.lm;
      const secondary = hi > 0;

      hud.lineWidth = secondary ? 1.4 : 2;
      hud.strokeStyle = secondary ? "rgba(125, 249, 255, 0.2)" : "rgba(125, 249, 255, 0.5)";
      hud.lineCap = "round";
      hud.beginPath();
      for (const [a, b] of HAND_CONNECTIONS) {
        const [x1, y1] = pt(hand[a]);
        const [x2, y2] = pt(hand[b]);
        hud.moveTo(x1, y1);
        hud.lineTo(x2, y2);
      }
      hud.stroke();

      hud.fillStyle = "rgba(233, 238, 249, 0.4)";
      for (let i = 0; i < hand.length; i++) {
        if (FINGER_TIPS.has(i)) continue;
        const [x, y] = pt(hand[i]);
        hud.beginPath();
        hud.arc(x, y, 1.9, 0, Math.PI * 2);
        hud.fill();
      }

      // one dot per fingertip: bright and ringed when the finger is extended
      FINGERS.forEach((finger, i) => {
        const [x, y] = pt(hand[finger.tip]);
        const on = read.extended[i];
        if (on) {
          hud.beginPath();
          hud.arc(x, y, 7, 0, Math.PI * 2);
          hud.strokeStyle = finger.color;
          hud.globalAlpha = 0.35;
          hud.lineWidth = 1.4;
          hud.stroke();
          hud.globalAlpha = 1;
        }
        hud.beginPath();
        hud.arc(x, y, on ? 3.8 : 2.2, 0, Math.PI * 2);
        hud.fillStyle = on ? finger.color : "rgba(233, 238, 249, 0.2)";
        hud.fill();
      });
    });

    let active = S.reads[0];
    for (let i = 0; i < S.reads.length; i += 1) {
      if (S.reads[i].lm === S.hand) { active = S.reads[i]; break; }
    }
    const [tx, ty] = pt(active.lm[8]);
    const [qx, qy] = pt(active.lm[4]);
    const pinching = active.gesture === "pinch-index";

    hud.strokeStyle = pinching ? "#a8ff8f" : "rgba(255, 78, 205, 0.55)";
    hud.lineWidth = 1.5;
    hud.beginPath();
    hud.moveTo(tx, ty);
    hud.lineTo(qx, qy);
    hud.stroke();

    const radius = 10 + clamp(active.pinch.index, 0, 2) * 14;
    hud.beginPath();
    hud.arc(tx, ty, radius, 0, Math.PI * 2);
    hud.strokeStyle = pinching ? "rgba(168, 255, 143, 0.95)" : "rgba(255, 255, 255, 0.3)";
    hud.lineWidth = 1.5;
    hud.stroke();

    const glow = hud.createRadialGradient(tx, ty, 0, tx, ty, 26);
    glow.addColorStop(0, pinching ? "rgba(168, 255, 143, 0.5)" : "rgba(125, 249, 255, 0.3)");
    glow.addColorStop(1, "rgba(125, 249, 255, 0)");
    hud.fillStyle = glow;
    hud.beginPath();
    hud.arc(tx, ty, 26, 0, Math.PI * 2);
    hud.fill();

    hud.fillStyle = pinching ? "#a8ff8f" : "#e9eef9";
    hud.beginPath();
    hud.arc(tx, ty, 3.6, 0, Math.PI * 2);
    hud.fill();

    if (S.holdKind) {
      const progress = holdProgress();
      hud.beginPath();
      hud.arc(tx, ty, 30, -Math.PI / 2, -Math.PI / 2 + progress * Math.PI * 2);
      hud.strokeStyle = "rgba(168, 255, 143, 0.95)";
      hud.lineWidth = 3;
      hud.lineCap = "round";
      hud.stroke();
      hud.fillStyle = "rgba(168, 255, 143, 0.95)";
      hud.font = "600 10px 'JetBrains Mono', monospace";
      hud.textAlign = "center";
      hud.fillText(S.holdKind.toUpperCase(), tx, ty - 42);
    }

    const tool = TOOLS.find((t) => t.id === S.tool);
    hud.font = "600 10px 'JetBrains Mono', monospace";
    hud.textAlign = "center";
    hud.fillStyle = "rgba(233, 238, 249, 0.45)";
    hud.fillText(`${(tool?.label || "Free").toUpperCase()}${S.snap ? " · SNAP" : ""}`, w / 2, 64);
  }

  if (S.mode === "hand" && !S.hand && !S.generated) {
    const pulse = 0.55 + 0.35 * Math.sin(performance.now() / 480);
    hud.fillStyle = `rgba(139, 152, 174, ${pulse})`;
    hud.font = "11px 'JetBrains Mono', monospace";
    hud.textAlign = "center";
    hud.fillText("raise a hand — pinch draws · peace orbits · point at a side button to undo", w / 2, h - 150);
  }

  if (S.mode === "hand" && S.reads?.length && S.generated) {
    const r = videoRect();
    const tips = [];
    for (let i = 0; i < S.reads.length; i += 1) {
      const lm = S.reads[i].lm;
      if (!lm) continue;
      const project = (index, label, color) => {
        const px = r.x + (1 - lm[index].x) * r.w;
        const py = r.y + lm[index].y * r.h;
        tips.push({ x: px, y: py, label, color });
      };
      project(4, "THUMB", "rgba(255, 230, 109, 0.9)");
      project(8, "INDEX", "rgba(125, 249, 255, 0.9)");
    }
    S.stark.hud.setFingertips(tips);
  } else {
    S.stark.hud.setFingertips([]);
  }

  if (S.stark.on && S.holo && S.generated) {
    telemetryInput.confidence = S.trackConfidence;
    telemetryInput.mode = S.stark.mode;
    telemetryInput.fps = S.fps;
    S.stark.hud.setTelemetry(telemetryInput);
    S.stark.hud.setDiagnostic(S.diagnostic, S.integrity);
    S.stark.hud.draw(hud, w, h, performance.now());
  }
}

/* -------------------------------------------------------------- pointer */

let pointerDown = false;

stage.addEventListener("pointerdown", (ev) => {
  if (S.generated || S.mode !== "pointer") return;
  if (ev.target.closest("footer, aside, section, header, #status, #gate")) return;
  pointerDown = true;
  try {
    stage.setPointerCapture?.(ev.pointerId);
  } catch {
    /* synthetic or already-released pointer */
  }
  const p = pointerToWorld(ev);
  startStroke(p);
  addStrokePoint(p);
});

stage.addEventListener("pointermove", (ev) => {
  if (!pointerDown || !S.drawing) return;
  addStrokePoint(pointerToWorld(ev));
});

const releasePointer = () => {
  if (!pointerDown) return;
  pointerDown = false;
  endStroke();
};
stage.addEventListener("pointerup", releasePointer);
stage.addEventListener("pointercancel", releasePointer);
window.addEventListener("blur", releasePointer);

let selectPress = { x: 0, y: 0 };
glCanvas.addEventListener("pointerdown", (ev) => {
  selectPress = { x: ev.clientX, y: ev.clientY };
});
glCanvas.addEventListener("click", (ev) => {
  if (!S.compiled || Math.hypot(ev.clientX - selectPress.x, ev.clientY - selectPress.y) > 6) return;
  const rect = glCanvas.getBoundingClientRect();
  _ndc.set(
    ((ev.clientX - rect.left) / Math.max(1, rect.width)) * 2 - 1,
    -((ev.clientY - rect.top) / Math.max(1, rect.height)) * 2 + 1
  );
  _ray.setFromCamera(_ndc, camera);
  const meshes = S.compiled.parts.map((part) => part.mesh);
  const hit = _ray.intersectObjects(meshes, false)[0];
  if (!hit) {
    S.stark.selected = null;
    return;
  }
  const part = S.compiled.parts.find((candidate) => candidate.mesh === hit.object);
  if (!part || part.holder.userData.shelfParked) return;
  S.stark.selected = part.id;
  S.stark.synth.select?.();
  toast(`Selected ${part.name || part.id} — tap a shelf bay to store it`, "", 2400);
});

function pointerToWorld(ev) {
  const nx = ev.clientX / Math.max(glCanvas.clientWidth, 1);
  const ny = ev.clientY / Math.max(glCanvas.clientHeight, 1);
  return normToWorld(nx, ny, S.depth * 2.4);
}

/* --------------------------------------------------------------- model */

const SHAPES = {
  box: () => new THREE.BoxGeometry(1, 1, 1),
  sphere: () => new THREE.SphereGeometry(0.5, 40, 28),
  cylinder: () => new THREE.CylinderGeometry(0.5, 0.5, 1, 40),
  cone: () => new THREE.ConeGeometry(0.5, 1, 40),
  torus: () => new THREE.TorusGeometry(0.5, 0.16, 24, 64),
  capsule: () => new THREE.CapsuleGeometry(0.32, 0.6, 12, 28),
  icosahedron: () => new THREE.IcosahedronGeometry(0.6, 0),
  dodecahedron: () => new THREE.DodecahedronGeometry(0.6, 0),
  octahedron: () => new THREE.OctahedronGeometry(0.6, 0),
  tetrahedron: () => new THREE.TetrahedronGeometry(0.7, 0),
  ring: () => new THREE.RingGeometry(0.44, 0.5, 64),
};

const MATERIAL_PRESETS = {
  metal: { metalness: 0.95, roughness: 0.24, envMapIntensity: 1.1 },
  chrome: { metalness: 1, roughness: 0.05, envMapIntensity: 1.5 },
  // transmission costs an extra scene pass per frame, so glass fakes it with
  // opacity + a bright environment instead
  glass: {
    metalness: 0, roughness: 0.07, opacity: 0.4, transparent: true,
    clearcoat: 1, clearcoatRoughness: 0.05, envMapIntensity: 1.9,
  },
  ceramic: {
    metalness: 0.04, roughness: 0.3, clearcoat: 1,
    clearcoatRoughness: 0.1, envMapIntensity: 0.9,
  },
  plastic: { metalness: 0, roughness: 0.42, clearcoat: 0.6, clearcoatRoughness: 0.25 },
  matte: { metalness: 0, roughness: 0.95, envMapIntensity: 0.5 },
  stone: { metalness: 0, roughness: 0.85, flatShading: true, envMapIntensity: 0.6 },
  hologram: {
    metalness: 0.35, roughness: 0.1, iridescence: 1, iridescenceIOR: 1.6,
    transparent: true, opacity: 0.72, envMapIntensity: 1.6,
  },
  velvet: { metalness: 0, roughness: 0.9, sheen: 1, sheenRoughness: 0.35, sheenColor: 0xffffff },
  neon: {},
};

const PHYSICAL_KEYS = [
  "transmission", "ior", "thickness", "clearcoat", "clearcoatRoughness",
  "iridescence", "iridescenceIOR", "sheen", "sheenRoughness", "sheenColor", "flatShading",
];

function makeModelMaterial(obj) {
  if (S.holo) {
    const stroke = obj.shape === "stroke";
    return createHologramMaterial({
      preset: S.holoTint,
      tint: obj.color,
      opacity: stroke ? 1 : 0.92,
      scan: stroke ? 34 : 26,
    });
  }
  const presetName =
    obj.shape === "stroke" ? "neon" : S.finish !== "auto" ? S.finish : obj.material;
  const preset = MATERIAL_PRESETS[presetName] || {};

  const params = {
    color: new THREE.Color(obj.color),
    metalness: preset.metalness ?? obj.metalness,
    roughness: preset.roughness ?? obj.roughness,
    emissive: new THREE.Color(obj.emissive),
    emissiveIntensity: obj.emissiveIntensity,
    transparent: preset.transparent ?? obj.opacity < 1,
    opacity: preset.opacity ?? obj.opacity,
    envMapIntensity: preset.envMapIntensity ?? 0.9,
    side: THREE.DoubleSide,
    wireframe: S.wireframe,
  };
  for (const key of PHYSICAL_KEYS) {
    if (preset[key] !== undefined) params[key] = preset[key];
  }

  const material = new THREE.MeshPhysicalMaterial(params);

  if (presetName === "neon") {
    const glow = new THREE.Color(obj.emissive).getHex() ? obj.emissive : obj.color;
    material.color.multiplyScalar(0.3);
    material.emissive = new THREE.Color(glow);
    material.emissiveIntensity = clamp(obj.emissiveIntensity || 0.75, 0.5, 1.2);
    material.toneMapped = false;
  }
  return material;
}

function applyFinish() {
  if (!S.generated) return;
  for (const mesh of modelGroup.children) {
    if (!mesh.userData.obj) continue;
    mesh.material.dispose();
    mesh.material = makeModelMaterial(mesh.userData.obj);
  }
}

// Toggling the look rebuilds stroke meshes from their points: cheaper and less
// error-prone than swapping materials on a core + two halos + caps.
function restyleSketch() {
  for (const child of [...sketchGroup.children]) {
    if (child === S.liveMesh) continue;
    disposeGroup(child);
    sketchGroup.remove(child);
  }
  S.strokes.forEach((points, index) => sketchGroup.add(buildStrokeMesh(points, index)));
}

function restyleScene() {
  restyleSketch();
  applyFinish();
}

function setHolo(on) {
  const want = !!on;
  S.holo = want;
  const box = $("opt-holo");
  if (box) box.checked = want;

  if (want) {
    if (S.holoBlueprint) {
      const prev = S.spec || {};
      loadHologram(S.holoBlueprint, S.holoVfx, {
        source: prev.__source || "local",
        model: prev.__model || null,
        ms: prev.__ms || 0,
        announce: false,
      });
    } else {
      restyleScene();
    }
  } else {
    S.isolateRestore?.();
    S.isolateRestore = null;
    clearHandPoints();
    setSlice(false);
    setReveal(1);
    if (S.compiled) {
      S.stark.manipulator?.reattachAll();
      disposeGroup(modelGroup);
      S.compiled = null;
      S.stark.manipulator?.clear();
      S.stark.history.clear();
      if (S.legacySpec) buildModel(S.legacySpec, { fly: false });
      else clearModelView();
    } else {
      restyleScene();
    }
  }

  if (S.holo && S.quality.bloom) {
    ensureComposer().then((ok) => {
      if (!ok) {
        S.quality = { ...S.quality, bloom: false };
        if ($("opt-bloom")) $("opt-bloom").checked = false;
      }
      updatePerfNote();
    });
  }
  if (!S.holo && S.quality.scale < 1) {
    S.quality = { ...S.quality, scale: 1 };
    applyQuality();
  }
  updatePerfNote();
  toast(want ? `Hologram · ${S.holoTint === "auto" ? "auto palette" : S.holoTint}` : "Standard materials", "", 2000);
  speech.say(want ? "hologram mode" : "standard materials");
}

function buildModel(spec, { fly = true } = {}) {
  S.spec = spec;
  S.legacySpec = spec;
  S.compiled = null;
  S.pops = [];
  S.stark.manipulator?.reattachAll();
  disposeGroup(modelGroup);
  modelGroup.position.set(0, 0, 0);
  modelGroup.rotation.set(0, 0, 0);
  modelGroup.scale.setScalar(1);

  const objects = spec.objects || [];
  const now = performance.now();

  objects.forEach((obj, index) => {
    let geometry;
    if (obj.shape === "stroke" && obj.points?.length > 1) {
      const pts = obj.points.map((p) => new THREE.Vector3(p[0], p[1], p[2]));
      geometry = tubeFromPoints(pts, obj.radius ?? 0.05, 8);
    } else if (obj.shape === "lathe" && obj.profile?.length > 1) {
      const profile = obj.profile.map(([r, y]) => new THREE.Vector2(Math.max(0, r), y));
      geometry = new THREE.LatheGeometry(profile, 72);
    } else if (obj.shape === "extrude" && obj.profile?.length > 2) {
      const outline = obj.profile.map(([x, y]) => new THREE.Vector2(x, y));
      geometry = new THREE.ExtrudeGeometry(new THREE.Shape(outline), {
        depth: obj.depth ?? 0.35,
        bevelEnabled: true,
        bevelSize: 0.012,
        bevelThickness: 0.012,
        bevelSegments: 2,
        curveSegments: 20,
      });
      geometry.center();
    } else {
      geometry = (SHAPES[obj.shape] || SHAPES.box)();
    }

    const material = makeModelMaterial(obj);
    const mesh = new THREE.Mesh(geometry, material);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.userData.obj = obj;
    mesh.position.fromArray(obj.pos);
    mesh.rotation.fromArray(obj.rot);
    const target = new THREE.Vector3().fromArray(obj.scale);
    if (obj.shape === "stroke") target.set(1, 1, 1);
    mesh.userData.targetScale = target.clone();
    mesh.userData.baseY = mesh.position.y;
    mesh.userData.baseRotY = mesh.rotation.y;

    modelGroup.add(mesh);
    S.pops.push({ mesh, at: now + index * 26 });
  });

  if (!objects.length) {
    toast("The model came back empty — try drawing more", "warn");
    return;
  }

  if (fly) {
    const frame = frameModel(modelGroup);
    flyCamera(frame.pos, frame.center, 950);
  }
  const bounds = new THREE.Box3().setFromObject(modelGroup);
  grid.position.y = bounds.min.y - 0.03;
  shadowCatcher.position.set(bounds.getCenter(new THREE.Vector3()).x, bounds.min.y - 0.01, bounds.getCenter(new THREE.Vector3()).z);
  shadowCatcher.visible = true;
  for (const pop of S.pops) pop.mesh.scale.setScalar(0.001);
  grid.visible = true;
  grid.material.opacity = 0;
  controls.enabled = true;
  S.generated = true;
  document.body.classList.add("generated");
  glCanvas.style.pointerEvents = "auto";
  glCanvas.style.cursor = "grab";
  sketchGroup.visible = false;
  refreshQuickbar();

  paintResult(spec);
}

function paintResult(spec) {
  if (spec.__hologram) {
    $("result-source").textContent =
      `hologram · ${spec.__source || "local"} · ${spec.__ms || 0} ms`;
  } else {
    $("result-source").textContent =
      spec.__source === "groq"
        ? `groq · ${spec.__model || "auto"} · ${spec.__ms || 0} ms`
        : `local revolve · ${spec.__ms || 0} ms`;
  }
  $("result-title").textContent = spec.title || "Untitled form";
  $("result-desc").textContent = spec.description || "";

  const palette = $("result-palette");
  palette.replaceChildren(...(spec.palette || []).map((color) => {
    const dot = document.createElement("i");
    dot.style.background = color;
    return dot;
  }));
  const anim = spec.animation || {};
  const parts = spec.__parts ?? (spec.objects || []).length;
  $("result-anim").textContent = `${anim.type || "spin"} · ${parts} part${parts === 1 ? "" : "s"}`;
  resultCard.hidden = false;
}

/* ------------------------------------------------------ hologram compile */

const HOLO_PALETTES = {
  cyan: { primary: "#00f0ff", secondary: "#0a3d4d", accent: "#7ffcff" },
  amber: { primary: "#ffb347", secondary: "#3a2408", accent: "#ffd9a0" },
  emerald: { primary: "#39ff9e", secondary: "#082f20", accent: "#b6ffd9" },
};

function paletteFor(name) {
  if (name === "auto") return S.holoVfx?.palette || DEFAULT_VFX.palette;
  return HOLO_PALETTES[name] || HOLO_PALETTES.cyan;
}

function enableHolo() {
  S.holo = true;
  const box = $("opt-holo");
  if (box) box.checked = true;
}

function syncExplode() {
  const input = $("explode-input");
  if (input) input.value = String(Math.round(S.explodeTarget * 100));
  if ($("explode-val")) $("explode-val").textContent = `${Math.round(S.explodeTarget * 100)}%`;
}

function applySlice() {
  const on = !!$("opt-slice")?.checked;
  if (!on || !S.compiled) {
    setSlice(false);
    return;
  }
  const box = new THREE.Box3().setFromObject(modelGroup);
  const y = box.max.y - (box.max.y - box.min.y) * S.slice;
  setSlice(true, y);
}

function syncSlice() {
  const input = $("slice-input");
  if (input) input.value = String(Math.round(S.slice * 100));
  if ($("slice-val")) $("slice-val").textContent = `${Math.round(S.slice * 100)}%`;
  applySlice();
}

function clearModelView() {
  shelf.clear();
  shelfUi.pinned = false;
  shelfUi.reveal(false);
  shelfUi.update(shelf.state);
  binState.clear();
  S.stark.manipulator?.reattachAll();
  disposeGroup(modelGroup);
  S.compiled = null;
  S.generated = false;
  document.body.classList.remove("generated");
  resultCard.hidden = true;
  grid.visible = false;
  shadowCatcher.visible = false;
  controls.enabled = false;
  glCanvas.style.pointerEvents = "none";
  glCanvas.style.cursor = "default";
  sketchGroup.visible = true;
  refreshQuickbar();
}

/* Compile a validated blueprint into the scene. All interaction afterwards is
   local: no network call happens on explode, slice, palette or telemetry. */
function loadHologram(blueprint, vfx, {
  source = "local", model = null, ms = 0, announce = true,
  fly = true, reveal = true, keepHistory = false,
} = {}) {
  let compiled;
  try {
    compiled = compileBlueprint(blueprint, {
      vfx: vfx || S.holoVfx || DEFAULT_VFX,
      preset: S.holoTint === "auto" ? null : S.holoTint,
      telemetry: S.telemetry,
    });
  } catch (err) {
    toast(`Hologram rejected: ${err.message}`, "err", 5200);
    return null;
  }

  shelf.clear();
  shelfUi.update(shelf.state);
  shelfUi.reveal(false);
  binState.clear();
  enableHolo();
  S.isolateRestore?.();
  S.isolateRestore = null;
  S.stark.manipulator?.reattachAll();
  disposeGroup(modelGroup);
  S.pops = [];
  S.explode = S.explodeTarget;
  S.compiled = compiled;
  S.holoBlueprint = compiled.blueprint;
  S.holoVfx = compiled.vfx;

  modelGroup.add(compiled.group);
  modelGroup.rotation.set(0, 0, 0);
  modelGroup.scale.setScalar(1);

  setRevealRange(compiled.bounds.min.y, compiled.bounds.max.y);
  if (reveal) {
    setReveal(0);
    S.revealing = true;
    S.revealStart = performance.now();
  } else {
    setReveal(1);
    S.revealing = false;
  }
  setExplode(compiled.parts, S.explode);
  setTelemetryVisible(compiled, S.telemetry);
  if (S.holoTint !== "auto") setPalette(compiled, paletteFor(S.holoTint));

  if (fly) {
    const frame = frameModel(modelGroup);
    flyCamera(frame.pos, frame.center, 950);
  }
  const bounds = new THREE.Box3().setFromObject(modelGroup);
  grid.position.y = bounds.min.y - 0.03;
  shadowCatcher.position.set(
    bounds.getCenter(new THREE.Vector3()).x, bounds.min.y - 0.01, bounds.getCenter(new THREE.Vector3()).z
  );
  shadowCatcher.visible = true;
  grid.visible = true;
  grid.material.opacity = 0;
  controls.enabled = true;
  S.generated = true;
  document.body.classList.add("generated");
  glCanvas.style.pointerEvents = "auto";
  glCanvas.style.cursor = "grab";
  sketchGroup.visible = false;
  refreshQuickbar();
  applySlice();

  S.spec = {
    title: compiled.blueprint.title,
    description: compiled.blueprint.summary,
    palette: [
      compiled.vfx.palette.primary, compiled.vfx.palette.secondary, compiled.vfx.palette.accent,
    ],
    animation: { type: "spin", speed: 1 },
    objects: [],
    __parts: compiled.parts.length,
    __hologram: true,
    __source: source,
    __model: model,
    __ms: ms,
  };
  paintResult(S.spec);

  if (!keepHistory) S.stark.history.clear();
  updateUndoUi();
  S.stark.manipulator?.setCompiled(compiled);
  S.inertia.reset();
  setDiagnosticMode(S.diagnostic, false);
  S.stark.hovered = null;
  S.stark.selected = null;
  S.stark.callout = null;
  S.stark.hud.setCallout(null);
  S.stark.hud.setReticle(null);
  S.stark.hud.setScrub(null);
  S.stark.hud.setBeam(null);

  if (announce) {
    speech.say(compiled.blueprint.voiceLine || `${compiled.blueprint.title} online.`);
    toast(`Hologram · ${compiled.parts.length} parts · ${source}`, "", 3000);
  }
  return compiled;
}

function sketchDataUrl() {
  if (!S.strokes.length) return undefined;
  const width = 640;
  const height = 480;
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#04070c";
  ctx.fillRect(0, 0, width, height);
  ctx.strokeStyle = "#e8feff";
  ctx.lineWidth = 3;
  ctx.lineCap = "round";
  const point = new THREE.Vector3();
  for (const stroke of S.strokes) {
    ctx.beginPath();
    stroke.forEach((p, index) => {
      point.copy(p).project(camera);
      const x = (point.x * 0.5 + 0.5) * width;
      const y = (-point.y * 0.5 + 0.5) * height;
      if (index === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.stroke();
  }
  const url = canvas.toDataURL("image/png");
  return url.length <= 2_000_000 ? url : undefined;
}

function groqHeaders() {
  const key = normalizeApiKey(S.key);
  return key ? { "X-Groq-Key": key } : {};
}

function requestFailure(err) {
  if (err instanceof TypeError) {
    return new Error(
      "The saved Groq key contains characters a browser cannot send. Open Controls, paste the key again, and save."
    );
  }
  return err;
}

async function requestHologram(payload, attempt = 1) {
  let res;
  try {
    res = await fetch("/api/hologram", {
      method: "POST",
      signal: AbortSignal.timeout(60000),
      headers: {
        "Content-Type": "application/json",
        ...groqHeaders(),
      },
      body: JSON.stringify(payload),
    });
  } catch (err) {
    if (err instanceof TypeError) throw requestFailure(err);
    if (attempt < 2 && err.name !== "TimeoutError") {
      await new Promise((resolve) => setTimeout(resolve, 700));
      return requestHologram(payload, attempt + 1);
    }
    throw err;
  }
  const data = await res.json().catch(() => ({}));
  if (res.ok) return data;
  if (res.status === 404) throw new Error("the hologram API is not deployed (404)");
  if (res.status === 429) {
    throw new Error(`too many requests — try again in ${res.headers.get("Retry-After") || 60}s`);
  }
  if (res.status >= 500 && attempt < 2) {
    await new Promise((resolve) => setTimeout(resolve, 700));
    return requestHologram(payload, attempt + 1);
  }
  throw new Error(data.error || `server ${res.status}`);
}

function loadDemoHologram() {
  S.explode = 0;
  S.explodeTarget = 0;
  S.slice = 0.5;
  syncExplode();
  syncSlice();
  const compiled = loadHologram(DEMO_BLUEPRINT, DEFAULT_VFX, { source: "demo" });
  if (compiled) toast("Arc Core loaded — drag to orbit, explode or slice it", "", 4200);
}

function resetHologram() {
  S.explode = 0;
  S.explodeTarget = 0;
  S.slice = 0.5;
  S.isolateRestore?.();
  S.isolateRestore = null;
  S.holoTint = "auto";
  const tint = $("opt-holo-tint");
  if (tint) tint.value = "auto";
  const slice = $("opt-slice");
  if (slice) slice.checked = false;
  modelGroup.rotation.set(0, 0, 0);
  modelGroup.scale.setScalar(1);
  if (S.compiled) {
    setExplode(S.compiled.parts, 0);
    setPalette(S.compiled, paletteFor("auto"));
  }
  syncExplode();
  syncSlice();
  setSlice(false);
}

function applyAction(action) {
  if (!action || !action.action) return;
  switch (action.action) {
    case "explode":
      S.explodeTarget = clamp(Number(action.value) || 0, 0, 1);
      syncExplode();
      break;
    case "slice": {
      S.slice = clamp(Number(action.value) || 0, 0, 1);
      const box = $("opt-slice");
      if (box) box.checked = true;
      syncSlice();
      break;
    }
    case "isolate":
      S.isolateRestore?.();
      S.isolateRestore = S.compiled ? isolatePart(S.compiled, action.targetPartId) : null;
      break;
    case "palette": {
      const name = action.value;
      if (name) {
        S.holoTint = name;
        const select = $("opt-holo-tint");
        if (select && [...select.options].some((o) => o.value === name)) select.value = name;
        if (S.compiled) setPalette(S.compiled, paletteFor(name));
      }
      break;
    }
    case "rotate":
      if (action.value?.axis) {
        modelGroup.rotation[action.value.axis] += THREE.MathUtils.degToRad(action.value.degrees || 0);
      }
      break;
    case "scale":
      modelGroup.scale.setScalar(clamp(Number(action.value) || 1, 0.2, 4));
      break;
    case "telemetry":
      S.telemetry = !!action.value;
      if ($("opt-telemetry")) $("opt-telemetry").checked = S.telemetry;
      setTelemetryVisible(S.compiled, S.telemetry);
      break;
    case "bloom":
      setBloom(!!action.value);
      break;
    case "demo":
      loadDemoHologram();
      return;
    case "reset":
      resetHologram();
      break;
    default:
      break;
  }
  if (action.voiceLine) speech.say(action.voiceLine);
}

async function sendCommand(raw) {
  const command = String(raw ?? $("cmd-input")?.value ?? "").trim();
  if (!command) return;
  if (!S.holo || !S.compiled) {
    toast("Load a hologram first — Generate 3D or the Arc Core demo", "warn", 3600);
    return;
  }
  try {
    const res = await fetch("/api/command", {
      method: "POST",
      signal: AbortSignal.timeout(20000),
      headers: {
        "Content-Type": "application/json",
        ...groqHeaders(),
      },
      body: JSON.stringify({ command, partIds: partIds(S.holoBlueprint) }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `server ${res.status}`);
    applyAction(data);
    if ($("cmd-input")) $("cmd-input").value = "";
    toast(`${data.action}${data.value !== null && data.value !== undefined ? ` · ${JSON.stringify(data.value)}` : ""}`, "", 2000);
  } catch (err) {
    toast(`Command failed: ${requestFailure(err).message}`, "err", 4200);
  }
}



/* ------------------------------------------------- point + speak patches */

/* Extracted parts live in the Three.js holders, not in the blueprint. Fold
   their current transforms back in before describing or patching the scene. */
function liveBlueprint() {
  if (!S.holoBlueprint) return null;
  const base = JSON.parse(JSON.stringify(S.holoBlueprint));
  for (const part of base.parts || []) {
    const live = findPart(S.compiled, part.id);
    if (!live || !live.holder.userData.manipulated) continue;
    part.position = [live.holder.position.x, live.holder.position.y, live.holder.position.z];
    part.rotation = [live.holder.rotation.x, live.holder.rotation.y, live.holder.rotation.z];
    part.scale = [live.holder.scale.x, live.holder.scale.y, live.holder.scale.z];
  }
  return base;
}

function patchSceneSummary() {
  const blueprint = liveBlueprint();
  if (!blueprint) return { title: "", parts: [] };
  return {
    title: blueprint.title,
    parts: (blueprint.parts || []).slice(0, 48).map((part) => ({
      id: part.id,
      name: part.name,
      role: part.role,
      geometry: { type: part.geometry?.type },
      position: [...part.position],
      rotation: [...part.rotation],
      scale: [...part.scale],
      material: part.material || null,
    })),
  };
}

function patchContext() {
  return S.stark.hovered
    || S.stark.manipulator?.activeId
    || S.stark.selected
    || (S.compiled?.parts?.length ? S.compiled.parts[0].id : null);
}

function rebuildFromPatch(blueprint, affected, { label = "", ops = [] } = {}) {
  const before = S.holoBlueprint;
  if (!before) return null;
  S.stark.history.record(before, { affected, label, ops });
  const compiled = loadHologram(blueprint, S.holoVfx, {
    source: "patch",
    ms: 0,
    announce: false,
    fly: false,
    reveal: false,
    keepHistory: true,
  });
  if (!compiled) return null;
  materializeParts(compiled, affected, performance.now());
  S.stark.synth.materialize();
  if (affected.length) S.stark.selected = affected[0];
  return compiled;
}

async function requestPatch(instruction) {
  const text = String(instruction || "").trim().slice(0, 280);
  if (!text) return;
  if (!S.holo || !S.compiled || !S.holoBlueprint) {
    toast("Load a hologram first — then point and speak", "warn", 3600);
    return;
  }
  if (S.stark.busy) return;
  S.stark.busy = true;
  const started = performance.now();
  try {
    const res = await fetch("/api/patch-hologram", {
      method: "POST",
      signal: AbortSignal.timeout(20000),
      headers: {
        "Content-Type": "application/json",
        ...groqHeaders(),
      },
      body: JSON.stringify({
        instruction: text,
        selectedPartId: patchContext(),
        sceneSummary: patchSceneSummary(),
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `server ${res.status}`);
    let patch;
    try {
      patch = applyPatchOps(liveBlueprint() || S.holoBlueprint, data.ops);
    } catch (err) {
      if (err instanceof PatchError) throw new Error(`the patch was rejected: ${err.message}`);
      throw err;
    }
    const compiled = rebuildFromPatch(patch.blueprint, patch.affected, {
      label: text, ops: patch.inverse,
    });
    if (!compiled) throw new Error("the patched model could not be compiled");
    const line = data.voiceLine || "Patch applied.";
    toast(`“${text}” · ${line}`, "", 3200);
    speech.say(line);
    S.stark.hud.setTelemetry({ confidence: S.trackConfidence, mode: "ISOLATE", fps: S.fps });
  } catch (err) {
    toast(`Patch failed: ${requestFailure(err).message}`, "err", 5200);
  } finally {
    S.stark.busy = false;
    void started;
  }
}

function undoPatch() {
  const entry = S.stark.history.undo();
  updateUndoUi();
  if (!entry) {
    toast("No patch to undo", "warn", 2200);
    return;
  }
  const compiled = loadHologram(entry.blueprint, S.holoVfx, {
    source: "patch",
    announce: false,
    fly: false,
    reveal: false,
    keepHistory: true,
  });
  if (!compiled) return;
  materializeParts(compiled, entry.affected, performance.now());
  S.stark.synth.materialize();
  toast(entry.label ? `Undid “${entry.label}”` : "Patch undone", "", 2600);
  speech.say("Undone.");
}

function captureVoiceEdit() {
  if (!S.holo || !S.compiled) {
    toast("Load a hologram first — then point and speak", "warn", 3200);
    return;
  }
  if (S.stark.voiceEdit) return;
  const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!Recognition) {
    toast("Voice edit needs Chrome or Edge", "warn", 3200);
    return;
  }
  const wasListening = S.listening;
  if (wasListening) stopListening();
  S.stark.voiceEdit = true;
  $("btn-mic")?.classList.add("live");
  S.stark.synth.unlock();
  const rec = new Recognition();
  rec.lang = "en-US";
  rec.continuous = false;
  rec.interimResults = false;
  rec.maxAlternatives = 1;
  rec.onresult = (event) => {
    const transcript = event.results?.[0]?.[0]?.transcript;
    if (transcript) requestPatch(transcript);
  };
  rec.onerror = (event) => {
    if (event.error === "aborted" || event.error === "no-speech") return;
    toast(`Voice edit off (${event.error})`, "warn", 3200);
  };
  rec.onend = () => {
    S.stark.voiceEdit = false;
    $("btn-mic")?.classList.remove("live");
    if (wasListening && !S.listening) startListening();
  };
  try {
    rec.start();
    const part = patchContext();
    toast(part ? `Listening — edit “${part}”` : "Listening — speak an edit", "", 3400);
  } catch {
    S.stark.voiceEdit = false;
    $("btn-mic")?.classList.remove("live");
    toast("The microphone is already in use", "warn", 3200);
  }
}

function frameModel(object) {
  // Frame solid parts only: telemetry sprites and particle rings sit outside
  // the silhouette and would otherwise push the camera far back.
  const meshes = [];
  object.traverse((node) => {
    if (node.isMesh) meshes.push(node);
  });
  const parts = meshes
    .map((mesh) => new THREE.Box3().setFromObject(mesh).getBoundingSphere(new THREE.Sphere()))
    .filter((sphere) => Number.isFinite(sphere.radius));

  const center = new THREE.Vector3();
  let radius = 3;

  if (parts.length) {
    const weight = parts.reduce((sum, s) => sum + s.radius * s.radius, 0) || 1;
    parts.forEach((s) => center.addScaledVector(s.center, (s.radius * s.radius) / weight));
    const spans = parts
      .map((s) => s.center.distanceTo(center) + s.radius)
      .sort((a, b) => a - b);
    const median = spans[Math.floor(spans.length / 2)];
    const kept = spans.filter((v) => v <= median * 2.2 + 0.5);
    radius = Math.max(kept[kept.length - 1] || 1, 1);
  }

  const dist = (radius / Math.sin(THREE.MathUtils.degToRad(FOV / 2))) * 1.28;
  return {
    center,
    pos: new THREE.Vector3(center.x + dist * 0.3, center.y + dist * 0.18, center.z + dist * 0.94),
  };
}

function flyCamera(pos, target, ms = 900) {
  S.camTween = {
    fromPos: camera.position.clone(),
    toPos: pos.clone(),
    fromTarget: controls.target.clone(),
    toTarget: target.clone(),
    start: performance.now(),
    ms,
  };
}

function backToDrawing() {
  if (S.generated) speech.say("Back to drawing");
  S.generated = false;
  S.handModel = false;
  S.zoomTarget = null;
  S.graceUntil = performance.now() + 1200;
  modelGroup.rotation.set(0, 0, 0);
  modelGroup.scale.setScalar(1);
  document.body.classList.remove("generated");
  S.isolateRestore?.();
  S.isolateRestore = null;
  clearHandPoints();
  setSlice(false);
  setReveal(1);
  S.revealing = false;
  S.compiled = null;
  S.holoBlueprint = null;
  S.holoVfx = null;
  S.legacySpec = null;
  S.stark.manipulator?.clear();
  S.stark.history.clear();
  shelf.clear();
  shelfUi.update(shelf.state);
  shelfUi.reveal(false);
  binState.clear();
  updateUndoUi();
  S.stark.hovered = null;
  S.stark.selected = null;
  S.stark.callout = null;
  S.stark.hud.setCallout(null);
  S.stark.hud.setReticle(null);
  S.stark.hud.setBeam(null);
  S.stark.manipulator?.reattachAll();
  disposeGroup(modelGroup);
  S.pops = [];
  S.spec = null;
  resultCard.hidden = true;
  grid.visible = false;
  grid.position.y = -3.9;
  shadowCatcher.visible = false;
  controls.enabled = false;
  glCanvas.style.pointerEvents = "none";
  glCanvas.style.cursor = "default";
  sketchGroup.visible = true;
  flyCamera(new THREE.Vector3(0, 0.4, CAM_DIST), new THREE.Vector3(0, 0.2, 0), 800);
  refreshQuickbar();
}

/* ------------------------------------------------------------ generation */

const LOADER_LINES = [
  "reading your strokes…",
  "finding the form…",
  "growing geometry…",
  "polishing materials…",
  "placing lights…",
];

let loaderTimer = null;
function showLoader(on) {
  loader.hidden = !on;
  clearInterval(loaderTimer);
  if (!on) return;
  let i = 0;
  loaderText.textContent = LOADER_LINES[0];
  loaderTimer = setInterval(() => {
    i = (i + 1) % LOADER_LINES.length;
    loaderText.textContent = LOADER_LINES[i];
  }, 1400);
}

async function requestSpec(payload, attempt = 1) {
  let res;
  try {
    res = await fetch("/api/generate", {
      method: "POST",
      signal: AbortSignal.timeout(60000),
      headers: {
        "Content-Type": "application/json",
        ...groqHeaders(),
      },
      body: JSON.stringify(payload),
    });
  } catch (err) {
    if (err instanceof TypeError) throw requestFailure(err);
    if (attempt < 2 && err.name !== "TimeoutError") {
      await new Promise((resolve) => setTimeout(resolve, 700));
      return requestSpec(payload, attempt + 1);
    }
    throw err;
  }
  const data = await res.json().catch(() => ({}));
  if (res.ok) return data;
  if (res.status === 404) throw new Error("the generation API is not deployed (404)");
  if (res.status === 429) {
    throw new Error(`too many requests — try again in ${res.headers.get("Retry-After") || 60}s`);
  }
  if (res.status >= 500 && attempt < 2) {
    await new Promise((resolve) => setTimeout(resolve, 700));
    return requestSpec(payload, attempt + 1);
  }
  throw new Error(data.error || `server ${res.status}`);
}

async function generate() {
  if (S.busy) return;
  if (S.drawing) endStroke();
  const prompt = promptInput.value.trim();
  if (!S.strokes.length && !prompt) {
    toast("Draw something in the air first, or type a hint", "warn");
    return;
  }

  S.busy = true;
  $("btn-generate").disabled = true;
  showLoader(true);
  const started = performance.now();

  const strokes = S.strokes.map(
    (stroke) => stroke.map((p) => [+p.x.toFixed(3), +p.y.toFixed(3), +p.z.toFixed(3)])
  );
  const aspect = +(glCanvas.clientWidth / Math.max(glCanvas.clientHeight, 1)).toFixed(3);

  try {
    if (S.holo) {
      const data = await requestHologram({
        prompt,
        depth: S.depth,
        currentMode: S.mode,
        aspect,
        strokes: strokes.slice(0, 16).map((stroke) => stroke.slice(0, 400)),
        sketchDataUrl: sketchDataUrl(),
      });
      if (!data.blueprint) throw new Error(data.error || "no hologram in the response");
      const compiled = loadHologram(data.blueprint, data.vfx, {
        source: data.source,
        model: data.model,
        ms: data.meta?.latencyMs ?? Math.round(performance.now() - started),
        announce: false,
      });
      if (!compiled) throw new Error("the hologram could not be compiled");
      speech.say(data.blueprint.voiceLine
        || `${data.blueprint.title}. ${data.blueprint.summary}`);
      if (data.meta?.degraded) {
        const why = (data.meta.notes || []).join(" · ") || "local blueprint";
        toast(`Degraded hologram: ${why}`, "warn", 5200);
      } else {
        const slots = (data.meta?.keySlotsUsed || []).join(" + ") || "keys";
        toast(`Hologram · ${slots} · ${data.meta?.latencyMs || 0} ms`, "", 3600);
      }
    } else {
      const data = await requestSpec({ strokes, prompt, aspect });
      if (!data.spec) throw new Error(data.error || "no scene in the response");

      const spec = data.spec;
      spec.__source = data.source;
      spec.__model = data.model;
      spec.__ms = data.ms ?? Math.round(performance.now() - started);
      buildModel(spec);
      speech.say(`${spec.title || "Model ready"}. ${spec.description || ""}`);

      if (data.error) toast(data.error, "warn", 5200);
      else if (data.source === "local" && !S.key && !S.serverKey) {
        toast("Local mode — add a Groq key in settings for AI interpretation", "", 4200);
      }
    }
  } catch (err) {
    const msg = err.name === "TimeoutError" ? "the server did not answer in 60s" : err.message;
    toast(`Generation failed: ${msg}`, "err", 5200);
    speech.say("Generation failed.");
  } finally {
    S.busy = false;
    $("btn-generate").disabled = false;
    showLoader(false);
  }
}

function exportGlb() {
  if (!modelGroup.children.length) return;
  const exporter = new GLTFExporter();
  exporter.parse(
    modelGroup,
    (result) => {
      const blob = new Blob([result], { type: "model/gltf-binary" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `${(S.spec?.title || "air3d-model").replace(/[^a-z0-9]+/gi, "-").toLowerCase()}.glb`;
      a.click();
      URL.revokeObjectURL(url);
      toast("Exported .glb");
    },
    (err) => toast(`Export failed: ${err.message}`, "err"),
    { binary: true }
  );
}

/* --------------------------------------------------------------- animate */

let lastFrame = performance.now();
let fpsFrames = 0;
let fpsAt = performance.now();

function animate(now) {
  requestAnimationFrame(animate);
  const dt = Math.min((now - lastFrame) / 1000, 0.05);
  lastFrame = now;

  trackHands();
  if (S.mode === "hand") processHand();
  processStark(now, dt);
  updateShelfAndBin(now, dt);
  if (S.holo && S.generated && S.hands.length) {
    const handDepth = camera.position.distanceTo(controls.target);
    let count = 0;
    for (const hand of S.hands) {
      for (const index of [4, 8, 12, 16, 20]) {
        if (count >= 4) break;
        if (hand[index]) {
          landmarkToWorld(hand[index], handDepth, _tipPool[count]);
          _tips[count] = _tipPool[count];
          count += 1;
        }
      }
      if (count >= 4) break;
    }
    for (let i = count; i < 4; i += 1) _tips[i] = null;
    setHandPoints(_tips);
  } else if (S.holo) {
    clearHandPoints();
  }

  fpsFrames++;
  if (now - fpsAt > 500) {
    S.fps = Math.round((fpsFrames * 1000) / (now - fpsAt));
    fpsFrames = 0;
    fpsAt = now;
    $("chip-fps").innerHTML = `<b>${S.fps}</b> fps`;
    $("chip-hand").classList.toggle("on", !!S.hand);
    $("chip-hand").classList.toggle("live", !!S.hand);
    S.handLock = S.hand ? clamp(0.45 + S.trackConfidence * 0.55, 0, 1) : 0;
    qualityTick += 1;
    if (S.holo && qualityTick % 4 === 0) adaptQuality();
    if (feed.recorder?.state === "recording") {
      $("btn-record").textContent = `● ${formatDuration(performance.now() - feed.startedAt)}`;
    }
  }

  if (S.generated && S.spec) {
    const anim = S.spec.animation || { type: "spin", speed: 1 };
    const handDriving = S.mode === "hand" && S.handModel && !!S.hand && !starkActive();
    if (handDriving) {
      modelGroup.rotation.y = damp(modelGroup.rotation.y, S.modelYawBase + S.modelYaw, 9, dt);
      modelGroup.rotation.x = damp(modelGroup.rotation.x, S.modelPitch, 9, dt);
    }
    if (!handDriving && S.inertia.active) {
      modelGroup.rotation.y += S.inertia.step(dt);
    }
    if (!handDriving && S.autoRotate && anim.type !== "none") {
      const speed = anim.speed ?? 1;
      if (anim.type === "spin") {
        modelGroup.rotation.y += dt * 0.45 * speed;
        modelGroup.rotation.x = damp(modelGroup.rotation.x, Math.sin(now / 3600) * 0.035, 3, dt);
        modelGroup.position.y = Math.sin(now / 2400) * 0.035;
      }
      if (anim.type === "bob") modelGroup.position.y = Math.sin(now / 900) * 0.18 * speed;
      if (anim.type === "pulse") modelGroup.scale.setScalar(1 + Math.sin(now / 520) * 0.045 * speed);
      if (anim.type === "float") {
        modelGroup.children.forEach((mesh) => {
          const base = mesh.userData.baseY ?? 0;
          mesh.position.y = base + Math.sin(now / 800 + mesh.id) * 0.12 * speed;
        });
      }
    }
    if (S.compiled) {
      if (Math.abs(S.explode - S.explodeTarget) > 0.001) {
        S.explode = damp(S.explode, S.explodeTarget, 9, dt);
        setExplode(S.compiled.parts, S.explode);
      } else if (S.explode !== S.explodeTarget) {
        S.explode = S.explodeTarget;
        setExplode(S.compiled.parts, S.explode);
      }
      animateParts(S.compiled.parts, dt, now / 1000);
      animateRings(S.compiled, dt);
      animateMaterialize(S.compiled, now);
      if (S.revealing) {
        const t = clamp((now - S.revealStart) / 1200, 0, 1);
        setReveal(easeInOutCubic(t));
        if (t >= 1) S.revealing = false;
      }
    }
  }

  updateBursts(dt);
  updateDiagnosticHud(now);
  updateJarvisLevel(now, dt);
  if (now - S.lastTelemetryAt > 150) {
    S.lastTelemetryAt = now;
    updateStarkTelemetry();
  }

  if (S.dust) {
    S.dust.rotation.y += dt * 0.012;
    S.dust.position.y = Math.sin(now / 11000) * 0.4;
    const want = S.generated ? 0.5 : 0.2;
    S.dust.material.opacity = damp(S.dust.material.opacity, want, 2, dt);
  }
  if (grid.visible) grid.material.opacity = damp(grid.material.opacity, 0.55, 4, dt);

  for (let i = S.pops.length - 1; i >= 0; i--) {
    const pop = S.pops[i];
    const t = clamp((now - pop.at) / 620, 0, 1);
    if (t <= 0) continue;
    const target = pop.mesh.userData.targetScale;
    const s = easeOutBack(t);
    pop.mesh.scale.set(target.x * s, target.y * s, target.z * s);
    const settle = 1 - easeInOutCubic(t);
    pop.mesh.position.y = pop.mesh.userData.baseY - settle * 0.4;
    pop.mesh.rotation.y = pop.mesh.userData.baseRotY - settle * 0.5;
    if (t >= 1) {
      pop.mesh.position.y = pop.mesh.userData.baseY;
      pop.mesh.rotation.y = pop.mesh.userData.baseRotY;
      S.pops.splice(i, 1);
    }
  }

  if (S.camTween) {
    const t = clamp((now - S.camTween.start) / S.camTween.ms, 0, 1);
    const e = easeInOutCubic(t);
    camera.position.lerpVectors(S.camTween.fromPos, S.camTween.toPos, e);
    controls.target.lerpVectors(S.camTween.fromTarget, S.camTween.toTarget, e);
    if (t >= 1) S.camTween = null;
  }
  if (S.zoomTarget != null) {
    _offset.copy(camera.position).sub(controls.target);
    const current = _offset.length() || 1;
    const next = damp(current, S.zoomTarget, 9, dt);
    camera.position.copy(controls.target).add(_offset.multiplyScalar(next / current));
    if (Math.abs(next - S.zoomTarget) < 0.01) S.zoomTarget = null;
  }

  controls.update();
  drawHud();
  if (S.holo) updateHologram(now / 1000);
  renderScene();
  if (feed.active && now - feed.lastDraw >= 1000 / feedFps() - 1) {
    feed.lastDraw = now;
    feed.compositor.draw({ mirror: true, showVideo: S.showVideo });
  }
}

function renderScene() {
  if (S.holo && S.quality.bloom && bloom.ready) bloom.composer.render();
  else renderer.render(scene, camera);
}

/* --------------------------------------------------------------- resize */

function resize() {
  const w = window.innerWidth;
  const h = window.innerHeight;
  renderer.setSize(w, h, false);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
  if (bloom.composer) {
    bloom.composer.setPixelRatio(renderer.getPixelRatio());
    bloom.composer.setSize(w, h);
  }
  if (feed.active) resizeFeed();
}

window.addEventListener("resize", resize);

/* --------------------------------------------------------------- bloom */

const bloom = { composer: null, pass: null, ready: false, failed: false };

async function ensureComposer() {
  if (bloom.ready || bloom.failed) return bloom.ready;
  try {
    const [composerMod, renderMod, bloomMod, outputMod] = await Promise.all([
      import("three/addons/postprocessing/EffectComposer.js"),
      import("three/addons/postprocessing/RenderPass.js"),
      import("three/addons/postprocessing/UnrealBloomPass.js"),
      import("three/addons/postprocessing/OutputPass.js"),
    ]);
    const size = new THREE.Vector2(window.innerWidth, window.innerHeight);
    bloom.composer = new composerMod.EffectComposer(renderer);
    bloom.composer.addPass(new renderMod.RenderPass(scene, camera));
    bloom.pass = new bloomMod.UnrealBloomPass(size, 0.6, 0.7, 0.82);
    bloom.composer.addPass(bloom.pass);
    bloom.composer.addPass(new outputMod.OutputPass());
    bloom.composer.setPixelRatio(renderer.getPixelRatio());
    bloom.composer.setSize(window.innerWidth, window.innerHeight);
    bloom.ready = true;
  } catch (err) {
    bloom.failed = true;
    console.warn("bloom unavailable", err);
    toast("Bloom is not available in this browser", "warn", 3600);
  }
  if (bloom.ready) applyQuality();
  updatePerfNote();
  return bloom.ready;
}

function setBloom(on, { announce = false } = {}) {
  const want = !!on;
  S.quality = { ...S.quality, bloom: want };
  const box = $("opt-bloom");
  if (box) box.checked = want;
  if (want) {
    ensureComposer().then((ok) => {
      if (!ok) {
        S.quality = { ...S.quality, bloom: false };
        if (box) box.checked = false;
        updatePerfNote();
      }
    });
  } else {
    updatePerfNote();
  }
  if (announce) toast(want ? "Bloom on" : "Bloom off — direct render", "", 1800);
}

function applyQuality() {
  // bloom adds a full-screen pass per frame, so cap DPR lower while it is on
  const cap = S.quality.bloom ? 1.5 : 1.75;
  const base = Math.min(window.devicePixelRatio || 1, cap);
  renderer.setPixelRatio(base * S.quality.scale);
  resize();
}

function updatePerfNote() {
  const note = $("perf-note");
  if (!note) return;
  const parts = [S.holo ? "hologram" : "standard"];
  parts.push(S.holo && S.quality.bloom && bloom.ready ? "bloom" : "direct");
  if (S.quality.scale < 1) parts.push(`${Math.round(S.quality.scale * 100)}% res`);
  note.textContent = `Render: ${parts.join(" · ")}`;
}

let qualityTick = 0;
function adaptQuality() {
  const next = nextQuality(S.quality, S.fps);
  if (next.bloom === S.quality.bloom && next.scale === S.quality.scale) return;
  const lostBloom = S.quality.bloom && !next.bloom;
  S.quality = next;
  const box = $("opt-bloom");
  if (box) box.checked = next.bloom;
  applyQuality();
  updatePerfNote();
  if (lostBloom) toast("Bloom off — holding the frame rate", "warn", 2600);
  else toast(`Render scale ${Math.round(next.scale * 100)}%`, "", 1800);
}

/* -------------------------------------------------------- virtual feed */

const feed = {
  compositor: null,
  stream: null,
  recorder: null,
  chunks: [],
  startedAt: 0,
  lastDraw: 0,
  active: false,
};

function feedHeight() {
  return Number($("opt-feed-size")?.value) || 720;
}

function feedFps() {
  return Number($("opt-feed-fps")?.value) || 30;
}

function resizeFeed() {
  if (!feed.compositor) return;
  if (feed.recorder?.state === "recording") return; // resizing a live track can end it
  const width = video.videoWidth || window.innerWidth;
  const height = video.videoHeight || window.innerHeight;
  const size = fitToHeight(width, height, feedHeight());
  feed.compositor.resize(size.width, size.height);
}

function startFeed() {
  if (feed.active) return true;
  if (!feed.compositor) feed.compositor = createCompositor({ video, glCanvas, hudCanvas });
  resizeFeed();
  feed.compositor.draw({ mirror: true, showVideo: S.showVideo });
  const stream = feed.compositor.capture(feedFps());
  if (!stream) {
    toast("This browser cannot capture the canvas", "warn", 4000);
    return false;
  }
  feed.stream = stream;
  const preview = $("feed-preview");
  preview.hidden = false;
  preview.srcObject = stream;
  preview.play().catch(() => {});
  feed.active = true;
  feed.lastDraw = 0;
  $("btn-feed").textContent = "Close feed";
  const size = feed.compositor.size();
  toast(`Virtual feed on · ${size.width}×${size.height}`, "", 3000);
  return true;
}

function stopFeed() {
  if (feed.recorder && feed.recorder.state !== "inactive") {
    feed.recorder.onstop = null;
    feed.recorder.stop();
  }
  feed.recorder = null;
  setRecordUi(false);
  feed.stream?.getTracks().forEach((track) => track.stop());
  feed.stream = null;
  const preview = $("feed-preview");
  if (preview) {
    preview.pause();
    preview.srcObject = null;
    preview.hidden = true;
  }
  feed.active = false;
  if ($("btn-feed")) $("btn-feed").textContent = "Open feed";
}

async function openFeed() {
  if (feed.active) {
    stopFeed();
    toast("Virtual feed off", "", 1800);
    return;
  }
  if (!startFeed()) return;
  const preview = $("feed-preview");
  try {
    if (!document.pictureInPictureEnabled || !preview.requestPictureInPicture) {
      throw new Error("picture-in-picture unavailable");
    }
    if (document.pictureInPictureElement) await document.exitPictureInPicture();
    await preview.requestPictureInPicture();
    toast("Popped out — capture that window in OBS", "", 4200);
  } catch {
    toast("No picture-in-picture here — the preview stays in this panel", "warn", 4200);
  }
}

function setRecordUi(on) {
  const button = $("btn-record");
  if (!button) return;
  button.classList.toggle("rec", on);
  button.textContent = on ? "● 0:00" : "Record";
}

function toggleRecord() {
  if (feed.recorder?.state === "recording") {
    feed.recorder.stop();
    return;
  }
  if (!startFeed()) return;
  const mime = pickRecorderMime((candidate) => window.MediaRecorder?.isTypeSupported?.(candidate) ?? false);
  if (!window.MediaRecorder || !mime) {
    toast("This browser cannot record WebM", "warn", 4000);
    return;
  }
  feed.chunks = [];
  const recorder = new MediaRecorder(feed.stream, { mimeType: mime, videoBitsPerSecond: 6000000 });
  recorder.ondataavailable = (event) => {
    if (event.data && event.data.size) feed.chunks.push(event.data);
  };
  recorder.onstop = () => {
    const blob = new Blob(feed.chunks, { type: "video/webm" });
    feed.chunks = [];
    feed.recorder = null;
    setRecordUi(false);
    if (!blob.size) return;
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = fileNameFor(new Date());
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 8000);
    toast(`Saved ${link.download}`, "", 4600);
  };
  recorder.start(1000);
  feed.recorder = recorder;
  feed.startedAt = performance.now();
  setRecordUi(true);
  toast(`Recording ${mime.replace("video/", "")}`, "", 2600);
}

window.addEventListener("pagehide", stopFeed);

/* ------------------------------------------------------------------ ui */

function applyKeyState() {
  const has = !!S.key || S.serverKey;
  const model = S.serverModel ? ` · ${S.serverModel.split("/").pop()}` : "";
  const pool = S.serverKeys > 1 ? `pool ×${S.serverKeys}` : "server key";
  $("engine-note").textContent = has
    ? `Engine: Groq · ${S.serverKey && !S.key ? pool : "your key"}${model}`
    : "Engine: local (no Groq key)";
  $("key-input").value = S.key ? "•".repeat(Math.min(S.key.length, 28)) : "";
  $("key-note").textContent = S.serverKey && !S.key
    ? "A server-side key is configured — nothing to do."
    : "Stored in this browser only. Leave blank to use local mode.";
}

$("btn-settings").addEventListener("click", () => {
  const panel = $("panel");
  panel.hidden = !panel.hidden;
  document.body.classList.toggle("panel-open", !panel.hidden);
});

$("btn-close-panel").addEventListener("click", () => {
  $("panel").hidden = true;
  document.body.classList.remove("panel-open");
});

$("key-input").addEventListener("focus", (e) => {
  if (e.target.value.startsWith("•")) e.target.value = "";
});

$("btn-save-key").addEventListener("click", () => {
  const typed = $("key-input").value.trim();
  const value = normalizeApiKey(typed);
  if (!value || value.startsWith("•")) {
    toast("Paste a Groq key first (starts with gsk_)", "warn");
    return;
  }
  if (value.length < 20) {
    toast("That key looks too short", "warn");
    return;
  }
  if (value !== typed) {
    toast("Removed spaces or non-ASCII characters from the key", "warn", 5200);
  }
  S.key = value;
  localStorage.setItem("air3d.key", value);
  applyKeyState();
  toast("Groq key saved");
});

$("btn-forget-key").addEventListener("click", () => {
  S.key = "";
  localStorage.removeItem("air3d.key");
  applyKeyState();
  toast("Key removed — local mode");
});

$("opt-video").addEventListener("change", (e) => {
  S.showVideo = e.target.checked;
  document.body.classList.toggle("hide-video", !S.showVideo);
});

$("opt-skeleton").addEventListener("change", (e) => (S.showSkeleton = e.target.checked));
$("opt-rotate").addEventListener("change", (e) => setAutoRotate(e.target.checked));

function setAutoRotate(on) {
  S.autoRotate = on;
  $("opt-rotate").checked = on;
  if (on) S.handModel = false;
}

function setVoice(on) {
  S.voice = on;
  $("opt-voice").checked = on;
  if (on) speech.say("Voice on");
  else window.speechSynthesis?.cancel();
}

$("opt-voice").addEventListener("change", (e) => setVoice(e.target.checked));

$("opt-listen").addEventListener("change", (e) => {
  if (e.target.checked) startListening();
  else stopListening();
});

$("opt-finish").addEventListener("change", (e) => {
  S.finish = e.target.value;
  applyFinish();
  if (S.generated) {
    toast(`Finish: ${e.target.selectedOptions[0].textContent}`, "", 1800);
    speech.say(`${e.target.selectedOptions[0].textContent} finish`);
  }
});

$("opt-holo").addEventListener("change", (e) => {
  setHolo(e.target.checked);
});

function setStarkAudio(on) {
  S.stark.synth.setEnabled(on);
  const box = $("opt-audio");
  if (box) box.checked = on;
  const button = $("btn-audio");
  if (button) button.setAttribute("aria-pressed", String(on));
  if (on) {
    S.stark.synth.unlock();
    S.stark.synth.hover(0);
  }
}

$("opt-stark")?.addEventListener("change", (e) => {
  S.stark.on = e.target.checked;
  if (!S.stark.on) {
    S.stark.hud.closeMenu();
    S.stark.hud.setCallout(null);
    S.stark.hud.setReticle(null);
    S.stark.hud.setScrub(null);
    S.stark.callout = null;
    S.stark.manipulator?.clear();
  }
  toast(`Stark hand CAD ${S.stark.on ? "on" : "off"}`, "", 1800);
});

$("opt-audio")?.addEventListener("change", (e) => setStarkAudio(e.target.checked));
$("opt-hand-hz")?.addEventListener("change", (e) => {
  S.handHz = clamp(Number(e.target.value) || 30, 12, 30);
  toast(`Hand inference ${S.handHz} Hz`, "", 1600);
});
$("btn-audio")?.addEventListener("click", () => setStarkAudio(!S.stark.synth.enabled));
$("btn-mic")?.addEventListener("click", captureVoiceEdit);
$("btn-voice-patch")?.addEventListener("click", captureVoiceEdit);
$("btn-undo-patch")?.addEventListener("click", undoPatch);

const unlockStarkAudio = () => S.stark.synth.unlock();
window.addEventListener("pointerdown", unlockStarkAudio, { once: true });
window.addEventListener("keydown", unlockStarkAudio, { once: true });

$("opt-holo-tint").addEventListener("change", (e) => {
  S.holoTint = e.target.value;
  if (S.compiled) setPalette(S.compiled, paletteFor(S.holoTint));
  else if (S.holo) restyleScene();
  updatePerfNote();
  toast(`Palette: ${e.target.selectedOptions[0].textContent}`, "", 1800);
  speech.say(`${e.target.selectedOptions[0].textContent} palette`);
});

$("explode-input")?.addEventListener("input", (e) => {
  S.explodeTarget = clamp(Number(e.target.value) / 100, 0, 1);
  syncExplode();
});

$("opt-slice")?.addEventListener("change", applySlice);

$("slice-input")?.addEventListener("input", (e) => {
  S.slice = clamp(Number(e.target.value) / 100, 0, 1);
  syncSlice();
});

$("opt-telemetry")?.addEventListener("change", (e) => {
  S.telemetry = e.target.checked;
  setTelemetryVisible(S.compiled, S.telemetry);
});

$("btn-holo-demo")?.addEventListener("click", loadDemoHologram);
$("btn-command")?.addEventListener("click", () => sendCommand());
$("cmd-input")?.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    sendCommand();
  }
});

$("opt-bloom").addEventListener("change", (e) => setBloom(e.target.checked, { announce: true }));

$("opt-feed-size").addEventListener("change", () => {
  if (!feed.active) return;
  resizeFeed();
  const size = feed.compositor.size();
  toast(`Feed ${size.width}×${size.height}`, "", 2000);
});

$("opt-feed-fps").addEventListener("change", () => {
  if (!feed.active) return;
  stopFeed(); // a stream's frame rate is fixed when it is captured
  startFeed();
});

$("btn-feed").addEventListener("click", openFeed);
$("btn-record").addEventListener("click", toggleRecord);

$("opt-wire").addEventListener("change", (e) => {
  S.wireframe = e.target.checked;
  modelGroup.traverse((obj) => {
    if (obj.isMesh && obj.material && "wireframe" in obj.material && !isHologramMaterial(obj.material)) {
      obj.material.wireframe = S.wireframe;
    }
  });
});

$("depth-input").addEventListener("input", (e) => {
  S.depth = parseFloat(e.target.value);
  $("depth-val").textContent = S.depth.toFixed(1);
});

$("btn-generate").addEventListener("click", generate);
$("btn-undo").addEventListener("click", undo);
$("btn-redo").addEventListener("click", redoStroke);
$("btn-shot").addEventListener("click", snapshot);

for (const btn of document.querySelectorAll("#toolset [data-tool]")) {
  btn.addEventListener("click", () => setTool(btn.dataset.tool));
}

$("opt-snap").addEventListener("change", (e) => {
  S.snap = e.target.checked;
  toast(`Smart shapes ${S.snap ? "on" : "off"}`, "", 1600);
});

function snapshot() {
  renderer.render(scene, camera);
  glCanvas.toBlob((blob) => {
    if (!blob) {
      toast("Snapshot failed", "warn");
      return;
    }
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${(S.spec?.title || "air3d").replace(/[^a-z0-9]+/gi, "-").toLowerCase() || "air3d"}.png`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    toast("Snapshot saved");
    speech.say("Snapshot saved");
  }, "image/png");
}
$("btn-clear").addEventListener("click", () => clearStrokes());

for (const btn of quickButtons()) {
  btn.addEventListener("click", () => QUICK_ACTIONS[btn.dataset.action]?.());
}

$("btn-export").addEventListener("click", exportGlb);
$("btn-back").addEventListener("click", backToDrawing);
$("btn-close-result").addEventListener("click", () => (resultCard.hidden = true));
$("btn-regenerate").addEventListener("click", generate);

$("btn-demo").addEventListener("click", () => {
  if (S.generated) backToDrawing();
  clearStrokes(false);
  const helix = [];
  for (let i = 0; i < 190; i++) {
    const t = i / 190;
    const a = t * Math.PI * 5.2;
    const r = 0.55 + t * 2.1;
    helix.push(new THREE.Vector3(Math.cos(a) * r * 0.78, -2.4 + t * 4.6, Math.sin(a) * r * 0.5));
  }
  const ring = [];
  for (let i = 0; i <= 90; i++) {
    const a = (i / 90) * Math.PI * 2;
    ring.push(new THREE.Vector3(Math.cos(a) * 1.9, Math.sin(a) * 1.1 + 0.1, -0.9));
  }
  const swoosh = [];
  for (let i = 0; i <= 60; i++) {
    const t = i / 60;
    swoosh.push(new THREE.Vector3(-3 + t * 6, 2.1 + Math.sin(t * Math.PI * 2) * 0.55, 0.8 - t * 1.4));
  }
  for (const pts of [helix, ring, swoosh]) {
    S.strokes.push(pts);
    sketchGroup.add(buildStrokeMesh(pts, S.strokes.length - 1));
  }
  updateCount();
  toast("Demo sketch loaded — hit Generate 3D", "", 2600);
});

document.addEventListener("keydown", (e) => {
  if (e.target instanceof Element && e.target.matches("input, textarea, select")) return;
  const k = String(e.key || "").toLowerCase();
  if (k === " " || k === "spacebar") {
    if (S.generated && S.holo) {
      e.preventDefault();
      S.stark.synth.unlock();
      S.jarvis.controller?.toggleListening();
    }
    return;
  }
  const toolIndex = "12345678".indexOf(k);
  if (toolIndex >= 0) setTool(TOOLS[toolIndex].id, false);
  else if (k === "c") clearStrokes();
  else if (k === "z") {
    if (!e.shiftKey && S.generated && S.holo && S.stark.history.canUndo()) undoPatch();
    else if (e.shiftKey) redoStroke();
    else undo();
  }
  else if (k === "y") redoStroke();
  else if (k === "g") generate();
  else if (k === "m") setVoice(!S.voice);
  else if (k === "p") snapshot();
  else if (k === "t") cycleTool(1);
  else if (k === "v") {
    if (S.generated && S.holo) captureVoiceEdit();
  }
  else if (k === "r") {
    if (S.generated && S.holo) {
      const count = S.stark.manipulator?.reassembleAll() || 0;
      if (count) {
        S.stark.synth.reassemble();
        starkReassemble("all");
      } else toast("Nothing is extracted", "", 1600);
    }
  }
  else if (k === "h") toggleShelf();
  else if (k === "escape") {
    $("panel").hidden = true;
    document.body.classList.remove("panel-open");
    resultCard.hidden = true;
    S.stark.hud.closeMenu();
  }
});

/* --------------------------------------------------------------- start */

async function start(mode) {
  gate.classList.add("hidden");
  S.mode = mode;
  document.body.classList.toggle("mouse-mode", mode === "pointer");
  refreshQuickbar();
  $("chip-cam").classList.toggle("on", mode === "hand");
  updateCount();

  if (mode === "pointer") {
    S.camReady = false;
    toast("Mouse mode — drag to draw, use the depth slider for 3D", "", 4200);
    return;
  }

  S.cancelled = false;
  S.camReady = false;
  showLoader(true);
  clearInterval(loaderTimer); // the start flow writes its own progress text
  loaderCancel.hidden = false;

  // Every stage says what it is doing, for how long, and what to do about it.
  // A camera prompt left unanswered used to look like a frozen page.
  const began = performance.now();
  let stage = "camera";
  let detail = "";
  const paint = () => {
    const s = Math.round((performance.now() - began) / 1000);
    let hint = "";
    if (stage === "camera" && s >= 18) hint = " · allow it, or use the mouse";
    else if (stage === "camera" && s >= 8) hint = " · waiting for the camera prompt";
    else if (stage === "hand model" && s >= 25) hint = " · slow network, the mouse works too";
    loaderText.textContent = `${stage}${detail ? " · " + detail : ""} · ${s}s${hint}`;
  };
  const enter = (next, info = "") => {
    stage = next;
    detail = info;
    paint();
  };
  paint();
  const ticker = setInterval(paint, 500);

  try {
    await withTimeout(initCamera(), 25000, "camera");
    if (S.cancelled) return;
    if (S.camRes) $("chip-cam").lastChild.textContent = S.camRes.replace("x", "×");

    enter("hand model", "0%");
    try {
      await withTimeout(
        initHands((got, total) => {
          detail = `${Math.round((got / total) * 100)}%`;
        }),
        75000,
        "hand model"
      );
    } catch (err) {
      console.warn("hand model", err);
      if (S.cancelled) return;
      // The camera is working; only the tracker failed. Keep the preview and
      // let pointer drawing take over instead of tearing the stream down.
      S.mode = "pointer";
      S.handModel = false;
      document.body.classList.remove("mouse-mode");
      $("chip-cam").classList.remove("on");
      refreshQuickbar();
      toast("Camera on — hand tracking could not load. Drag with the mouse; the camera preview stays on.", "warn", 8000);
      return;
    }
    if (S.cancelled) return;

    enter("tracker");
    showLoader(false);
    toast("Hand tracking ready — pinch to draw, point at the side buttons to undo or clear", "", 4200);
    speech.say("Hand tracking ready. Pinch to draw. Point at the side buttons to undo or clear.");
  } catch (err) {
    console.warn(err);
    if (S.cancelled) return;
    camStream?.getTracks().forEach((t) => t.stop());
    S.camReady = false;
    S.mode = "pointer";
    document.body.classList.add("mouse-mode");
    $("chip-cam").classList.remove("on");
    refreshQuickbar();
    const reason = navigator.mediaDevices ? cameraReason(err) : "no camera";
    toast(`Camera off — ${reason}. Drawing with the mouse.`, "warn", 7000);
  } finally {
    clearInterval(ticker);
    loaderCancel.hidden = true;
    if (!S.cancelled) showLoader(false);
  }
}

loaderCancel.addEventListener("click", () => {
  S.cancelled = true;
  S.camReady = false;
  camStream?.getTracks().forEach((t) => t.stop());
  S.mode = "pointer";
  document.body.classList.add("mouse-mode");
  $("chip-cam").classList.remove("on");
  showLoader(false);
  toast("Skipped the camera — drag on the canvas to draw", "", 4200);
});

$("btn-start-cam").addEventListener("click", () => start("hand"));
$("btn-start-mouse").addEventListener("click", () => start("pointer"));
$("chip-cam").addEventListener("click", () => {
  if (!S.camReady && !S.busy) start("hand");
});

async function boot() {
  window.__air3dReady = true;
  clearTimeout(window.__air3dWatchdog);
  const gateErr = $("gate-err");
  if (gateErr?.dataset.watchdog) {
    gateErr.hidden = true;
    gateErr.textContent = "";
    delete gateErr.dataset.watchdog;
  }
  if (gateErr && !window.isSecureContext) {
    gateErr.hidden = false;
    gateErr.textContent = "Camera needs HTTPS. Mouse mode works everywhere.";
  } else if (gateErr && !navigator.mediaDevices?.getUserMedia) {
    gateErr.hidden = false;
    gateErr.textContent = "This browser exposes no camera API. Mouse mode works everywhere.";
  }
  resize();
  applyKeyState();
  const q = new URLSearchParams(location.search);
  if (q.get("finish")) {
    S.finish = q.get("finish");
    $("opt-finish").value = S.finish;
  }
  if (q.has("mouse")) start("pointer"); // ?mouse skips the gate for a quick demo
  if (q.has("holo")) {
    if (q.get("holo")) S.holoTint = q.get("holo") || S.holoTint;
    $("opt-holo-tint").value = S.holoTint;
    setHolo(true);
  }
  if (q.has("demo")) loadDemoHologram();
  applyQuality();
  updatePerfNote();
  wireJarvisUI();
  setDiagnosticMode(S.diagnostic, false);
  requestAnimationFrame(animate);
  loadSketch();
  if (new URLSearchParams(location.search).has("debug")) {
    window.__air3d = {
      S, buildModel, setTool, shapePoints, generate, backToDrawing, snapshot,
      setHolo, setBloom, startFeed, stopFeed, toggleRecord, feed, bloom, renderer,
      loadHologram, loadDemoHologram, applyAction, sendCommand, setExplode, applySlice,
      requestPatch, undoPatch, captureVoiceEdit, runRadialAction, starkReassemble,
      submitJarvis, setDiagnosticMode, loadHeroBlueprint, setAR, setSliceMode, trashPart,
      jarvisUndo, applyJarvisResult, localJarvisReply, validateJarvisResult,
    };
  }
  try {
    const res = await fetch("/api/status");
    const data = await res.json();
    S.serverKey = !!data.server_key;
    S.serverKeys = Number(data.server_keys) || 0;
    S.serverModel = data.hologram?.models?.architect || data.model || "";
    applyKeyState();
    // no keys at all: render the built-in Arc Core so hologram mode is never blank
    if (S.holo && !S.serverKey && !S.key && !S.generated) loadDemoHologram();
  } catch (err) {
    /* offline status is not fatal */
  }
}

let lastErrorToast = 0;
function reportError(what, err) {
  console.error(what, err);
  const now = performance.now();
  if (now - lastErrorToast < 5000) return;
  lastErrorToast = now;
  toast(`${what} — see the console for details`, "err", 5000);
}

window.addEventListener("error", (event) => {
  if (event?.error) reportError("Something broke", event.error);
});
window.addEventListener("unhandledrejection", (event) => {
  reportError("Something broke", event.reason);
});
window.addEventListener("offline", () =>
  toast("Offline — drawing still works, generation waits for the network", "warn", 5000)
);
window.addEventListener("online", () => toast("Back online", "", 2500));

setTool(S.tool, false);
boot();


