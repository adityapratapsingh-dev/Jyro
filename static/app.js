import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";
import { GLTFExporter } from "three/addons/exporters/GLTFExporter.js";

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

const S = {
  mode: "idle", // idle | hand | pointer
  hand: null,
  handSeen: 0,
  drawing: false,
  live: null,
  strokes: [],
  smooth: new THREE.Vector3(),
  smoothed: false,
  generated: false,
  spec: null,
  busy: false,
  fps: 0,
  key: localStorage.getItem("air3d.key") || "",
  serverKey: false,
  autoRotate: true,
  wireframe: false,
  showVideo: true,
  showSkeleton: true,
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
  voice: true,
  listening: false,
};

/* ---------------------------------------------------------------- three */

const renderer = new THREE.WebGLRenderer({ canvas: glCanvas, antialias: true, alpha: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
renderer.setClearAlpha(0);
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.0;
renderer.outputColorSpace = THREE.SRGBColorSpace;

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
scene.add(keyLight);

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

/* --------------------------------------------------------------- helpers */

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const easeOutBack = (t) => 1 + 2.70158 * Math.pow(t - 1, 3) + 1.70158 * Math.pow(t - 1, 2);

function viewSize() {
  const h = VISIBLE_H;
  return { w: h * (glCanvas.clientWidth / Math.max(glCanvas.clientHeight, 1)), h };
}

function normToWorld(nx, ny, z) {
  const { w, h } = viewSize();
  return new THREE.Vector3((nx - 0.5) * w, (0.5 - ny) * h, z);
}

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
  else if (/\b(generate|build|make|create|render)\b/.test(text)) generate();
  else if (/\b(back to drawing|draw again|edit)\b/.test(text)) backToDrawing();
  else if (/\b(stop|freeze)\b/.test(text)) setAutoRotate(false);
  else if (/\b(spin|rotate|turn)\b/.test(text)) setAutoRotate(true);
  else return;
  toast(`“${text.trim()}”`, "", 1600);
}

/* ------------------------------------------------------------ strokes */

function makeStrokeMaterial(color) {
  return new THREE.MeshStandardMaterial({
    color: color.clone().multiplyScalar(0.22),
    emissive: color,
    emissiveIntensity: 0.62,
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
  return new THREE.Mesh(
    tubeFromPoints(points, radius, 6),
    new THREE.MeshBasicMaterial({
      color,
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

  const core = new THREE.Mesh(tubeFromPoints(points, STROKE_RADIUS, 10), makeStrokeMaterial(color));
  const glowA = haloLayer(points, color, STROKE_RADIUS * 2.4, 0.34);
  const glowB = haloLayer(points, color, STROKE_RADIUS * 5.2, 0.1);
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
    if (obj.isMesh) {
      obj.geometry?.dispose();
      if (Array.isArray(obj.material)) obj.material.forEach((m) => m.dispose());
      else obj.material?.dispose();
    }
  });
  group.clear();
}

function startStroke(point) {
  if (S.generated || S.strokes.length >= MAX_STROKES) return;
  S.drawing = true;
  S.live = [point.clone()];
  S.liveMesh = new THREE.Group();
  sketchGroup.add(S.liveMesh);
}

function addStrokePoint(point) {
  if (!S.drawing || !S.live) return;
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
    const points = S.live;
    S.strokes.push(points);
    sketchGroup.add(buildStrokeMesh(points, S.strokes.length - 1));
    S.graceUntil = performance.now() + 900;
    updateCount();
    navigator.vibrate?.(8);
  }
  S.live = null;
}

function undo() {
  if (S.generated) return;
  if (S.drawing) endStroke();
  const last = S.strokes.pop();
  if (!last) return;
  S.graceUntil = performance.now() + 700;
  speech.say("Undone");
  const meshes = sketchGroup.children;
  const mesh = meshes[meshes.length - 1];
  if (mesh) {
    disposeGroup(mesh);
    sketchGroup.remove(mesh);
  }
  updateCount();
}

function clearStrokes(announce = true) {
  S.drawing = false;
  S.live = null;
  S.liveMesh = null;
  S.strokes = [];
  disposeGroup(sketchGroup);
  updateCount();
  if (announce) speech.say("Cleared");
}

function updateCount() {
  const n = S.strokes.length;
  $("stroke-count").textContent = `${n} stroke${n === 1 ? "" : "s"}`;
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

async function initCamera() {
  if (!navigator.mediaDevices?.getUserMedia) throw new Error("no camera API");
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
  try {
    camStream = await navigator.mediaDevices.getUserMedia(wide);
  } catch (err) {
    camStream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: "user" },
      audio: false,
    });
  }
  await tuneTrack();
  video.srcObject = camStream;
  await video.play();
  await new Promise((resolve) => {
    if (video.readyState >= 2) return resolve();
    video.onloadedmetadata = () => resolve();
  });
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
    numHands: 1,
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

function trackHands() {
  if (!handLandmarker || video.readyState < 2) return;
  if (video.currentTime === lastVideoTime) return;
  lastVideoTime = video.currentTime;
  try {
    const res = handLandmarker.detectForVideo(video, performance.now());
    const lm = res?.landmarks?.[0];
    if (lm) {
      S.hand = lm;
      S.handSeen = performance.now();
    } else if (performance.now() - S.handSeen > 350) {
      S.hand = null;
      if (S.drawing) endStroke();
    }
  } catch (err) {
    /* a dropped frame is not fatal */
  }
}

const dist2 = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);

function landmarkToWorld(lm) {
  const r = videoRect();
  const px = r.x + (1 - lm.x) * r.w;
  const py = r.y + lm.y * r.h;
  const nx = px / Math.max(glCanvas.clientWidth, 1);
  const ny = py / Math.max(glCanvas.clientHeight, 1);
  let z = -(lm.z || 0) * DEPTH_GAIN;
  if (Math.abs(z) < 0.12) z = 0;
  z = clamp(z, -2.6, 2.6);
  return normToWorld(nx, ny, z);
}

const HOLD_MS = 1100;

function classifyHand(lm, pinch) {
  const extended = (tip, pip) => dist2(lm[tip], lm[0]) > dist2(lm[pip], lm[0]) * 1.15;
  const fingers = [extended(8, 6), extended(12, 10), extended(16, 14), extended(20, 18)]
    .filter(Boolean).length;
  // a closed fist puts the thumb next to the index, so test it before the pinch
  if (fingers === 0) return "fist";
  if (pinch < 0.55) return "pinch";
  if (fingers >= 3) return "palm";
  return "point";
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
  const label = show ? S.gesture : "";
  if (label !== chipLabel) {
    chipLabel = label;
    chip.textContent = label;
  }
}

function processHand() {
  if (!S.hand) {
    S.smoothed = false;
    S.gesture = "none";
    S.handModel = false;
    tickHold("", () => {});
    updateGestureChip();
    return;
  }

  const lm = S.hand;
  const palm = Math.max(dist2(lm[0], lm[9]), 0.02);
  const pinch = dist2(lm[8], lm[4]) / palm;
  const gesture = classifyHand(lm, pinch);
  S.gesture = gesture;
  updateGestureChip();

  if (S.generated) {
    if (!S.handModel) {
      S.handModel = true;
      S.modelYawBase = modelGroup.rotation.y;
    }
    S.modelYaw = (1 - lm[8].x - 0.5) * 2.6;
    S.modelPitch = clamp((lm[8].y - 0.5) * 1.1, -0.55, 0.55);
    tickHold(gesture === "fist" ? "back" : "", () => backToDrawing());
    return;
  }

  S.handModel = false;
  const raw = landmarkToWorld(lm[8]);
  if (!S.smoothed || !S.drawing) {
    S.smooth.copy(raw);
    S.smoothed = true;
  } else {
    S.smooth.lerp(raw, 0.32);
  }

  const canHold = performance.now() > S.graceUntil;

  if (!S.drawing && pinch < 0.52) {
    tickHold("", () => {});
    startStroke(S.smooth.clone());
  } else if (S.drawing && pinch > 0.74) {
    tickHold("", () => {});
    endStroke();
  } else if (S.drawing) {
    tickHold("", () => {});
    addStrokePoint(S.smooth);
  } else if (canHold && gesture === "palm") {
    tickHold("clear", () => clearStrokes());
  } else if (canHold && gesture === "fist") {
    tickHold("undo", () => undo());
  } else {
    tickHold("", () => {});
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

  if (S.mode === "hand" && S.hand && S.showSkeleton) {
    const r = videoRect();
    const pt = (lm) => [r.x + (1 - lm.x) * r.w, r.y + lm.y * r.h];

    hud.lineWidth = 2;
    hud.strokeStyle = "rgba(125, 249, 255, 0.5)";
    hud.lineCap = "round";
    hud.beginPath();
    for (const [a, b] of HAND_CONNECTIONS) {
      const [x1, y1] = pt(S.hand[a]);
      const [x2, y2] = pt(S.hand[b]);
      hud.moveTo(x1, y1);
      hud.lineTo(x2, y2);
    }
    hud.stroke();

    hud.fillStyle = "rgba(233, 238, 249, 0.55)";
    for (let i = 0; i < S.hand.length; i++) {
      if (i === 8 || i === 4) continue;
      const [x, y] = pt(S.hand[i]);
      hud.beginPath();
      hud.arc(x, y, 2.2, 0, Math.PI * 2);
      hud.fill();
    }

    const [tx, ty] = pt(S.hand[8]);
    const [qx, qy] = pt(S.hand[4]);
    const pinch = dist2(S.hand[8], S.hand[4]) / Math.max(dist2(S.hand[0], S.hand[9]), 0.02);
    const active = S.drawing;

    hud.strokeStyle = active ? "#a8ff8f" : "rgba(255, 78, 205, 0.75)";
    hud.lineWidth = 1.5;
    hud.beginPath();
    hud.moveTo(tx, ty);
    hud.lineTo(qx, qy);
    hud.stroke();

    const radius = 10 + clamp(pinch, 0, 2) * 14;
    hud.beginPath();
    hud.arc(tx, ty, radius, 0, Math.PI * 2);
    hud.strokeStyle = active ? "rgba(168, 255, 143, 0.95)" : "rgba(255, 255, 255, 0.35)";
    hud.lineWidth = 1.5;
    hud.stroke();

    const glow = hud.createRadialGradient(tx, ty, 0, tx, ty, 26);
    glow.addColorStop(0, active ? "rgba(168, 255, 143, 0.55)" : "rgba(125, 249, 255, 0.35)");
    glow.addColorStop(1, "rgba(125, 249, 255, 0)");
    hud.fillStyle = glow;
    hud.beginPath();
    hud.arc(tx, ty, 26, 0, Math.PI * 2);
    hud.fill();

    hud.fillStyle = active ? "#a8ff8f" : "#e9eef9";
    hud.beginPath();
    hud.arc(tx, ty, 4, 0, Math.PI * 2);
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
  }

  if (S.mode === "hand" && !S.hand && !S.generated) {
    const pulse = 0.55 + 0.35 * Math.sin(performance.now() / 480);
    hud.fillStyle = `rgba(139, 152, 174, ${pulse})`;
    hud.font = "11px 'JetBrains Mono', monospace";
    hud.textAlign = "center";
    hud.fillText("raise your hand — pinch draws · palm clears · fist undoes", w / 2, h - 150);
  }
}

/* -------------------------------------------------------------- pointer */

let pointerDown = false;

stage.addEventListener("pointerdown", (ev) => {
  if (S.generated || S.mode !== "pointer") return;
  if (ev.target.closest("footer, aside, section, header, #status, #gate")) return;
  pointerDown = true;
  stage.setPointerCapture?.(ev.pointerId);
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
    envMapIntensity: preset.envMapIntensity ?? 0.65,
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

function buildModel(spec) {
  S.spec = spec;
  S.pops = [];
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
    } else {
      geometry = (SHAPES[obj.shape] || SHAPES.box)();
    }

    const material = makeModelMaterial(obj);
    const mesh = new THREE.Mesh(geometry, material);
    mesh.userData.obj = obj;
    mesh.position.fromArray(obj.pos);
    mesh.rotation.fromArray(obj.rot);
    const target = new THREE.Vector3().fromArray(obj.scale);
    if (obj.shape === "stroke") target.set(1, 1, 1);
    mesh.userData.targetScale = target.clone();
    mesh.userData.baseY = mesh.position.y;

    modelGroup.add(mesh);
    S.pops.push({ mesh, at: now + index * 26 });
  });

  if (!objects.length) {
    toast("The model came back empty — try drawing more", "warn");
    return;
  }

  fitCamera(modelGroup);
  grid.position.y = new THREE.Box3().setFromObject(modelGroup).min.y - 0.03;
  for (const pop of S.pops) pop.mesh.scale.setScalar(0.001);
  grid.visible = true;
  controls.enabled = true;
  S.generated = true;
  document.body.classList.add("generated");
  glCanvas.style.pointerEvents = "auto";
  glCanvas.style.cursor = "grab";
  sketchGroup.visible = false;

  $("result-source").textContent =
    spec.__source === "groq"
      ? `groq · ${spec.__model || "llama"} · ${spec.__ms || 0} ms`
      : `local extruder · ${spec.__ms || 0} ms`;
  $("result-title").textContent = spec.title || "Untitled form";
  $("result-desc").textContent = spec.description || "";
  resultCard.hidden = false;
}

function fitCamera(object) {
  // Frame the bulk of the model, ignoring stray parts parked far from it.
  const parts = object.children
    .map((child) => new THREE.Box3().setFromObject(child).getBoundingSphere(new THREE.Sphere()))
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

  const dist = (radius / Math.sin(THREE.MathUtils.degToRad(FOV / 2))) * 1.45;
  controls.target.copy(center);
  camera.position.set(center.x + dist * 0.3, center.y + dist * 0.18, center.z + dist * 0.94);
  controls.update();
}

function backToDrawing() {
  if (S.generated) speech.say("Back to drawing");
  S.generated = false;
  S.handModel = false;
  S.graceUntil = performance.now() + 1200;
  modelGroup.rotation.set(0, 0, 0);
  document.body.classList.remove("generated");
  disposeGroup(modelGroup);
  S.pops = [];
  S.spec = null;
  resultCard.hidden = true;
  grid.visible = false;
  grid.position.y = -3.9;
  controls.enabled = false;
  glCanvas.style.pointerEvents = "none";
  glCanvas.style.cursor = "default";
  sketchGroup.visible = true;
  camera.position.set(0, 0.4, CAM_DIST);
  controls.target.set(0, 0.2, 0);
  controls.update();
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

  try {
    const res = await fetch("/api/generate", {
      method: "POST",
      signal: AbortSignal.timeout(75000),
      headers: {
        "Content-Type": "application/json",
        ...(S.key ? { "X-Groq-Key": S.key } : {}),
      },
      body: JSON.stringify({
        strokes: S.strokes.map((stroke) => stroke.map((p) => [+p.x.toFixed(3), +p.y.toFixed(3), +p.z.toFixed(3)])),
        prompt,
        aspect: +(glCanvas.clientWidth / Math.max(glCanvas.clientHeight, 1)).toFixed(3),
      }),
    });
    if (res.status === 404) throw new Error("generation API not deployed (404)");
    if (!res.ok) throw new Error(`server ${res.status}`);
    const data = await res.json().catch(() => ({}));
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
  } catch (err) {
    const msg = err.name === "TimeoutError" ? "the server did not answer in 75s" : err.message;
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

  fpsFrames++;
  if (now - fpsAt > 500) {
    S.fps = Math.round((fpsFrames * 1000) / (now - fpsAt));
    fpsFrames = 0;
    fpsAt = now;
    $("chip-fps").innerHTML = `<b>${S.fps}</b> fps`;
    $("chip-hand").classList.toggle("on", !!S.hand);
    $("chip-hand").classList.toggle("live", !!S.hand);
  }

  if (S.generated && S.spec) {
    const anim = S.spec.animation || { type: "spin", speed: 1 };
    const handDriving = S.mode === "hand" && S.handModel && !!S.hand;
    if (handDriving) {
      const ease = Math.min(dt * 6, 1);
      modelGroup.rotation.y += (S.modelYawBase + S.modelYaw - modelGroup.rotation.y) * ease;
      modelGroup.rotation.x += (S.modelPitch - modelGroup.rotation.x) * ease;
    }
    if (!handDriving && S.autoRotate && anim.type !== "none") {
      const speed = anim.speed ?? 1;
      if (anim.type === "spin") modelGroup.rotation.y += dt * 0.45 * speed;
      if (anim.type === "bob") modelGroup.position.y = Math.sin(now / 900) * 0.18 * speed;
      if (anim.type === "pulse") modelGroup.scale.setScalar(1 + Math.sin(now / 520) * 0.045 * speed);
      if (anim.type === "float") {
        modelGroup.children.forEach((mesh) => {
          const base = mesh.userData.baseY ?? 0;
          mesh.position.y = base + Math.sin(now / 800 + mesh.id) * 0.12 * speed;
        });
      }
    }
  }

  for (let i = S.pops.length - 1; i >= 0; i--) {
    const pop = S.pops[i];
    const t = clamp((now - pop.at) / 520, 0, 1);
    if (t <= 0) continue;
    const target = pop.mesh.userData.targetScale;
    const s = easeOutBack(t);
    pop.mesh.scale.set(target.x * s, target.y * s, target.z * s);
    if (t >= 1) S.pops.splice(i, 1);
  }

  controls.update();
  drawHud();
  renderer.render(scene, camera);
}

/* --------------------------------------------------------------- resize */

function resize() {
  const w = window.innerWidth;
  const h = window.innerHeight;
  renderer.setSize(w, h, false);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
}

window.addEventListener("resize", resize);

/* ------------------------------------------------------------------ ui */

function applyKeyState() {
  const has = !!S.key || S.serverKey;
  $("engine-note").textContent = has
    ? `Engine: Groq · ${S.serverKey && !S.key ? "server key" : "your key"}`
    : "Engine: local (no Groq key)";
  $("key-input").value = S.key ? "•".repeat(Math.min(S.key.length, 28)) : "";
  $("key-note").textContent = S.serverKey && !S.key
    ? "A server-side key is configured — nothing to do."
    : "Stored in this browser only. Leave blank to use local mode.";
}

$("btn-settings").addEventListener("click", () => {
  const panel = $("panel");
  panel.hidden = !panel.hidden;
});

$("btn-close-panel").addEventListener("click", () => ($("panel").hidden = true));

$("key-input").addEventListener("focus", (e) => {
  if (e.target.value.startsWith("•")) e.target.value = "";
});

$("btn-save-key").addEventListener("click", () => {
  const value = $("key-input").value.trim();
  if (!value || value.startsWith("•")) {
    toast("Paste a Groq key first (starts with gsk_)", "warn");
    return;
  }
  if (value.length < 20) {
    toast("That key looks too short", "warn");
    return;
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

$("opt-wire").addEventListener("change", (e) => {
  S.wireframe = e.target.checked;
  modelGroup.traverse((obj) => {
    if (obj.isMesh && obj.material && "wireframe" in obj.material) obj.material.wireframe = S.wireframe;
  });
});

$("depth-input").addEventListener("input", (e) => {
  S.depth = parseFloat(e.target.value);
  $("depth-val").textContent = S.depth.toFixed(1);
});

$("btn-generate").addEventListener("click", generate);
$("btn-undo").addEventListener("click", undo);
$("btn-clear").addEventListener("click", clearStrokes);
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
  if (e.target.matches("input, textarea")) return;
  const k = e.key.toLowerCase();
  if (k === "c") clearStrokes();
  else if (k === "z") undo();
  else if (k === "g") generate();
  else if (k === "m") setVoice(!S.voice);
  else if (k === "escape") {
    $("panel").hidden = true;
    resultCard.hidden = true;
  }
});

/* --------------------------------------------------------------- start */

async function start(mode) {
  gate.classList.add("hidden");
  S.mode = mode;
  document.body.classList.toggle("mouse-mode", mode === "pointer");
  $("chip-cam").classList.toggle("on", mode === "hand");
  updateCount();

  if (mode === "pointer") {
    toast("Mouse mode — drag to draw, use the depth slider for 3D", "", 4200);
    return;
  }

  S.cancelled = false;
  showLoader(true);
  clearInterval(loaderTimer); // the start flow writes its own progress text
  loaderText.textContent = "starting camera…";
  loaderCancel.hidden = false;

  const began = performance.now();
  let stage = "starting camera";
  const ticker = setInterval(() => {
    if (stage === "download") return;
    const s = Math.round((performance.now() - began) / 1000);
    loaderText.textContent = `${stage}… ${s}s`;
  }, 500);

  try {
    await withTimeout(initCamera(), 60000, "camera");
    if (S.cancelled) return;
    if (S.camRes) $("chip-cam").lastChild.textContent = S.camRes.replace("x", "×");

    stage = "download";
    loaderText.textContent = "downloading hand model…";
    await withTimeout(
      initHands((got, total) => {
        loaderText.textContent = `downloading hand model… ${Math.round((got / total) * 100)}%`;
      }),
      120000,
      "hand model"
    );
    if (S.cancelled) return;

    stage = "starting tracker";
    loaderText.textContent = "starting tracker…";
    showLoader(false);
    toast("Hand tracking ready — pinch to draw, open palm to clear, fist to undo", "", 4200);
    speech.say("Hand tracking ready. Pinch to draw. Open palm to clear. Make a fist to undo.");
  } catch (err) {
    console.warn(err);
    if (S.cancelled) return;
    camStream?.getTracks().forEach((t) => t.stop());
    S.mode = "pointer";
    document.body.classList.add("mouse-mode");
    $("chip-cam").classList.remove("on");
    toast(
      navigator.mediaDevices ? `Camera/hand model unavailable (${err.message}) — using mouse` : "No camera — using mouse",
      "warn",
      6000
    );
  } finally {
    clearInterval(ticker);
    loaderCancel.hidden = true;
    if (!S.cancelled) showLoader(false);
  }
}

loaderCancel.addEventListener("click", () => {
  S.cancelled = true;
  camStream?.getTracks().forEach((t) => t.stop());
  S.mode = "pointer";
  document.body.classList.add("mouse-mode");
  $("chip-cam").classList.remove("on");
  showLoader(false);
  toast("Skipped the camera — drag on the canvas to draw", "", 4200);
});

$("btn-start-cam").addEventListener("click", () => start("hand"));
$("btn-start-mouse").addEventListener("click", () => start("pointer"));

async function boot() {
  window.__air3dReady = true;
  clearTimeout(window.__air3dWatchdog);
  resize();
  applyKeyState();
  const q = new URLSearchParams(location.search);
  if (q.get("finish")) {
    S.finish = q.get("finish");
    $("opt-finish").value = S.finish;
  }
  requestAnimationFrame(animate);
  try {
    const res = await fetch("/api/status");
    const data = await res.json();
    S.serverKey = !!data.server_key;
    applyKeyState();
  } catch (err) {
    /* offline status is not fatal */
  }
}

boot();


