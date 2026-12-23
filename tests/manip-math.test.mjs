import test from "node:test";
import assert from "node:assert/strict";

import {
  snapTo, snapAngle, scrubValue, damp, clampTo, palmRoll, angleDelta,
  GRID_STEP, ANGLE_STEP_DEG,
} from "../static/scene/manip-math.js";

test("snapTo: 0.1-unit grid and a zero step is a pass-through", () => {
  assert.equal(GRID_STEP, 0.1);
  assert.ok(Math.abs(snapTo(0.14) - 0.1) < 1e-9);
  assert.ok(Math.abs(snapTo(0.16) - 0.2) < 1e-9);
  assert.equal(snapTo(4.2, 0), 4.2);
  assert.equal(snapTo("nope"), 0);
});

test("snapAngle: 15-degree rotation snapping", () => {
  assert.equal(ANGLE_STEP_DEG, 15);
  const step = (15 * Math.PI) / 180;
  assert.ok(Math.abs(snapAngle(step * 0.9) - step) < 1e-9);
  assert.ok(Math.abs(snapAngle(-step * 1.1) + step) < 1e-9);
  assert.ok(Math.abs(snapAngle(Math.PI / 2, 0) - Math.PI / 2) < 1e-9);
});

test("scrubValue: pixel drag maps onto 0..1 and clamps", () => {
  assert.equal(scrubValue(0.5, 0), 0.5);
  assert.equal(scrubValue(0.5, 120), 1);
  assert.equal(scrubValue(0.5, -120), 0);
  assert.equal(scrubValue(0.5, 2400), 1);
  assert.equal(scrubValue(0.5, -2400), 0);
  assert.ok(scrubValue(0.2, 60) > 0.2);
  assert.equal(scrubValue(0.2, 60, 0) >= 0, true);
});

test("damp: converges without overshoot and handles a zero dt", () => {
  let value = 0;
  for (let i = 0; i < 60; i += 1) value = damp(value, 10, 8, 1 / 60);
  assert.ok(value > 9 && value <= 10);
  assert.equal(damp(3, 9, 8, 0), 3);
  assert.equal(clampTo(99, -5, 5), 5);
});

test("palmRoll/angleDelta: wrap around ±PI", () => {
  const lm = Array.from({ length: 21 }, () => ({ x: 0, y: 0, z: 0 }));
  lm[0] = { x: 0, y: 1 };
  lm[8] = { x: 1, y: 1 };
  assert.ok(Math.abs(palmRoll(lm) - 0) < 1e-9);
  lm[8] = { x: 0, y: 2 };
  assert.ok(Math.abs(palmRoll(lm) - Math.PI / 2) < 1e-9);
  assert.ok(Math.abs(angleDelta(Math.PI - 0.1, -Math.PI + 0.1) - 0.2) < 1e-6);
  assert.ok(Math.abs(angleDelta(0, Math.PI * 2)) < 1e-9);
});
