/* Deterministic JSON -> Three.js compiler for hologram blueprints.
   No eval, no generated JavaScript: geometry types, params, ranges and
   materials are all whitelisted here and clamped before a mesh is built. */

import * as THREE from "three";
import {
  createHologramMaterial, applyVfx, isHologramMaterial, setHologramHover, setHologramFlash,
  setHologramDiagnostics,
} from "./hologram.js";
import { MATERIALS } from "./patch-apply.js";
import { DIAGNOSTIC_MODES, stressForPart, integrityPercent } from "./scene/diagnostic-shaders.js";

export const MAX_PARTS = 48;
export const MAX_TELEMETRY = 8;
export const GEOMETRY_TYPES = [
  "box", "sphere", "cylinder", "cone", "torus",
  "octahedron", "icosahedron", "ring", "tube", "lathe",
];
export const ROLES = ["core", "shell", "ring", "conduit", "strut", "emitter", "hud"];
export const ANIMATIONS = ["spin", "orbit", "pulse", "bob"];

export const DEFAULT_VFX = {
  palette: { primary: "#00f0ff", secondary: "#0a3d4d", accent: "#7ffcff" },
  fresnelPower: 2.4,
  fresnelIntensity: 1,
  scanlineDensity: 26,
  scanlineSpeed: 1.5,
  flickerAmount: 0.12,
  particleRingCount: 2,
  bloomStrength: 0.6,
  wireframeOpacity: 0.55,
};

const PARAMS = {
  box: { width: [1, 0.02, 8], height: [1, 0.02, 8], depth: [1, 0.02, 8] },
  sphere: { radius: [0.5, 0.02, 6], widthSegments: [32, 3, 48, 1], heightSegments: [20, 3, 32, 1] },
  cylinder: {
    radiusTop: [0.5, 0, 6], radiusBottom: [0.5, 0, 6], height: [1, 0.02, 8], radialSegments: [24, 3, 48, 1],
  },
  cone: { radius: [0.5, 0.02, 6], height: [1, 0.02, 8], radialSegments: [24, 3, 48, 1] },
  torus: {
    radius: [0.5, 0.02, 6], tube: [0.16, 0.005, 2], radialSegments: [16, 3, 32, 1], tubularSegments: [64, 8, 96, 1],
  },
  octahedron: { radius: [0.6, 0.02, 6], detail: [0, 0, 2, 1] },
  icosahedron: { radius: [0.6, 0.02, 6], detail: [0, 0, 2, 1] },
  ring: { innerRadius: [0.36, 0, 6], outerRadius: [0.5, 0.02, 6], thetaSegments: [48, 8, 64, 1] },
  tube: { radius: [0.05, 0.005, 2], tubularSegments: [32, 8, 96, 1] },
  lathe: { segments: [32, 3, 64, 1] },
};

const BOUND = 12;

/* Per-part material accents. The hologram stays a light field; the tint shifts
   its rim so a patched node reads as a different alloy. */
export const MATERIAL_TINTS = {
  cyan: "#00f0ff",
  ice: "#d8fbff",
  amber: "#ffb347",
  emerald: "#39ff9e",
  magenta: "#ff5ed2",
  white: "#f2fbff",
};

export const clampNum = (value, fallback, lo, hi) => {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(hi, Math.max(lo, n));
};

const clampVec = (value, fallback, lo, hi) =>
  fallback.map((f, i) => clampNum(Array.isArray(value) ? value[i] : undefined, f, lo, hi));

const hex = (value, fallback) =>
  typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value) ? value.toLowerCase() : fallback;

const slug = (value, fallback) => {
  const text = String(value || "").toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
  return text.slice(0, 32) || fallback;
};

function cleanGeometry(raw) {
  const type = String(raw?.type || "").toLowerCase();
  if (!GEOMETRY_TYPES.includes(type)) return null;
  const source = raw?.params && typeof raw.params === "object" ? raw.params : {};
  const params = {};
  for (const [name, spec] of Object.entries(PARAMS[type])) {
    const [fallback, lo, hi, whole] = spec;
    const value = clampNum(source[name], fallback, lo, hi);
    params[name] = whole ? Math.round(value) : value;
  }
  if (type === "tube") {
    const points = Array.isArray(source.points) ? source.points.slice(0, 32) : [];
    const clean = points
      .filter((p) => Array.isArray(p) && p.length >= 3)
      .map((p) => [clampNum(p[0], 0, -BOUND, BOUND), clampNum(p[1], 0, -BOUND, BOUND), clampNum(p[2], 0, -BOUND, BOUND)]);
    params.points = clean.length >= 2 ? clean : [[0, -0.4, 0], [0, 0.4, 0]];
  }
  if (type === "lathe") {
    const points = Array.isArray(source.points) ? source.points.slice(0, 32) : [];
    const clean = points
      .filter((p) => Array.isArray(p) && p.length >= 2)
      .map((p) => [Math.max(0, clampNum(p[0], 0, 0, BOUND)), clampNum(p[1], 0, -BOUND, BOUND)]);
    params.points = clean.length >= 2 ? clean : [[0.1, 0], [0.5, 0.4], [0.1, 0.8]];
  }
  if (type === "ring" && params.outerRadius <= params.innerRadius) {
    params.outerRadius = params.innerRadius + 0.1;
  }
  return { type, params };
}

function cleanAnimation(raw) {
  if (!raw || typeof raw !== "object") return null;
  const type = String(raw.type || "").toLowerCase();
  if (!ANIMATIONS.includes(type)) return null;
  const axis = ["x", "y", "z"].includes(String(raw.axis).toLowerCase()) ? String(raw.axis).toLowerCase() : "y";
  return { type, axis, speed: clampNum(raw.speed, 1, 0.05, 4) };
}

/* Defensive mirror of the server schema: unknown geometry is dropped, not
   guessed, and every number is clamped. Throws when nothing survives. */
export function validateBlueprint(raw) {
  if (!raw || typeof raw !== "object") throw new Error("blueprint must be an object");
  if (!Array.isArray(raw.parts)) throw new Error("blueprint.parts must be a list");
  const parts = [];
  const seen = new Set();
  for (const item of raw.parts) {
    if (parts.length >= MAX_PARTS) break;
    if (!item || typeof item !== "object") continue;
    const geometry = cleanGeometry(item.geometry);
    if (!geometry) continue;
    let id = slug(item.id, `part-${parts.length + 1}`);
    let suffix = 2;
    while (seen.has(id)) id = `${slug(item.id, "part")}-${suffix++}`;
    seen.add(id);
    const role = ROLES.includes(String(item.role).toLowerCase()) ? String(item.role).toLowerCase() : "shell";
    parts.push({
      id,
      name: String(item.name || id).slice(0, 48),
      parentId: typeof item.parentId === "string" ? slug(item.parentId, "") : null,
      geometry,
      position: clampVec(item.position, [0, 0, 0], -BOUND, BOUND),
      rotation: clampVec(item.rotation, [0, 0, 0], -Math.PI * 4, Math.PI * 4),
      scale: clampVec(item.scale, [1, 1, 1], 0.05, 12),
      explodeVector: clampVec(item.explodeVector, [0, 0, 0], -8, 8),
      role,
      animation: cleanAnimation(item.animation),
      telemetry: item.telemetry ? String(item.telemetry).slice(0, 48) : null,
      material: MATERIALS.includes(String(item.material).toLowerCase())
        ? String(item.material).toLowerCase()
        : null,
    });
  }
  if (!parts.length) throw new Error("blueprint has no supported parts");
  const byId = new Map(parts.map((part) => [part.id, part]));
  for (const part of parts) {
    if (!part.parentId || part.parentId === part.id || !byId.has(part.parentId)) {
      part.parentId = null;
      continue;
    }
    const walk = new Set([part.id]);
    let cursor = part.parentId;
    while (cursor) {
      if (walk.has(cursor)) {
        part.parentId = null;
        break;
      }
      walk.add(cursor);
      cursor = byId.get(cursor)?.parentId || null;
    }
  }
  return {
    title: String(raw.title || "Untitled hologram").slice(0, 60),
    scale: clampNum(raw.scale, 1, 0.2, 5),
    summary: String(raw.summary || "").slice(0, 300),
    voiceLine: String(raw.voiceLine || "").slice(0, 120),
    parts,
  };
}

export function normalizeVfx(raw) {
  const source = raw && typeof raw === "object" ? raw : {};
  const palette = source.palette && typeof source.palette === "object" ? source.palette : {};
  const out = {
    palette: {
      primary: hex(palette.primary, DEFAULT_VFX.palette.primary),
      secondary: hex(palette.secondary, DEFAULT_VFX.palette.secondary),
      accent: hex(palette.accent, DEFAULT_VFX.palette.accent),
    },
  };
  const ranges = {
    fresnelPower: [0.5, 6], fresnelIntensity: [0, 3], scanlineDensity: [0, 120],
    scanlineSpeed: [0, 10], flickerAmount: [0, 1], particleRingCount: [0, 4],
    bloomStrength: [0, 3], wireframeOpacity: [0, 1],
  };
  for (const [name, [lo, hi]] of Object.entries(ranges)) {
    const value = clampNum(source[name], DEFAULT_VFX[name], lo, hi);
    out[name] = name === "particleRingCount" ? Math.round(value) : value;
  }
  return out;
}

function geometryFor(type, params) {
  switch (type) {
    case "box": return new THREE.BoxGeometry(params.width, params.height, params.depth);
    case "sphere": return new THREE.SphereGeometry(params.radius, params.widthSegments, params.heightSegments);
    case "cylinder":
      return new THREE.CylinderGeometry(params.radiusTop, params.radiusBottom, params.height, params.radialSegments);
    case "cone": return new THREE.ConeGeometry(params.radius, params.height, params.radialSegments);
    case "torus":
      return new THREE.TorusGeometry(params.radius, params.tube, params.radialSegments, params.tubularSegments);
    case "octahedron": return new THREE.OctahedronGeometry(params.radius, params.detail);
    case "icosahedron": return new THREE.IcosahedronGeometry(params.radius, params.detail);
    case "ring": return new THREE.RingGeometry(params.innerRadius, params.outerRadius, params.thetaSegments);
    case "tube": {
      const curve = new THREE.CatmullRomCurve3(params.points.map((p) => new THREE.Vector3(p[0], p[1], p[2])));
      return new THREE.TubeGeometry(curve, params.tubularSegments, params.radius, 8, false);
    }
    case "lathe":
      return new THREE.LatheGeometry(params.points.map(([r, y]) => new THREE.Vector2(r, y)), params.segments);
    default:
      return null;
  }
}

export function buildGeometry(part) {
  return geometryFor(part.geometry.type, part.geometry.params);
}

function telemetrySprite(text, color) {
  const canvas = document.createElement("canvas");
  const width = 512;
  const height = 96;
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = "rgba(4, 10, 16, 0.72)";
  ctx.fillRect(0, 0, width, height);
  ctx.strokeStyle = color;
  ctx.lineWidth = 3;
  ctx.strokeRect(1.5, 1.5, width - 3, height - 3);
  ctx.fillStyle = color;
  ctx.font = "600 40px 'JetBrains Mono', monospace";
  ctx.textBaseline = "middle";
  ctx.fillText(text, 22, height / 2 + 2);

  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  const material = new THREE.SpriteMaterial({
    map: texture, transparent: true, depthWrite: false, depthTest: false,
    blending: THREE.AdditiveBlending,
  });
  const sprite = new THREE.Sprite(material);
  sprite.scale.set(0.95, 0.18, 1);
  sprite.renderOrder = 10;
  sprite.userData.isTelemetry = true;
  return sprite;
}

/* Lightweight orbital ticks: one THREE.Points ring per particleRingCount.
   Points, not instanced meshes: a tablet draws 200 sprites for the price of one
   draw call and the rings never enter the part hierarchy. */
function particleRings(count, bounds, color) {
  const rings = [];
  const total = Math.max(0, Math.min(4, Math.round(count || 0)));
  if (!total) return rings;
  const center = bounds.getCenter(new THREE.Vector3());
  const radius = Math.max(
    bounds.max.x - bounds.min.x,
    bounds.max.z - bounds.min.z
  ) * 0.62 + 0.35;
  for (let ring = 0; ring < total; ring += 1) {
    const ticks = 40 + ring * 12;
    const positions = new Float32Array(ticks * 3);
    for (let i = 0; i < ticks; i += 1) {
      const angle = (i / ticks) * Math.PI * 2;
      positions[i * 3] = Math.cos(angle) * radius;
      positions[i * 3 + 1] = 0;
      positions[i * 3 + 2] = Math.sin(angle) * radius;
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    const material = new THREE.PointsMaterial({
      color: new THREE.Color(color),
      size: 0.045,
      transparent: true,
      opacity: 0.7,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      sizeAttenuation: true,
    });
    const points = new THREE.Points(geometry, material);
    points.position.set(
      center.x,
      center.y + (ring - (total - 1) / 2) * 0.18,
      center.z
    );
    points.rotation.x = ring % 2 ? 0.5 : -0.35;
    points.rotation.z = ring * 0.3;
    points.userData.ringSpeed = 0.08 + ring * 0.03;
    points.userData.isRing = true;
    rings.push(points);
  }
  return rings;
}

export function disposeObject(root) {
  if (!root) return;
  root.traverse((node) => {
    if (node.geometry) node.geometry.dispose();
    const materials = Array.isArray(node.material) ? node.material : node.material ? [node.material] : [];
    for (const material of materials) {
      if (material.map) material.map.dispose();
      material.dispose();
    }
  });
}

/* Build nested groups, CAD edges, telemetry sprites and per-part metadata. */
export function compileBlueprint(blueprint, { vfx = DEFAULT_VFX, preset = "cyan", telemetry = true } = {}) {
  const clean = validateBlueprint(blueprint);
  const style = normalizeVfx(vfx);
  const group = new THREE.Group();
  group.name = "hologram";
  const holders = new Map();
  const parts = [];
  const sprites = [];
  let telemetryCount = 0;

  for (const part of clean.parts) {
    const geometry = buildGeometry(part);
    if (!geometry) continue;
    const tint = part.material ? MATERIAL_TINTS[part.material] : null;
    const material = createHologramMaterial({
      preset, vfx: style, opacity: part.role === "hud" ? 0.8 : 0.95,
      tint, tintMix: 0.72,
    });
    material.uniforms.uOpacity.value = part.role === "hud" ? 0.8 : 0.95;
    const mesh = new THREE.Mesh(geometry, material);
    mesh.name = part.id;
    mesh.frustumCulled = true;
    mesh.userData.partId = part.id;
    mesh.userData.role = part.role;
    mesh.userData.partName = part.name;

    const edgeMaterial = new THREE.LineBasicMaterial({
      color: new THREE.Color(style.palette.accent),
      transparent: true,
      opacity: style.wireframeOpacity,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    const edges = new THREE.LineSegments(new THREE.EdgesGeometry(geometry, 32), edgeMaterial);
    edges.renderOrder = 2;

    const holder = new THREE.Group();
    holder.name = part.id;
    holder.position.fromArray(part.position);
    // Yaw before tilt: an author writing [PI/2, yaw, 0] expects a horizontal
    // ring, but default XYZ order applies the yaw first and stands it upright.
    holder.rotation.order = "YXZ";
    holder.rotation.set(part.rotation[0], part.rotation[1], part.rotation[2]);
    holder.scale.fromArray(part.scale);
    holder.add(mesh, edges);
    holder.userData = {
      partId: part.id,
      name: part.name,
      role: part.role,
      geometryType: part.geometry.type,
      telemetry: part.telemetry,
      material: part.material,
      animation: part.animation,
      basePosition: new THREE.Vector3().fromArray(part.position),
      explodeVector: new THREE.Vector3().fromArray(part.explodeVector),
      explodeAmount: 0,
      baseRotation: new THREE.Euler(
        part.rotation[0], part.rotation[1], part.rotation[2], "YXZ"
      ),
      baseScale: new THREE.Vector3().fromArray(part.scale),
      mesh,
      edges,
      isHologramPart: true,
    };
    group.add(holder);
    holders.set(part.id, holder);
    parts.push({ ...part, holder, mesh, edges, material });

    if (part.telemetry && telemetryCount < MAX_TELEMETRY) {
      const sprite = telemetrySprite(part.telemetry, style.palette.accent);
      sprite.visible = !!telemetry;
      const box = new THREE.Box3().setFromObject(mesh);
      // stagger callouts so a dense core does not stack every badge on one line
      sprite.position.set(
        telemetryCount % 2 ? 0.42 : -0.42,
        box.max.y + 0.22 + (telemetryCount % 3) * 0.14,
        0
      );
      holder.add(sprite);
      sprites.push(sprite);
      telemetryCount += 1;
    }
  }

  for (const part of parts) {
    if (!part.parentId) continue;
    const parent = holders.get(part.parentId);
    const child = holders.get(part.id);
    if (parent && child && parent !== child) parent.add(child);
  }

  group.updateMatrixWorld(true);
  const localBounds = new THREE.Box3().setFromObject(group);
  const rings = particleRings(style.particleRingCount, localBounds, style.palette.accent);
  for (const ring of rings) group.add(ring);
  group.scale.setScalar(clean.scale);
  group.updateMatrixWorld(true);
  const bounds = new THREE.Box3().setFromObject(group);
  return { group, parts, sprites, rings, blueprint: clean, vfx: style, bounds };
}

export function setExplode(parts, amount) {
  const value = clampNum(amount, 0, 0, 1);
  for (const part of parts) {
    const data = part.holder.userData;
    if (data.manipulated) continue;
    data.explodeAmount = value;
    part.holder.position.copy(data.basePosition).addScaledVector(data.explodeVector, value);
  }
}

export function animateParts(parts, dt, elapsed) {
  for (const part of parts) {
    const data = part.holder.userData;
    if (data.manipulated) continue;
    const animation = data.animation;
    if (!animation) continue;
    const speed = animation.speed ?? 1;
    if (animation.type === "spin") {
      const axis = animation.axis || "y";
      part.holder.rotation[axis] = data.baseRotation[axis] + elapsed * speed;
    } else if (animation.type === "orbit") {
      const radius = 0.18 + Math.abs(data.explodeVector.length()) * 0.2;
      part.holder.position.x = data.basePosition.x + Math.cos(elapsed * speed) * radius
        + data.explodeVector.x * data.explodeAmount;
      part.holder.position.z = data.basePosition.z + Math.sin(elapsed * speed) * radius
        + data.explodeVector.z * data.explodeAmount;
    } else if (animation.type === "pulse") {
      const s = 1 + Math.sin(elapsed * 2 * speed) * 0.05;
      part.holder.scale.copy(data.baseScale).multiplyScalar(s);
    } else if (animation.type === "bob") {
      part.holder.position.y = data.basePosition.y + Math.sin(elapsed * 1.6 * speed) * 0.08
        + data.explodeVector.y * data.explodeAmount;
    }
  }
}

export function animateRings(compiled, dt) {
  if (!compiled) return;
  for (const ring of compiled.rings) ring.rotation.y += dt * ring.userData.ringSpeed;
}

export function setTelemetryVisible(compiled, on) {
  if (!compiled) return;
  for (const sprite of compiled.sprites) sprite.visible = !!on;
}

export function isolatePart(compiled, targetId) {
  if (!compiled) return () => {};
  const previous = [];
  for (const part of compiled.parts) {
    const dim = targetId && targetId !== "all" && part.id !== targetId;
    const material = part.material;
    if (isHologramMaterial(material)) {
      previous.push([material.uniforms.uOpacity, material.uniforms.uOpacity.value]);
      material.uniforms.uOpacity.value = dim ? 0.08 : (part.role === "hud" ? 0.8 : 0.95);
    }
    const edgeOpacity = dim ? 0.06 : compiled.vfx.wireframeOpacity;
    previous.push([part.edges.material, part.edges.material.opacity]);
    part.edges.material.opacity = edgeOpacity;
  }
  return () => {
    for (const [holder, value] of previous) {
      if (holder.value !== undefined) holder.value = value;
      else holder.opacity = value;
    }
  };
}

export function findPart(compiled, nodeId) {
  if (!compiled || !nodeId) return null;
  return compiled.parts.find((part) => part.id === nodeId) || null;
}

export function setPartHover(compiled, nodeId, amount = 1) {
  for (const part of compiled?.parts || []) {
    setHologramHover(part.material, part.id === nodeId ? amount : 0);
  }
}

/* Scanline materialise on the nodes a JSON patch touched. One entry per part,
   driven from the frame loop without allocating. */
export function materializeParts(compiled, ids, now, duration = 720) {
  if (!compiled) return;
  if (!compiled.materializing) compiled.materializing = [];
  const wanted = new Set(ids || []);
  for (const part of compiled.parts) {
    if (!wanted.has(part.id)) continue;
    const box = new THREE.Box3().setFromObject(part.mesh);
    compiled.materializing = compiled.materializing.filter((entry) => entry.material !== part.material);
    compiled.materializing.push({
      material: part.material,
      y0: box.min.y - 0.2,
      y1: box.max.y + 0.2,
      start: now,
      duration,
    });
  }
}

export function animateMaterialize(compiled, now) {
  const entries = compiled?.materializing;
  if (!entries || !entries.length) return;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    const t = clampNum((now - entry.start) / entry.duration, 0, 0, 1);
    const y = entry.y0 + (entry.y1 - entry.y0) * t;
    setHologramFlash(entry.material, 1 - t * 0.85, y);
    if (t >= 1) {
      setHologramFlash(entry.material, 0, y);
      entries.splice(i, 1);
    }
  }
}

export function clearMaterialize(compiled) {
  for (const entry of compiled?.materializing || []) setHologramFlash(entry.material, 0, 0);
  if (compiled) compiled.materializing = [];
}

const DIAGNOSTIC_INDEX = {
  [DIAGNOSTIC_MODES.HOLOGRAM]: 0,
  [DIAGNOSTIC_MODES.STRESS_TEST]: 1,
  [DIAGNOSTIC_MODES.WIREFRAME_CAD]: 2,
};

/* Push a diagnostic mode onto every part. Stress is recomputed from the
   current animation time, so the thermal map moves without a rebuild. */
export function applyDiagnostics(compiled, mode = DIAGNOSTIC_MODES.HOLOGRAM, seconds = 0) {
  if (!compiled) return { integrity: 100, stresses: [] };
  const index = DIAGNOSTIC_INDEX[mode] ?? 0;
  compiled.diagnosticMode = mode;
  const stresses = [];
  for (const part of compiled.parts) {
    const stress = index === 1 ? stressForPart(part, seconds, { active: compiled.explodeAmount || 0 }) : 0;
    stresses.push(stress);
    setHologramDiagnostics(part.material, index, stress);
    if (part.edges?.material) {
      part.edges.material.opacity = index === 2
        ? 1
        : index === 1
          ? 0.5 + stress * 0.45
          : compiled.vfx.wireframeOpacity;
      part.edges.material.color.set(index === 1 ? "#ffb347" : compiled.vfx.palette.accent);
    }
  }
  compiled.integrity = integrityPercent(stresses);
  return { integrity: compiled.integrity, stresses };
}

export function setPalette(compiled, palette, preset) {
  if (!compiled) return;
  for (const part of compiled.parts) applyVfx(part.material, { ...compiled.vfx, palette }, { preset });
  for (const sprite of compiled.sprites) {
    sprite.material.color?.set(palette.accent);
  }
  for (const part of compiled.parts) part.edges.material.color.set(palette.accent);
  for (const ring of compiled.rings) ring.material.color.set(palette.accent);
}

export const partIds = (blueprint) => (blueprint?.parts || []).map((part) => part.id);

/* Offline demo: multi-ring Arc Core with telemetry callouts. */
export const DEMO_BLUEPRINT = {
  title: "Arc Core",
  scale: 1,
  summary: "A counter-rotating containment gimbal around a pulsed icosahedral core.",
  voiceLine: "Arc Core online.",
  parts: [
    {
      id: "core", name: "Arc Core", role: "core",
      geometry: { type: "icosahedron", params: { radius: 0.85, detail: 1 } },
      position: [0, 0.15, 0], explodeVector: [0, 0, 0],
      animation: { type: "pulse", speed: 1.1 }, telemetry: "core · 42 MW",
    },
    {
      id: "core-shell", name: "Containment Shell", role: "shell",
      geometry: { type: "sphere", params: { radius: 1.25, widthSegments: 28, heightSegments: 18 } },
      position: [0, 0.15, 0], explodeVector: [0, 1.4, 0], telemetry: "shell · stable",
    },
    {
      id: "gimbal-x", name: "Gimbal X", role: "ring",
      geometry: { type: "torus", params: { radius: 1.7, tube: 0.045, radialSegments: 12, tubularSegments: 72 } },
      position: [0, 0.15, 0], rotation: [Math.PI / 2, 0, 0], explodeVector: [0, 0.2, 0],
      animation: { type: "spin", axis: "y", speed: 0.7 }, telemetry: "gimbal x · +0.7",
    },
    {
      id: "gimbal-y", name: "Gimbal Y", role: "ring",
      geometry: { type: "torus", params: { radius: 1.95, tube: 0.035, radialSegments: 12, tubularSegments: 72 } },
      position: [0, 0.15, 0], rotation: [0, 0, Math.PI / 2], explodeVector: [0, -0.2, 0],
      animation: { type: "spin", axis: "y", speed: -0.55 }, telemetry: "gimbal y · −0.55",
    },
    {
      id: "base-ring", name: "Base Ring", role: "hud",
      geometry: { type: "ring", params: { innerRadius: 2.15, outerRadius: 2.3, thetaSegments: 64 } },
      position: [0, -1.35, 0], rotation: [-Math.PI / 2, 0, 0], explodeVector: [0, -0.8, 0],
      telemetry: "base · locked",
    },
    ...[0, 1, 2].map((index) => {
      const angle = (index / 3) * Math.PI * 2;
      return {
        id: `coil-${index + 1}`, name: `Stator Coil ${index + 1}`, role: "conduit",
        geometry: { type: "cylinder", params: { radiusTop: 0.16, radiusBottom: 0.24, height: 1.5, radialSegments: 18 } },
        position: [Math.cos(angle) * 1.15, 0.15, Math.sin(angle) * 1.15],
        explodeVector: [Math.cos(angle) * 1.9, 0.6, Math.sin(angle) * 1.9],
        animation: { type: "bob", speed: 0.8 }, telemetry: `coil ${index + 1} · 12 kV`,
      };
    }),
    ...[[1.9, 1.9], [-1.9, 1.9], [-1.9, -1.9], [1.9, -1.9]].map(([x, z], index) => ({
      id: `strut-${index + 1}`, name: `Outer Strut ${index + 1}`, role: "strut",
      geometry: { type: "box", params: { width: 0.14, height: 3.2, depth: 0.14 } },
      position: [x, -0.15, z], rotation: [0, Math.atan2(x, z), 0],
      explodeVector: [x * 0.8, 0, z * 0.8], telemetry: "strut · 98%",
    })),
    ...[2.5, -2.5].map((x, index) => ({
      id: `emitter-${index + 1}`, name: `Emitter ${index + 1}`, role: "emitter",
      geometry: { type: "cone", params: { radius: 0.26, height: 0.7, radialSegments: 20 } },
      position: [x, 1.1, 0], rotation: [0, 0, x > 0 ? -1.2 : 1.2],
      explodeVector: [x * 1.1, 1.2, 0], animation: { type: "pulse", speed: 1.4 },
      telemetry: "emitter · sync",
    })),
  ],
};
