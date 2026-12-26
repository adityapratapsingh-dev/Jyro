import test from "node:test";
import assert from "node:assert/strict";

import {
  handBasis, basisMatrix, handWorldMatrix, multiplyMat4, invertMat4,
  grabOffsetMatrix, applyGrabOffset, transformPoint, fingerCurlAngles,
  PinchLatch, OcclusionGrace, pointOf,
} from "../static/tracking/hand-physics.js";

const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const near = (a, b, eps = 1e-6) => Math.abs(a - b) <= eps;

function hand() {
  const lm = Array.from({ length: 21 }, () => ({ x: 0, y: 0, z: 0 }));
  lm[0] = { x: 0, y: 0, z: 0 };
  lm[5] = { x: 0, y: 1, z: 0 };
  lm[17] = { x: 1, y: 0, z: 0 };
  return lm;
}

function straightHand() {
  const lm = hand();
  const chains = [[1, 2, 3, 4], [5, 6, 7, 8], [9, 10, 11, 12], [13, 14, 15, 16], [17, 18, 19, 20]];
  for (const chain of chains) {
    chain.forEach((index, i) => { lm[index] = { x: 0, y: 1 + i, z: 0 }; });
  }
  return lm;
}

function curledHand() {
  const lm = hand();
  // 90 degree at every joint in a finger chain
  lm[5] = { x: 0, y: 1, z: 0 }; lm[6] = { x: 0, y: 1.5, z: 0 };
  lm[7] = { x: 0, y: 1.5, z: 0.5 }; lm[8] = { x: 0, y: 1.5, z: 1.0 };
  return lm;
}

const identity = () => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

test("handBasis is an orthonormal right-handed frame", () => {
  const basis = handBasis(hand());
  assert.ok(basis.valid);
  for (const axis of [basis.xAxis, basis.yAxis, basis.zAxis]) {
    assert.ok(near(Math.hypot(...axis), 1, 1e-6));
  }
  assert.ok(near(dot(basis.xAxis, basis.yAxis), 0));
  assert.ok(near(dot(basis.yAxis, basis.zAxis), 0));
  assert.ok(near(dot(basis.zAxis, basis.xAxis), 0));
  const cross = [
    basis.yAxis[1] * basis.zAxis[2] - basis.yAxis[2] * basis.zAxis[1],
    basis.yAxis[2] * basis.zAxis[0] - basis.yAxis[0] * basis.zAxis[2],
    basis.yAxis[0] * basis.zAxis[1] - basis.yAxis[1] * basis.zAxis[0],
  ];
  assert.deepEqual(cross.map((v) => Math.round(v * 1e6) / 1e6), basis.xAxis.map((v) => Math.round(v * 1e6) / 1e6));
});

test("basisMatrix and handWorldMatrix place the frame at the pinch point", () => {
  const basis = handBasis(hand());
  const m = handWorldMatrix(basis, [2, 3, -1]);
  assert.deepEqual(transformPoint(m, [0, 0, 0]).map((v) => Math.round(v * 1e6) / 1e6), [2, 3, -1]);
  const b = basisMatrix(basis);
  assert.equal(b[12], 0);
  assert.equal(m[12], 2);
});

test("grab offset keeps a part 1:1 under the fingers", () => {
  const part = identity();
  part[12] = 2;
  const finger = identity();
  finger[12] = 1;
  const offset = grabOffsetMatrix(finger, part);
  assert.ok(offset);
  const nextFinger = identity();
  nextFinger[12] = 3;
  const nextPart = applyGrabOffset(nextFinger, offset);
  assert.ok(near(nextPart[12], 4), `expected 4, got ${nextPart[12]}`);
});

test("grab offset preserves wrist rotation", () => {
  const part = identity();
  part[12] = 1;
  const finger = identity();
  // 90 degrees about Y; the part sits on the hand's local +X axis
  finger[0] = 0; finger[2] = -1; finger[8] = 1; finger[10] = 0;
  const offset = grabOffsetMatrix(finger, part);
  const next = applyGrabOffset(finger, offset);
  assert.ok(near(next[12], 1));
  assert.ok(near(next[14], 0, 1e-6));
});

test("invertMat4 multiplies back to identity", () => {
  const m = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 4, -2, 0.5, 1];
  const inv = invertMat4(m);
  const product = multiplyMat4(m, inv);
  for (let i = 0; i < 16; i += 1) assert.ok(near(product[i], identity()[i], 1e-6));
});

test("phalanx curl distinguishes straight from folded fingers", () => {
  const straight = fingerCurlAngles(straightHand());
  const curled = fingerCurlAngles(curledHand());
  assert.ok(straight.index < 0.05, `straight index ${straight.index}`);
  assert.ok(curled.index > 0.15, `curled index ${curled.index}`);
  assert.ok(curled.grab >= straight.grab);
});

test("pinch latch uses 0.25 engage / 0.39 release and a 150ms grace", () => {
  const latch = new PinchLatch();
  assert.equal(latch.update(0.24, 0), true);
  assert.equal(latch.update(0.3, 10), true);
  assert.equal(latch.update(0.4, 20), false);
  assert.equal(latch.hold(170), true);
  assert.equal(latch.hold(171), false);
  latch.reset();
  assert.equal(latch.locked, false);
});

test("occlusion grace survives a short dropout and then expires", () => {
  const grace = new OcclusionGrace(150);
  grace.mark(1000);
  assert.equal(grace.visible(1100), true);
  assert.equal(grace.remaining(1100), 50);
  assert.equal(grace.expired(1149), false);
  assert.equal(grace.expired(1150), true);
  grace.reset();
  assert.equal(grace.remaining(2000), 0);
});

test("pointOf accepts both tuples and landmark objects", () => {
  assert.deepEqual(pointOf([1, 2, 3]), [1, 2, 3]);
  assert.deepEqual(pointOf({ x: 4, y: 5, z: 6 }), [4, 5, 6]);
  assert.deepEqual(pointOf(null), [0, 0, 0]);
});
