import test from "node:test";
import assert from "node:assert/strict";

import {
  OneEuroFilter, smoothingAlpha, createLandmarkFilter, palmScale, handFeatures,
  GestureStateMachine, GESTURES, createPoseInterpolator, LANDMARK_COUNT,
} from "../static/tracking/precision-filter.js";

function makeHand({ fingers = [false, false, false, false, false], pinch = 1, scale = 1 } = {}) {
  const lm = Array.from({ length: LANDMARK_COUNT }, () => ({ x: 0, y: 0, z: 0 }));
  const put = (i, x, y, z = 0) => {
    lm[i] = { x: x * scale, y: y * scale, z: z * scale };
  };
  put(0, 0, 0);
  put(9, 0, 1);
  put(5, 0.2, 0.9);
  put(6, 0.25, 1.3);
  put(10, 0, 1.4);
  put(13, -0.2, 0.9);
  put(14, -0.25, 1.3);
  put(17, -0.4, 0.8);
  put(18, -0.45, 1.15);
  put(2, 0.1, 0.3);
  put(3, 0.3, 0.45);

  const tips = [
    [8, [0.3, 2.0], [0.3, 0.6]],
    [12, [0.0, 2.1], [0.0, 0.65]],
    [16, [-0.3, 1.95], [-0.3, 0.6]],
    [20, [-0.5, 1.7], [-0.5, 0.55]],
  ];
  tips.forEach(([tip, open, closed], i) => {
    const point = fingers[i + 1] ? open : closed;
    put(tip, point[0], point[1]);
  });

  if (pinch < 1) {
    put(4, lm[8].x / scale + pinch, lm[8].y / scale);
  } else if (fingers[0]) {
    put(4, -0.7, 0.9);
  } else {
    put(4, 0.1, 0.3);
  }
  return lm;
}

const POINT = makeHand({ fingers: [false, true, false, false, false] });
const OPEN = makeHand({ fingers: [true, true, true, true, true] });
const FIST = makeHand({ fingers: [false, false, false, false, false] });
const TWO = makeHand({ fingers: [false, true, true, false, false] });
const PINCH = makeHand({ fingers: [true, true, false, false, false], pinch: 0.2 });

function settle(machine, landmarks, frames = 6) {
  for (let i = 0; i < frames; i += 1) machine.update(landmarks);
  return machine.gesture;
}

test("smoothingAlpha: rises with cutoff and falls with a longer step", () => {
  const slow = smoothingAlpha(1, 1 / 60);
  const fast = smoothingAlpha(10, 1 / 60);
  assert.ok(slow > 0 && slow < fast && fast <= 1);
  assert.ok(smoothingAlpha(5, 1 / 30) > smoothingAlpha(5, 1 / 60));
  assert.ok(smoothingAlpha(Number.NaN, Number.NaN) > 0);
});

test("OneEuroFilter: converges on a still value and removes jitter", () => {
  const filter = new OneEuroFilter({ minCutoff: 1.2, beta: 0.01, dCutoff: 1 });
  let value = 0;
  for (let i = 0; i < 240; i += 1) value = filter.filter(2.5, 1 / 60);
  assert.ok(Math.abs(value - 2.5) < 0.002, `did not converge: ${value}`);

  const noisy = new OneEuroFilter({ minCutoff: 1.2, beta: 0.01 });
  let spread = 0;
  let outputSpread = 0;
  for (let i = 0; i < 300; i += 1) {
    const target = 0.5 + (i % 2 ? 0.02 : -0.02);
    spread += Math.abs(0.5 - target);
    const out = noisy.filter(target, 1 / 60);
    outputSpread += Math.abs(0.5 - out);
  }
  assert.ok(outputSpread < spread * 0.2, `jitter not suppressed: ${outputSpread} vs ${spread}`);
});

test("OneEuroFilter: beta keeps fast motion low-latency", () => {
  const calm = new OneEuroFilter({ minCutoff: 1.2, beta: 0 });
  const fast = new OneEuroFilter({ minCutoff: 1.2, beta: 0.08 });
  let calmOut = 0;
  let fastOut = 0;
  for (let i = 0; i < 30; i += 1) {
    calmOut = calm.filter(0, 1 / 60);
    fastOut = fast.filter(0, 1 / 60);
  }
  for (let i = 0; i < 4; i += 1) {
    calmOut = calm.filter(1, 1 / 60);
    fastOut = fast.filter(1, 1 / 60);
  }
  assert.ok(fastOut > calmOut, `beta should track faster: ${fastOut} vs ${calmOut}`);
  assert.ok(calmOut < 0.5, "the calm filter should still smooth the step");
});

test("createLandmarkFilter: all 21 landmarks are filtered into a reusable pose", () => {
  const filter = createLandmarkFilter();
  const first = filter.filter(POINT, 0);
  assert.equal(first.length, LANDMARK_COUNT);
  for (let i = 0; i < LANDMARK_COUNT; i += 1) {
    assert.ok(Number.isFinite(first[i].x) && Number.isFinite(first[i].y));
  }
  const same = filter.filter(POINT, 1000 / 30);
  assert.equal(same, first, "the pose object is reused (no per-frame allocation)");
  filter.reset(POINT);
  assert.deepEqual(filter.pose[0], { x: 0, y: 0, z: 0 });
});

test("palm-normalised features do not change with camera distance", () => {
  for (const scale of [0.4, 1, 2.2]) {
    const features = handFeatures(makeHand({
      fingers: [true, true, false, false, false], pinch: 0.18, scale,
    }));
    assert.ok(Math.abs(features.palm - scale) < 1e-9);
    assert.ok(Math.abs(features.pinch.index - 0.18) < 1e-6, `pinch ${features.pinch.index}`);
    assert.ok(features.extension[1] > 1.2, `index ${features.extension[1]}`);
  }
});

test("GestureStateMachine: recognises the six requested states", () => {
  const cases = [
    [POINT, GESTURES.POINT],
    [PINCH, GESTURES.PINCH_GRAB],
    [OPEN, GESTURES.OPEN_PALM],
    [FIST, GESTURES.FIST],
    [TWO, GESTURES.TWO_FINGER_LOCK],
  ];
  for (const [hand, expected] of cases) {
    const machine = new GestureStateMachine();
    assert.equal(settle(machine, hand), expected);
  }
  const idle = new GestureStateMachine();
  assert.equal(settle(idle, makeHand({ fingers: [false, true, false, true, false] })), GESTURES.IDLE);
});

test("GestureStateMachine: reuses its feature buffer on every frame", () => {
  const machine = new GestureStateMachine();
  const features = machine.features;
  const extension = features.extension;
  settle(machine, OPEN);
  assert.equal(machine.features, features);
  assert.equal(machine.features.extension, extension);
});

test("GestureStateMachine: pinch hysteresis holds between engage and release", () => {
  const machine = new GestureStateMachine();
  const loose = makeHand({ fingers: [true, true, false, false, false], pinch: 0.34 });
  settle(machine, loose);
  assert.equal(machine.pinching, false, "0.34 is above the engage threshold");
  assert.notEqual(machine.gesture, GESTURES.PINCH_GRAB);

  settle(machine, PINCH);
  assert.equal(machine.pinching, true);
  assert.equal(machine.gesture, GESTURES.PINCH_GRAB);

  settle(machine, loose, 2);
  assert.equal(machine.pinching, true, "0.34 is inside the hysteresis band");
  assert.equal(machine.gesture, GESTURES.PINCH_GRAB);

  const released = makeHand({ fingers: [true, true, false, false, false], pinch: 0.46 });
  settle(machine, released);
  assert.equal(machine.pinching, false);
  assert.notEqual(machine.gesture, GESTURES.PINCH_GRAB);
});

test("GestureStateMachine: 5-frame majority removes one-frame spikes", () => {
  const machine = new GestureStateMachine();
  assert.equal(settle(machine, POINT), GESTURES.POINT);
  machine.update(OPEN);
  for (let i = 0; i < 4; i += 1) machine.update(POINT);
  assert.equal(machine.gesture, GESTURES.POINT, "a single spike must not flip the state");
  for (let i = 0; i < 5; i += 1) machine.update(OPEN);
  assert.equal(machine.gesture, GESTURES.OPEN_PALM);
});

test("GestureStateMachine: a closed fist cannot read as a pinch", () => {
  const machine = new GestureStateMachine();
  assert.equal(settle(machine, FIST), GESTURES.FIST);
  assert.equal(machine.pinching, false);
});

test("createPoseInterpolator: interpolates between samples and extrapolates briefly", () => {
  const interp = createPoseInterpolator({ maxExtrapolationMs: 60 });
  const a = POINT.map((p) => ({ ...p }));
  const b = POINT.map((p) => ({ ...p, x: p.x + 1 }));
  interp.push(a, 0);
  interp.push(b, 100);

  const mid = interp.sample(50);
  assert.ok(Math.abs(mid[0].x - 0.5) < 1e-9, `mid was ${mid[0].x}`);
  assert.ok(Math.abs(interp.sample(100)[0].x - 1) < 1e-9);

  const ahead = interp.sample(125);
  assert.ok(ahead[0].x > 1, "extrapolates past the newest sample");
  assert.ok(ahead[0].x < 1.4, "clamped near the velocity estimate");

  const settled = interp.sample(5000);
  assert.ok(Math.abs(settled[0].x - 1) < 1e-6, "relaxes onto the newest sample");
  assert.equal(interp.sample(5000), settled, "output pose is reused");
});
