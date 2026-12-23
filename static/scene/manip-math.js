/* Pure manipulation math shared by the Stark manipulator. No three.js so the
   snapping and scrub curves are unit-testable. */

export const GRID_STEP = 0.1;
export const ANGLE_STEP_DEG = 15;

const clamp = (value, lo, hi) => Math.min(hi, Math.max(lo, value));
const finite = (value, fallback = 0) => (Number.isFinite(value) ? value : fallback);

export function snapTo(value, step = GRID_STEP) {
  const size = Math.abs(finite(step, GRID_STEP));
  if (!size) return finite(value);
  return Math.round(finite(value) / size) * size;
}

export function snapAngle(radians, stepDeg = ANGLE_STEP_DEG) {
  const step = (Math.abs(finite(stepDeg, ANGLE_STEP_DEG)) * Math.PI) / 180;
  if (!step) return finite(radians);
  return Math.round(finite(radians) / step) * step;
}

/* Vertical drag scrubs explode, horizontal drag scrubs slice. `span` pixels
   covers the full 0..1 range; the result is clamped and rounded to 1/1000. */
export function scrubValue(startValue, deltaPx, span = 240) {
  const spanPx = Math.max(1, finite(span, 240));
  const next = finite(startValue) + finite(deltaPx) / spanPx;
  return Math.round(clamp(next, 0, 1) * 1000) / 1000;
}

export function damp(current, target, rate, dt) {
  const step = Math.max(0, finite(dt));
  return finite(current) + (finite(target) - finite(current)) * (1 - Math.exp(-Math.max(0, finite(rate)) * step));
}

export function clampTo(value, lo, hi) {
  return clamp(finite(value), lo, hi);
}

export function palmRoll(landmarks) {
  if (!landmarks?.[8] || !landmarks?.[0]) return 0;
  return Math.atan2(landmarks[8].y - landmarks[0].y, landmarks[8].x - landmarks[0].x);
}

export function angleDelta(from, to) {
  let delta = finite(to) - finite(from);
  while (delta > Math.PI) delta -= Math.PI * 2;
  while (delta < -Math.PI) delta += Math.PI * 2;
  return delta;
}
