import test from "node:test";
import assert from "node:assert/strict";
import { Vector3 } from "three";
import {
  HandFilter,
  HAND_FILTER_DEFAULTS,
  PinchHysteresis,
  OneEuroScalar,
  mirroredNdc,
  quaternionFromWorld,
} from "../src/tracking/handFilter.ts";

function hand(overrides = {}) {
  const lm = Array.from({ length: 21 }, () => ({ x: 0.5, y: 0.5, z: 0 }));
  lm[0] = { x: 0.5, y: 0.8, z: 0 };
  lm[5] = { x: 0.42, y: 0.55, z: 0 };
  lm[9] = { x: 0.5, y: 0.55, z: 0 };
  lm[17] = { x: 0.58, y: 0.55, z: 0 };
  lm[4] = { x: 0.48, y: 0.4, z: 0 };
  lm[8] = { x: 0.5, y: 0.4, z: 0 };
  for (const [index, value] of Object.entries(overrides)) lm[Number(index)] = value;
  return lm;
}

test("hand filter defaults match the requested 1-Euro and pinch contract", () => {
  assert.equal(HAND_FILTER_DEFAULTS.minCutoff, 1.2);
  assert.equal(HAND_FILTER_DEFAULTS.beta, 0.04);
  assert.equal(HAND_FILTER_DEFAULTS.dCutoff, 1.0);
  assert.equal(HAND_FILTER_DEFAULTS.pinchEngage, 0.28);
  assert.equal(HAND_FILTER_DEFAULTS.pinchRelease, 0.42);
  assert.equal(HAND_FILTER_DEFAULTS.releaseHoldMs, 120);
});

test("one-euro smooths a single step without hiding a persistent move", () => {
  const filter = new OneEuroScalar();
  filter.reset(0);
  const first = filter.filter(1, 1 / 60);
  assert.ok(first > 0 && first < 1);
  for (let i = 0; i < 90; i += 1) filter.filter(1, 1 / 60);
  assert.ok(filter.value > 0.95);
});

test("pinch engages at 0.28 and only releases after 120 ms above 0.42", () => {
  const pinch = new PinchHysteresis();
  assert.equal(pinch.update(0.27, 0), true);
  assert.equal(pinch.pinchStarted, true);
  assert.equal(pinch.update(0.35, 20), true);
  assert.equal(pinch.update(0.5, 40), true);
  assert.equal(pinch.update(0.5, 159), true);
  assert.equal(pinch.update(0.5, 161), false);
  assert.equal(pinch.pinchReleased, true);
});

test("mirrored NDC matches the camera overlay convention", () => {
  assert.deepEqual(mirroredNdc(0.25, 0.25), { x: 0.5, y: 0.5 });
  const filter = new HandFilter();
  const frame = filter.update(hand({
    4: { x: 0.2, y: 0.4, z: 0 },
    8: { x: 0.3, y: 0.4, z: 0 },
  }), null, 0);
  assert.ok(Math.abs(frame.ndcX - 0.5) < 1e-6);
  assert.ok(Math.abs(frame.ndcY - 0.2) < 1e-6);
});

test("palm-normalised pinch ratio uses landmarks 4/8 and 0/9", () => {
  const filter = new HandFilter();
  const frame = filter.update(hand(), hand(), 0);
  assert.ok(frame.palmScale > 0);
  assert.ok(frame.pinchRatio < 0.28);
  assert.equal(frame.pinching, true);
  assert.ok(Math.abs(frame.midpoint.x - 0.49) < 1e-6);
  assert.ok(Math.abs(frame.midpoint.y - 0.4) < 1e-6);
});

test("hand quaternion is orthonormal and slerps toward world orientation", () => {
  const world = (turn = false) => {
    const lm = Array.from({ length: 21 }, () => ({ x: 0, y: 0, z: 0 }));
    lm[0] = { x: 0, y: 0, z: 0 };
    lm[9] = { x: 0, y: 1, z: 0 };
    if (!turn) {
      lm[5] = { x: -1, y: 0, z: 0 };
      lm[17] = { x: 1, y: 0, z: 0 };
    } else {
      lm[5] = { x: 0, y: 0, z: 1 };
      lm[17] = { x: 0, y: 0, z: -1 };
    }
    return lm;
  };
  const identity = quaternionFromWorld(world(false));
  assert.ok(Math.abs(identity.w - 1) < 1e-6);

  const filter = new HandFilter({ quaternionSmoothing: 0.35 });
  filter.update(hand(), world(false), 0);
  const q = filter.update(hand(), world(true), 16);
  assert.ok(Math.abs(q.quaternion.length() - 1) < 1e-6);
  const turned = new Vector3(1, 0, 0).applyQuaternion(q.quaternion);
  assert.ok(Math.abs(turned.z) > 0.05);
});
