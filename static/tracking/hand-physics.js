/* Six-DoF hand physics shared by the MediaPipe loop and the Stark manipulator.
   Pure math only: no three.js and no DOM, so node --test exercises the same
   code the 60 fps browser path runs. Coordinates are arbitrary right-handed
   3-vectors; callers pass either screen landmarks or metric world landmarks. */

export const HAND_JOINTS = Object.freeze({
  wrist: 0,
  indexMcp: 5,
  pinkyMcp: 17,
  thumbTip: 4,
  indexTip: 8,
});

export const FINGER_CHAINS = Object.freeze({
  thumb: [1, 2, 3, 4],
  index: [5, 6, 7, 8],
  middle: [9, 10, 11, 12],
  ring: [13, 14, 15, 16],
  pinky: [17, 18, 19, 20],
});

const TINY = 1e-6;
const finite = (value, fallback = 0) => (Number.isFinite(value) ? value : fallback);

export function pointOf(landmark, fallback = [0, 0, 0]) {
  if (Array.isArray(landmark)) return [finite(landmark[0]), finite(landmark[1]), finite(landmark[2])];
  if (!landmark) return fallback.slice();
  return [finite(landmark.x), finite(landmark.y), finite(landmark.z)];
}

const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const length = (a) => Math.hypot(a[0], a[1], a[2]);
const normalize = (a, fallback = [1, 0, 0]) => {
  const len = length(a);
  return len > TINY ? [a[0] / len, a[1] / len, a[2] / len] : fallback.slice();
};
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/* Stable orthonormal frame:
   y = wrist -> index MCP (finger direction)
   z = palm normal
   x = y x z (pinky side)
   The second cross product re-orthogonalises a noisy pinky MCP. */
export function handBasis(landmarks) {
  const wrist = pointOf(landmarks?.[HAND_JOINTS.wrist]);
  const index = pointOf(landmarks?.[HAND_JOINTS.indexMcp]);
  const pinky = pointOf(landmarks?.[HAND_JOINTS.pinkyMcp]);
  const yAxis = normalize(sub(index, wrist), [0, 1, 0]);
  const side = normalize(sub(pinky, wrist), [1, 0, 0]);
  let zAxis = cross(yAxis, side);
  if (length(zAxis) < TINY) zAxis = cross(yAxis, [1, 0, 0]);
  zAxis = normalize(zAxis, [0, 0, 1]);
  const xAxis = normalize(cross(yAxis, zAxis), [1, 0, 0]);
  return { xAxis, yAxis, zAxis, valid: length(sub(index, wrist)) > TINY };
}

/* Column-major 4x4 basis, matching THREE.Matrix4.saveBasis(). */
export function basisMatrix(basis) {
  const x = basis?.xAxis || [1, 0, 0];
  const y = basis?.yAxis || [0, 1, 0];
  const z = basis?.zAxis || [0, 0, 1];
  return [
    x[0], x[1], x[2], 0,
    y[0], y[1], y[2], 0,
    z[0], z[1], z[2], 0,
    0, 0, 0, 1,
  ];
}

export function handWorldMatrix(basis, position = [0, 0, 0]) {
  const m = basisMatrix(basis);
  m[12] = finite(position[0]);
  m[13] = finite(position[1]);
  m[14] = finite(position[2]);
  return m;
}

export function multiplyMat4(a, b) {
  const out = new Array(16).fill(0);
  for (let col = 0; col < 4; col += 1) {
    for (let row = 0; row < 4; row += 1) {
      let sum = 0;
      for (let k = 0; k < 4; k += 1) sum += a[k * 4 + row] * b[col * 4 + k];
      out[col * 4 + row] = sum;
    }
  }
  return out;
}

/* General 4x4 inverse (cofactor expansion). Used once at pinch capture. */
export function invertMat4(m) {
  const out = new Array(16).fill(0);
  out[0] = m[5] * m[10] * m[15] - m[5] * m[11] * m[14] - m[9] * m[6] * m[15] + m[9] * m[7] * m[14] + m[13] * m[6] * m[11] - m[13] * m[7] * m[10];
  out[4] = -m[4] * m[10] * m[15] + m[4] * m[11] * m[14] + m[8] * m[6] * m[15] - m[8] * m[7] * m[14] - m[12] * m[6] * m[11] + m[12] * m[7] * m[10];
  out[8] = m[4] * m[9] * m[15] - m[4] * m[11] * m[13] - m[8] * m[5] * m[15] + m[8] * m[7] * m[13] + m[12] * m[5] * m[11] - m[12] * m[7] * m[9];
  out[12] = -m[4] * m[9] * m[14] + m[4] * m[10] * m[13] + m[8] * m[5] * m[14] - m[8] * m[6] * m[13] - m[12] * m[5] * m[10] + m[12] * m[6] * m[9];
  out[1] = -m[1] * m[10] * m[15] + m[1] * m[11] * m[14] + m[9] * m[2] * m[15] - m[9] * m[3] * m[14] - m[13] * m[2] * m[11] + m[13] * m[3] * m[10];
  out[5] = m[0] * m[10] * m[15] - m[0] * m[11] * m[14] - m[8] * m[2] * m[15] + m[8] * m[3] * m[14] + m[12] * m[2] * m[11] - m[12] * m[3] * m[10];
  out[9] = -m[0] * m[9] * m[15] + m[0] * m[11] * m[13] + m[8] * m[1] * m[15] - m[8] * m[3] * m[13] - m[12] * m[1] * m[11] + m[12] * m[3] * m[9];
  out[13] = m[0] * m[9] * m[14] - m[0] * m[10] * m[13] - m[8] * m[1] * m[14] + m[8] * m[2] * m[13] + m[12] * m[1] * m[10] - m[12] * m[2] * m[9];
  out[2] = m[1] * m[6] * m[15] - m[1] * m[7] * m[14] - m[5] * m[2] * m[15] + m[5] * m[3] * m[14] + m[13] * m[2] * m[7] - m[13] * m[3] * m[6];
  out[6] = -m[0] * m[6] * m[15] + m[0] * m[7] * m[14] + m[4] * m[2] * m[15] - m[4] * m[3] * m[14] - m[12] * m[2] * m[7] + m[12] * m[3] * m[6];
  out[10] = m[0] * m[5] * m[15] - m[0] * m[7] * m[13] - m[4] * m[1] * m[15] + m[4] * m[3] * m[13] + m[12] * m[1] * m[7] - m[12] * m[3] * m[5];
  out[14] = -m[0] * m[5] * m[14] + m[0] * m[6] * m[13] + m[4] * m[1] * m[14] - m[4] * m[2] * m[13] - m[12] * m[1] * m[6] + m[12] * m[2] * m[5];
  out[3] = -m[1] * m[6] * m[11] + m[1] * m[7] * m[10] + m[5] * m[2] * m[11] - m[5] * m[3] * m[10] - m[9] * m[2] * m[7] + m[9] * m[3] * m[6];
  out[7] = m[0] * m[6] * m[11] - m[0] * m[7] * m[10] - m[4] * m[2] * m[11] + m[4] * m[3] * m[10] + m[8] * m[2] * m[7] - m[8] * m[3] * m[6];
  out[11] = -m[0] * m[5] * m[11] + m[0] * m[7] * m[9] + m[4] * m[1] * m[11] - m[4] * m[3] * m[9] - m[8] * m[1] * m[7] + m[8] * m[3] * m[5];
  out[15] = m[0] * m[5] * m[10] - m[0] * m[6] * m[9] - m[4] * m[1] * m[10] + m[4] * m[2] * m[9] + m[8] * m[1] * m[6] - m[8] * m[2] * m[5];
  const det = m[0] * out[0] + m[1] * out[4] + m[2] * out[8] + m[3] * out[12];
  if (Math.abs(det) < 1e-9) return null;
  const inverse = out.map((value) => value / det);
  return inverse;
}

/* Capture: grabOffset = inverse(fingerWorld) * partWorld.
   Follow: partWorld = fingerWorld * grabOffset. */
export function grabOffsetMatrix(fingerMatrix, partMatrix) {
  const inverse = invertMat4(fingerMatrix);
  return inverse ? multiplyMat4(inverse, partMatrix) : null;
}

export function applyGrabOffset(fingerMatrix, offsetMatrix) {
  return multiplyMat4(fingerMatrix, offsetMatrix);
}

export function transformPoint(matrix, point = [0, 0, 0]) {
  if (!matrix) return [0, 0, 0];
  const x = finite(point[0]);
  const y = finite(point[1]);
  const z = finite(point[2]);
  const w = matrix[3] * x + matrix[7] * y + matrix[11] * z + matrix[15] || 1;
  return [
    (matrix[0] * x + matrix[4] * y + matrix[8] * z + matrix[12]) / w,
    (matrix[1] * x + matrix[5] * y + matrix[9] * z + matrix[13]) / w,
    (matrix[2] * x + matrix[6] * y + matrix[10] * z + matrix[14]) / w,
  ];
}

/* True phalanx curl, not wrist distance: each joint angle is the angle between
   two consecutive bone vectors. The sum is normalised to 0..1. */
export function fingerCurlAngles(landmarks) {
  const out = { thumb: 0, index: 0, middle: 0, ring: 0, pinky: 0, grab: 0 };
  if (!landmarks) return out;
  const values = [];
  for (const [name, chain] of Object.entries(FINGER_CHAINS)) {
    let sum = 0;
    let joints = 0;
    for (let i = 1; i < chain.length - 1; i += 1) {
      const a = pointOf(landmarks[chain[i - 1]]);
      const b = pointOf(landmarks[chain[i]]);
      const c = pointOf(landmarks[chain[i + 1]]);
      const ab = normalize(sub(b, a), [0, 1, 0]);
      const bc = normalize(sub(c, b), [0, 1, 0]);
      sum += Math.acos(clamp(dot(ab, bc), -1, 1));
      joints += 1;
    }
    const value = joints ? clamp(sum / (Math.PI * joints), 0, 1) : 0;
    out[name] = value;
    values.push(value);
  }
  out.grab = clamp(values.reduce((total, value) => total + value, 0) / Math.max(1, values.length), 0, 1);
  return out;
}

/* Per-hand pinch latch with the requested 0.25 engage / 0.39 release band. */
export class PinchLatch {
  constructor({ engage = 0.25, release = 0.39, graceMs = 150 } = {}) {
    this.engage = Math.max(0, finite(engage, 0.25));
    this.release = Math.max(this.engage + 0.001, finite(release, 0.39));
    this.graceMs = Math.max(0, finite(graceMs, 150));
    this.locked = false;
    this.lastSeenAt = 0;
    this.lastDistance = 9;
  }

  update(distance, now = 0) {
    this.lastDistance = finite(distance, 9);
    this.lastSeenAt = finite(now, 0);
    if (!this.locked && this.lastDistance <= this.engage) this.locked = true;
    else if (this.locked && this.lastDistance >= this.release) this.locked = false;
    return this.locked;
  }

  hold(now = 0) {
    return this.locked || (this.lastSeenAt > 0 && now - this.lastSeenAt <= this.graceMs);
  }

  reset() {
    this.locked = false;
    this.lastSeenAt = 0;
    this.lastDistance = 9;
  }
}

/* A held part survives a short tracking dropout instead of snapping home. */
export class OcclusionGrace {
  constructor(graceMs = 150) {
    this.graceMs = Math.max(0, finite(graceMs, 150));
    this.lastSeenAt = 0;
  }

  mark(now = 0) {
    this.lastSeenAt = finite(now, 0);
  }

  remaining(now = 0) {
    if (!this.lastSeenAt) return 0;
    return Math.max(0, this.graceMs - (finite(now, 0) - this.lastSeenAt));
  }

  visible(now = 0) {
    return this.remaining(now) > 0;
  }

  expired(now = 0) {
    return this.lastSeenAt > 0 && this.remaining(now) <= 0;
  }

  reset() {
    this.lastSeenAt = 0;
  }
}
