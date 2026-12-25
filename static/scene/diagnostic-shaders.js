/* Diagnostic mode definitions and pure stress/telemetry helpers.
   The shader itself lives in hologram.js; this module stays three.js-free so
   Node tests and the HUD can share the exact same numbers. */

export const DIAGNOSTIC_MODES = Object.freeze({
  HOLOGRAM: "HOLOGRAM",
  STRESS_TEST: "STRESS_TEST",
  WIREFRAME_CAD: "WIREFRAME_CAD",
});

export const DIAGNOSTIC_LIST = Object.freeze([
  { id: DIAGNOSTIC_MODES.HOLOGRAM, label: "HOLO", rail: "HOLO" },
  { id: DIAGNOSTIC_MODES.STRESS_TEST, label: "STRESS", rail: "STRESS" },
  { id: DIAGNOSTIC_MODES.WIREFRAME_CAD, label: "CAD", rail: "CAD" },
]);

export const STRESS_COLORS = Object.freeze({
  cool: [0.0, 0.94, 1.0],
  warm: [1.0, 0.7, 0.28],
  hot: [1.0, 0.18, 0.32],
});

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const finite = (v, fallback = 0) => (Number.isFinite(v) ? v : fallback);
const hash = (text) => {
  let h = 2166136261;
  const s = String(text || "");
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return ((h >>> 0) % 1000) / 1000;
};

/* A joint's load is deterministic, but animated: role sets the baseline and a
   stable hash gives each component its own phase. */
export function stressForPart(part, seconds = 0, { active = 0 } = {}) {
  const role = String(part?.role || "shell");
  const base = role === "core" ? 0.48
    : role === "conduit" ? 0.4
      : role === "emitter" ? 0.34
        : role === "strut" ? 0.28
          : role === "ring" ? 0.22
            : role === "hud" ? 0.1 : 0.18;
  const id = part?.id || part?.name || role;
  const phase = hash(id) * Math.PI * 2;
  const speed = 0.7 + hash(id + "-speed") * 1.8;
  const wave = 0.5 + 0.5 * Math.sin(seconds * speed + phase);
  const explode = clamp(finite(active, 0), 0, 1) * 0.16;
  return clamp(base + wave * 0.32 + explode, 0, 1);
}

export function integrityPercent(stresses) {
  const values = Array.isArray(stresses) ? stresses : [];
  if (!values.length) return 100;
  const total = values.reduce((sum, v) => sum + clamp(finite(v), 0, 1), 0);
  return Math.round(clamp(100 - (total / values.length) * 38, 0, 100));
}

export function stressColor(value, out = [0, 0, 0]) {
  const t = clamp(finite(value), 0, 1);
  const from = t < 0.55 ? STRESS_COLORS.cool : STRESS_COLORS.warm;
  const to = t < 0.55 ? STRESS_COLORS.warm : STRESS_COLORS.hot;
  const local = t < 0.55 ? t / 0.55 : (t - 0.55) / 0.45;
  out[0] = from[0] + (to[0] - from[0]) * local;
  out[1] = from[1] + (to[1] - from[1]) * local;
  out[2] = from[2] + (to[2] - from[2]) * local;
  return out;
}

/* Bounding-box calipers in scene units, ready for the HUD to project. */
export function caliperPoints(bounds) {
  if (!bounds) return null;
  const min = bounds.min || bounds[0];
  const max = bounds.max || bounds[1];
  if (!min || !max) return null;
  const pad = 0.08;
  return {
    min: [finite(min.x, 0) - pad, finite(min.y, 0) - pad, finite(min.z, 0) - pad],
    max: [finite(max.x, 0) + pad, finite(max.y, 0) + pad, finite(max.z, 0) + pad],
    size: [
      Math.max(0, finite(max.x) - finite(min.x)),
      Math.max(0, finite(max.y) - finite(min.y)),
      Math.max(0, finite(max.z) - finite(min.z)),
    ],
  };
}

export function nextDiagnosticMode(current, direction = 1) {
  const index = DIAGNOSTIC_LIST.findIndex((mode) => mode.id === current);
  const next = (index + (direction >= 0 ? 1 : -1) + DIAGNOSTIC_LIST.length) % DIAGNOSTIC_LIST.length;
  return DIAGNOSTIC_LIST[next].id;
}
