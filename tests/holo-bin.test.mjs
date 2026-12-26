import test from "node:test";
import assert from "node:assert/strict";

import { BinState, insideBin, isBinToss, BIN_TOSS_SPEED } from "../static/scene/holo-bin.js";

test("bin zone is the lower-right quadrant", () => {
  assert.equal(insideBin(950, 850, 1000, 1000), true);
  assert.equal(insideBin(200, 200, 1000, 1000), false);
  assert.equal(insideBin(950, 200, 1000, 1000), false);
  assert.equal(insideBin(200, 850, 1000, 1000), false);
});

test("only a fast lower-right toss counts", () => {
  assert.equal(isBinToss({ x: 800, y: 700 }, { x: 100, y: 100, speed: BIN_TOSS_SPEED + 1 }, 1000, 1000), true);
  assert.equal(isBinToss({ x: 200, y: 200 }, { x: 100, y: 100, speed: BIN_TOSS_SPEED + 1 }, 1000, 1000), false);
  assert.equal(isBinToss({ x: 800, y: 700 }, { x: 1, y: 1, speed: 100 }, 1000, 1000), false);
});

test("disposal pushes onto undo and undo is LIFO", () => {
  const bin = new BinState({ capacity: 2 });
  bin.dispose({ id: "a" });
  bin.dispose({ partId: "b" });
  bin.dispose({ id: "c" });
  assert.equal(bin.disposed, 3);
  assert.equal(bin.size, 2);
  assert.equal(bin.undo().id, "c");
  assert.equal(bin.undo().partId, "b");
  assert.equal(bin.undo(), null);
  assert.equal(bin.canUndo, false);
});

test("active/proximity are clamped for the vortex", () => {
  const bin = new BinState();
  assert.equal(bin.setActive(true, 2), true);
  assert.equal(bin.proximity, 1);
  bin.setActive(false, -1);
  assert.equal(bin.active, false);
  assert.equal(bin.proximity, 0);
  bin.clear();
  assert.equal(bin.size, 0);
});
