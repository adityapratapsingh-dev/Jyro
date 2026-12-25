import test from "node:test";
import assert from "node:assert/strict";

import {
  OneEuroFilter, GestureStateMachine, GESTURES,
  KineticInertia, Spring, Spring3D, TossDetector, BimanualExplode,
} from "../static/tracking/stark-engine.js";

const hand = (x, y) => ({ x, y });

test("OneEuroFilter accepts a tunable precision profile", () => {
  const slow = new OneEuroFilter({ minCutoff: 0.6, beta: 0.0 });
  const fast = new OneEuroFilter({ minCutoff: 3.0, beta: 0.1 });
  let a = 0;
  let b = 0;
  slow.filter(0, 1 / 60);
  fast.filter(0, 1 / 60);
  for (let i = 0; i < 4; i += 1) {
    a = slow.filter(1, 1 / 60);
    b = fast.filter(1, 1 / 60);
  }
  assert.ok(b > a, "a higher cutoff should follow a step faster");
  assert.ok(a > 0 && b <= 1);
});

function pointHand() {
  const lm = Array.from({ length: 21 }, () => ({ x: 0, y: 0, z: 0 }));
  const put = (i, x, y) => { lm[i] = { x, y, z: 0 }; };
  put(0, 0, 0); put(9, 0, 1); put(5, 0.2, 0.9); put(6, 0.25, 1.3);
  put(10, 0, 1.4); put(13, -0.2, 0.9); put(14, -0.25, 1.3); put(17, -0.4, 0.8); put(18, -0.45, 1.15);
  put(2, 0.1, 0.3); put(3, 0.3, 0.45); put(4, 0.1, 0.3);
  put(8, 0.3, 2.0); put(12, 0, 0.65); put(16, -0.3, 0.6); put(20, -0.5, 0.55);
  return lm;
}

test("GestureStateMachine holds a decision for a few frames (hysteresis)", () => {
  const machine = new GestureStateMachine({ voteFrames: 5 });
  const point = pointHand();
  for (let i = 0; i < 6; i += 1) machine.update(point);
  assert.equal(machine.gesture, GESTURES.POINT);
});

test("KineticInertia keeps a flick moving then settles to zero", () => {
  const inertia = new KineticInertia({ damping: 4, minVelocity: 0.03 });
  inertia.push(0.5, 1 / 60);
  const start = inertia.value;
  let moved = start;
  for (let i = 0; i < 120; i += 1) moved = inertia.step(1 / 60);
  assert.ok(moved > start, "the flick should continue past the hand");
  assert.equal(inertia.active, false);
});

test("Spring overshoots slightly and converges on the target", () => {
  const spring = new Spring({ stiffness: 120, dampingRatio: 0.82 });
  spring.set(0);
  let peak = 0;
  let value = 0;
  for (let i = 0; i < 240; i += 1) {
    value = spring.step(1, 1 / 60);
    peak = Math.max(peak, value);
  }
  assert.ok(peak > 1.0, "a magnetic snap should overshoot a little");
  assert.ok(Math.abs(value - 1) < 0.01);
  assert.equal(spring.settled, true);
});

test("Spring3D tracks three axes independently", () => {
  const spring = new Spring3D({ stiffness: 90 });
  spring.set([0, 1, 2]);
  for (let i = 0; i < 180; i += 1) spring.step([1, 2, 3], 1 / 60);
  assert.ok(spring.value[0] > 0.99 && spring.value[1] > 1.99 && spring.value[2] > 2.99);
  assert.ok(spring.settled);
});

test("TossDetector spots a fast downward or outward flick", () => {
  const toss = new TossDetector({ threshold: 0.8, downward: 0.5, outward: 0.4 });
  toss.push(hand(100, 100), 0);
  toss.push(hand(104, 140), 100);
  assert.equal(toss.isToss({ now: 100 }), true);

  const outward = new TossDetector({ threshold: 0.5, downward: 9, outward: 0.2 });
  outward.push(hand(0, 0), 0);
  outward.push(hand(30, 0), 100);
  assert.equal(outward.isToss({ now: 100, center: { x: 0, y: 0 } }), true);

  const still = new TossDetector();
  still.push(hand(0, 0), 0);
  still.push(hand(1, 1), 1000);
  assert.equal(still.isToss({ now: 1000 }), false);
});

test("BimanualExplode calibrates the initial span and clamps the travel", () => {
  const spread = new BimanualExplode({ minSpan: 0.1, maxSpan: 0.5 });
  assert.equal(spread.update({ x: 0, y: 0 }, { x: 0.2, y: 0 }, 0), 0);
  assert.ok(spread.update({ x: 0, y: 0 }, { x: 0.3, y: 0 }, 100) > 0);
  assert.equal(spread.update({ x: 0, y: 0 }, { x: 0.9, y: 0 }, 200), 1);
  assert.equal(spread.update(null, { x: 0.9, y: 0 }, 300), 1);
  assert.equal(spread.active, false);
});
