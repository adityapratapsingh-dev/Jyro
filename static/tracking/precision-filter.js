/* Precision hand-tracking math: One Euro filters, palm-normalised gesture
   features, a deterministic hysteresis + majority-vote state machine and a
   60 fps pose interpolator. No three.js, no DOM: node --test imports this. */

export const LANDMARK_COUNT = 21;

export const GESTURES = Object.freeze({
  IDLE: "IDLE",
  POINT: "POINT",
  PINCH_GRAB: "PINCH_GRAB",
  OPEN_PALM: "OPEN_PALM",
  FIST: "FIST",
  TWO_FINGER_LOCK: "TWO_FINGER_LOCK",
});

export const DEFAULT_ONE_EURO = Object.freeze({
  minCutoff: 1.2,
  beta: 0.012,
  dCutoff: 1.0,
});

export const DEFAULT_GESTURE = Object.freeze({
  pinchEngage: 0.26,
  pinchRelease: 0.40,
  fingerEngage: 0.78,
  fingerRelease: 0.62,
  pinchReach: 0.55,
  openPalmFingers: 4,
  fistFingers: 1,
  voteFrames: 5,
});

const clamp = (value, lo, hi) => Math.min(hi, Math.max(lo, value));
const finite = (value, fallback = 0) => (Number.isFinite(value) ? value : fallback);

/* Alpha for a first-order low pass at `cutoff` Hz over `dt` seconds. */
export function smoothingAlpha(cutoff, dt) {
  const hz = Math.max(0.001, finite(cutoff, 1));
  const step = Math.max(1e-3, finite(dt, 1 / 60));
  const tau = 1 / (2 * Math.PI * hz);
  return 1 / (1 + tau / step);
}

/* One Euro: a low-pass whose cutoff rises with the signal's own speed, so a
   still hand is heavily smoothed and a fast sweep keeps its latency. */
export class OneEuroFilter {
  /** @param {{ minCutoff?: number, beta?: number, dCutoff?: number }} [options] */
  constructor(options = {}) {
    const { minCutoff, beta, dCutoff } = options;
    const defaults = DEFAULT_ONE_EURO;
    this.minCutoff = Math.max(0.001, finite(minCutoff, defaults.minCutoff));
    this.beta = Math.max(0, finite(beta, defaults.beta));
    this.dCutoff = Math.max(0.001, finite(dCutoff, defaults.dCutoff));
    this.reset();
  }

  reset() {
    this.initialised = false;
    this.value = 0;
    this.derivative = 0;
    return this;
  }

  filter(value, dt) {
    const next = finite(value, this.value);
    if (!this.initialised) {
      this.initialised = true;
      this.value = next;
      this.derivative = 0;
      return next;
    }
    const step = clamp(finite(dt, 1 / 60), 1e-3, 0.25);
    const rawDerivative = (next - this.value) / step;
    const dAlpha = smoothingAlpha(this.dCutoff, step);
    this.derivative = dAlpha * rawDerivative + (1 - dAlpha) * this.derivative;
    const cutoff = this.minCutoff + this.beta * Math.abs(this.derivative);
    const alpha = smoothingAlpha(cutoff, step);
    this.value = alpha * next + (1 - alpha) * this.value;
    return this.value;
  }
}

/* One filter per landmark axis, written into a reusable pose so a 60 fps loop
   never allocates. */
export function createLandmarkFilter(options = {}) {
  const filters = Array.from({ length: LANDMARK_COUNT }, () => [
    new OneEuroFilter(options),
    new OneEuroFilter(options),
    new OneEuroFilter(options),
  ]);
  const pose = Array.from({ length: LANDMARK_COUNT }, () => ({ x: 0, y: 0, z: 0 }));
  let lastTime = 0;

  function reset(landmarks) {
    lastTime = 0;
    for (let i = 0; i < LANDMARK_COUNT; i += 1) {
      for (let axis = 0; axis < 3; axis += 1) filters[i][axis].reset();
      const point = landmarks?.[i];
      if (point) {
        pose[i].x = finite(point.x);
        pose[i].y = finite(point.y);
        pose[i].z = finite(point.z);
      } else {
        pose[i].x = pose[i].y = pose[i].z = 0;
      }
    }
    return pose;
  }

  function filter(landmarks, timestampMs) {
    const now = finite(timestampMs, 0);
    const dt = lastTime > 0 && now > lastTime ? (now - lastTime) / 1000 : 1 / 60;
    lastTime = now || lastTime;
    for (let i = 0; i < LANDMARK_COUNT; i += 1) {
      const point = landmarks?.[i];
      pose[i].x = filters[i][0].filter(point?.x, dt);
      pose[i].y = filters[i][1].filter(point?.y, dt);
      pose[i].z = filters[i][2].filter(point?.z, dt);
    }
    return pose;
  }

  return { filter, reset, pose };
}

export function distance(a, b) {
  if (!a || !b) return 0;
  return Math.hypot(
    (finite(a.x) - finite(b.x)),
    (finite(a.y) - finite(b.y)),
    (finite(a.z) - finite(b.z))
  );
}

/* Palm length from wrist to middle-finger MCP. Every gesture distance is
   divided by it, so moving toward or away from the camera does not change the
   thresholds. */
export function palmScale(landmarks) {
  return Math.max(distance(landmarks?.[0], landmarks?.[9]), 0.01);
}

const FINGER_TIPS = [4, 8, 12, 16, 20];
const FINGER_PIPS = [3, 6, 10, 14, 18];

export function createFeatureBuffer() {
  return { palm: 0.01, extension: [0, 0, 0, 0, 0], pinch: { index: 9, middle: 9, ring: 9, pinky: 9 } };
}

/* Fills a reusable buffer: the 60 fps path calls this every frame and must not
   allocate. The state machine owns all hysteresis. */
export function handFeaturesInto(landmarks, out) {
  const lm = landmarks || [];
  const palm = palmScale(lm);
  out.palm = palm;
  out.extension[0] = distance(lm[4], lm[5]) / palm;
  for (let i = 1; i < 5; i += 1) {
    const tip = distance(lm[FINGER_TIPS[i]], lm[0]);
    const pip = distance(lm[FINGER_PIPS[i]], lm[0]);
    out.extension[i] = tip / Math.max(pip, 1e-4);
  }
  out.pinch.index = distance(lm[8], lm[4]) / palm;
  out.pinch.middle = distance(lm[12], lm[4]) / palm;
  out.pinch.ring = distance(lm[16], lm[4]) / palm;
  out.pinch.pinky = distance(lm[20], lm[4]) / palm;
  return out;
}

export function handFeatures(landmarks) {
  return handFeaturesInto(landmarks, createFeatureBuffer());
}

/* Deterministic per-hand gesture machine. Raw poses are debounced by a
   5-frame majority vote; pinch and finger extension use engage/release
   thresholds so a hand on the boundary cannot flicker. */
export class GestureStateMachine {
  constructor(options = {}) {
    this.options = { ...DEFAULT_GESTURE, ...options };
    this.voteFrames = Math.max(1, Math.round(this.options.voteFrames));
    this.history = new Array(this.voteFrames).fill(GESTURES.IDLE);
    this.cursor = 0;
    this.filled = 0;
    /** @type {string} */
    this.gesture = GESTURES.IDLE;
    this.pinching = false;
    this.extended = [false, false, false, false, false];
    this.features = createFeatureBuffer();
    this.counts = Object.create(null);
    this.pinch = 9;
    this.stableFrames = 0;
  }

  reset() {
    this.history.fill(GESTURES.IDLE);
    this.cursor = 0;
    this.filled = 0;
    this.gesture = GESTURES.IDLE;
    this.pinching = false;
    this.extended = [false, false, false, false, false];
    this.stableFrames = 0;
    return this;
  }

  update(landmarks) {
    const features = handFeaturesInto(landmarks, this.features);
    this.pinch = features.pinch.index;
    const { fingerEngage, fingerRelease, pinchEngage, pinchRelease, pinchReach } = this.options;

    for (let i = 0; i < 5; i += 1) {
      if (this.extended[i]) this.extended[i] = features.extension[i] >= fingerRelease;
      else this.extended[i] = features.extension[i] > fingerEngage;
    }
    const indexReach = features.extension[1];
    const indexUp = this.extended[1] || indexReach >= pinchReach;
    if (indexUp && features.pinch.index <= pinchEngage) this.pinching = true;
    else if (!indexUp || features.pinch.index >= pinchRelease) this.pinching = false;

    let open = 0;
    for (let i = 0; i < 5; i += 1) if (this.extended[i]) open += 1;
    /** @type {string} */
    let raw = GESTURES.IDLE;
    if (this.pinching) raw = GESTURES.PINCH_GRAB;
    else if (this.extended[1] && this.extended[2] && !this.extended[3] && !this.extended[4]) {
      raw = GESTURES.TWO_FINGER_LOCK;
    } else if (this.extended[1] && !this.extended[2] && !this.extended[3] && !this.extended[4]) {
      raw = GESTURES.POINT;
    } else if (open >= this.options.openPalmFingers) raw = GESTURES.OPEN_PALM;
    else if (open <= this.options.fistFingers) raw = GESTURES.FIST;

    this.history[this.cursor] = raw;
    this.cursor = (this.cursor + 1) % this.voteFrames;
    this.filled = Math.min(this.voteFrames, this.filled + 1);
    const voted = this._majority(raw);
    if (voted === this.gesture) this.stableFrames += 1;
    else {
      this.gesture = voted;
      this.stableFrames = 0;
    }
    return this.gesture;
  }

  _majority(fallback) {
    const states = [GESTURES.IDLE, GESTURES.POINT, GESTURES.PINCH_GRAB,
      GESTURES.OPEN_PALM, GESTURES.FIST, GESTURES.TWO_FINGER_LOCK];
    for (let i = 0; i < states.length; i += 1) this.counts[states[i]] = 0;
    for (let i = 0; i < this.filled; i += 1) this.counts[this.history[i]] += 1;
    let best = fallback;
    let bestCount = 0;
    for (let i = 0; i < states.length; i += 1) {
      const state = states[i];
      const count = this.counts[state];
      if (count > bestCount || (count === bestCount && state === this.gesture)) {
        best = state;
        bestCount = count;
      }
    }
    return bestCount * 2 > this.voteFrames ? best : this.gesture;
  }
}

function createPose() {
  return Array.from({ length: LANDMARK_COUNT }, () => ({ x: 0, y: 0, z: 0 }));
}

/* Turns two 30 Hz filtered poses into a 60 fps pose. Between samples the
   motion is extrapolated along the last velocity, then relaxed onto the newest
   sample so a direction change never overshoots for long. */
export function createPoseInterpolator({ maxExtrapolationMs = 55 } = {}) {
  const previous = createPose();
  const latest = createPose();
  const output = createPose();
  let hasPrevious = false;
  let hasLatest = false;
  let previousAt = 0;
  let latestAt = 0;

  function push(landmarks, timestampMs) {
    if (!landmarks) return output;
    const now = finite(timestampMs, 0);
    if (hasLatest) {
      for (let i = 0; i < LANDMARK_COUNT; i += 1) {
        previous[i].x = latest[i].x;
        previous[i].y = latest[i].y;
        previous[i].z = latest[i].z;
      }
      previousAt = latestAt;
      hasPrevious = true;
    }
    for (let i = 0; i < LANDMARK_COUNT; i += 1) {
      const point = landmarks[i];
      latest[i].x = finite(point?.x);
      latest[i].y = finite(point?.y);
      latest[i].z = finite(point?.z);
    }
    latestAt = now;
    hasLatest = true;
    return output;
  }

  function sample(timestampMs) {
    if (!hasLatest) return null;
    const now = finite(timestampMs, latestAt);
    if (!hasPrevious) {
      copy(latest, output);
      return output;
    }
    const span = Math.max(1, latestAt - previousAt);
    if (now <= latestAt) {
      const alpha = clamp((now - previousAt) / span, 0, 1);
      for (let i = 0; i < LANDMARK_COUNT; i += 1) {
        output[i].x = previous[i].x + (latest[i].x - previous[i].x) * alpha;
        output[i].y = previous[i].y + (latest[i].y - previous[i].y) * alpha;
        output[i].z = previous[i].z + (latest[i].z - previous[i].z) * alpha;
      }
      return output;
    }
    const overshoot = clamp(now - latestAt, 0, maxExtrapolationMs);
    const fade = 1 - overshoot / Math.max(1, maxExtrapolationMs);
    const decay = fade > 0 ? fade * Math.exp(-overshoot / Math.max(1, maxExtrapolationMs * 0.5)) : 0;
    for (let i = 0; i < LANDMARK_COUNT; i += 1) {
      output[i].x = latest[i].x + (latest[i].x - previous[i].x) * (overshoot / span) * decay;
      output[i].y = latest[i].y + (latest[i].y - previous[i].y) * (overshoot / span) * decay;
      output[i].z = latest[i].z + (latest[i].z - previous[i].z) * (overshoot / span) * decay;
    }
    return output;
  }

  function reset() {
    hasPrevious = false;
    hasLatest = false;
    previousAt = latestAt = 0;
  }

  return { push, sample, reset };
}

function copy(from, to) {
  for (let i = 0; i < LANDMARK_COUNT; i += 1) {
    to[i].x = from[i].x;
    to[i].y = from[i].y;
    to[i].z = from[i].z;
  }
}
