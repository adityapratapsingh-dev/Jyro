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
  const scale = Math.max(cw / vw, ch / vh);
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
  const meshes = sketchGroup.children;
  const mesh = meshes[meshes.length - 1];
  if (mesh) {
    disposeGroup(mesh);
    sketchGroup.remove(mesh);
  }
  updateCount();
}

function clearStrokes() {
  S.drawing = false;
  S.live = null;
  S.liveMesh = null;
  S.strokes = [];
  disposeGroup(sketchGroup);
  updateCount();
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
  camStream = await navigator.mediaDevices.getUserMedia({
    video: { width: { ideal: 1280 }, height: { ideal: 720 }, facingMode: "user" },
    audio: false,
  });
  video.srcObject = camStream;
  await video.play();
  await new Promise((resolve) => {
    if (video.readyState >= 2) return resolve();
    video.onloadedmetadata = () => resolve();
  });
}

async function initHands() {
  const vision = await import(
    "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/vision_bundle.mjs"
  );
  const fileset = await vision.FilesetResolver.forVisionTasks(
    "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm"
  );
  const options = {
    baseOptions: {
      modelAssetPath:
        "https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task",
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
  if (S.generated || !handLandmarker || video.readyState < 2) return;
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

function processHand() {
  if (!S.hand) {
    S.smoothed = false;
    return;
  }
  const tip = S.hand[8];
  const thumb = S.hand[4];
  const palm = Math.max(dist2(S.hand[0], S.hand[9]), 0.02);
  const pinch = dist2(tip, thumb) / palm;

  const raw = landmarkToWorld(tip);
  if (!S.smoothed || !S.drawing) {
    S.smooth.copy(raw);
    S.smoothed = true;
  } else {
    S.smooth.lerp(raw, 0.32);
  }

  if (!S.drawing && pinch < 0.52) {
    startStroke(S.smooth.clone());
  } else if (S.drawing && pinch > 0.74) {
    endStroke();
  } else if (S.drawing) {
    addStrokePoint(S.smooth);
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
  }

  if (S.mode === "hand" && !S.hand && !S.generated) {
    const pulse = 0.55 + 0.35 * Math.sin(performance.now() / 480);
    hud.fillStyle = `rgba(139, 152, 174, ${pulse})`;
    hud.font = "11px 'JetBrains Mono', monospace";
    hud.textAlign = "center";
    hud.fillText("raise your hand into frame", w / 2, h - 150);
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

    const material = new THREE.MeshStandardMaterial({
      color: obj.color,
      metalness: obj.metalness,
      roughness: obj.roughness,
      emissive: obj.emissive,
      emissiveIntensity: obj.emissiveIntensity,
      transparent: obj.opacity < 1,
      opacity: obj.opacity,
      envMapIntensity: 0.65,
      side: THREE.DoubleSide,
      wireframe: S.wireframe,
    });

    if (obj.shape === "stroke") {
      // tube paths read as neon: keep the hue instead of letting tone mapping bleach it
      material.toneMapped = false;
      material.emissiveIntensity = Math.min(obj.emissiveIntensity, 0.5);
    }

    const mesh = new THREE.Mesh(geometry, material);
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
  S.generated = false;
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
    if (!res.ok) throw new Error(`server ${res.status}`);
    const data = await res.json();
    if (!data.spec) throw new Error(data.error || "no spec");

    const spec = data.spec;
    spec.__source = data.source;
    spec.__model = data.model;
    spec.__ms = data.ms ?? Math.round(performance.now() - started);
    buildModel(spec);

    if (data.error) toast(data.error, "warn", 5200);
    else if (data.source === "local" && !S.key && !S.serverKey) {
      toast("Local mode — add a Groq key in settings for AI interpretation", "", 4200);
    }
  } catch (err) {
    toast(`Generation failed: ${err.message}`, "err", 5200);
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
  if (S.mode === "hand" && !S.generated) processHand();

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
    if (S.autoRotate && anim.type !== "none") {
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
$("opt-rotate").addEventListener("change", (e) => (S.autoRotate = e.target.checked));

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
  clearStrokes();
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

  showLoader(true);
  loaderText.textContent = "loading hand model…";
  try {
    await initCamera();
    await initHands();
    showLoader(false);
    toast("Hand tracking ready — pinch your thumb and index finger to draw", "", 4200);
  } catch (err) {
    showLoader(false);
    console.warn(err);
    camStream?.getTracks().forEach((t) => t.stop());
    S.mode = "pointer";
    document.body.classList.add("mouse-mode");
    $("chip-cam").classList.remove("on");
    toast(
      navigator.mediaDevices ? `Camera/hand model unavailable (${err.message}) — using mouse` : "No camera — using mouse",
      "warn",
      6000
    );
  }
}

$("btn-start-cam").addEventListener("click", () => start("hand"));
$("btn-start-mouse").addEventListener("click", () => start("pointer"));

async function boot() {
  resize();
  applyKeyState();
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


