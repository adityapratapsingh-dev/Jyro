import test from "node:test";
import assert from "node:assert/strict";
import * as THREE from "three";

import {
  HoloBin,
  ScreenVelocityTracker,
  computeBinLayout,
  insideBin,
  isFlickToBin,
  BIN_FLICK_SPEED,
} from "../src/scene/holoBin.ts";
import { shelfBayLimit } from "../src/scene/holoShelf.ts";

const W = 800;
const H = 600;

function makeRig() {
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(46, W / H, 0.1, 100);
  camera.position.set(0, 0, 8);
  camera.updateMatrixWorld(true);
  const home = new THREE.Group();
  scene.add(home);
  const holder = new THREE.Group();
  const ghost = new THREE.Object3D();
  holder.position.set(1, 2, 3);
  holder.userData = {
    partName: "CORE",
    homeParent: home,
    homePosition: new THREE.Vector3(1, 2, 3),
    homeQuaternion: new THREE.Quaternion(),
    homeScale: new THREE.Vector3(1, 1, 1),
    ghost,
  };
  home.add(holder);
  const part = { id: "core", name: "CORE", holder };
  const bin = new HoloBin({
    scene,
    camera,
    canvas: { clientWidth: W, clientHeight: H },
    getDepth: () => 8,
  });
  bin.update(0, 1 / 60, { holding: false, right: null, width: W, height: H, enabled: true });
  return { scene, camera, home, holder, ghost, part, bin };
}

test("six-frame tracker smooths normalised screen velocity without allocations", () => {
  const tracker = new ScreenVelocityTracker(6);
  for (let i = 0; i < 6; i += 1) {
    tracker.push(100 + i * 30, 300, W, H, i * 16);
  }
  const v = tracker.velocity();
  assert.ok(Math.abs(v.x - 2.34375) < 1e-6);
  assert.ok(Math.abs(v.y) < 1e-9);
  assert.ok(v.speed > BIN_FLICK_SPEED);
  const same = tracker.velocity();
  assert.equal(same, v, "velocity returns a reusable buffer");
});

test("flick detection requires speed, direction, outside capture, and no shelf bay", () => {
  const layout = computeBinLayout(W, H);
  const point = { x: 560, y: 390 };
  const toward = { x: 1.4, y: 1.4, speed: 1.98 };
  assert.equal(isFlickToBin({ point, velocity: toward, layout }), true);
  assert.equal(isFlickToBin({ point, velocity: { ...toward, speed: 1.1 }, layout }), false);
  assert.equal(isFlickToBin({ point, velocity: { x: -1.4, y: -1.4, speed: 1.98 }, layout }), false);
  assert.equal(isFlickToBin({ point, velocity: toward, layout, shelfHover: true }), false);
  assert.equal(isFlickToBin({
    point: { x: layout.cx, y: layout.cy }, velocity: toward, layout,
  }), false, "direct capture is handled before flick");
  assert.equal(insideBin(layout.cx, layout.cy, layout), true);
});

test("direct trash hides the mesh and ghost, then undo re-materialises at home", () => {
  const { home, holder, ghost, part, bin } = makeRig();
  let trashed = 0;
  let restored = 0;
  bin.hooks.onPartTrashed = () => { trashed += 1; };
  bin.hooks.onPartRestored = () => { restored += 1; };
  const entry = bin.trash(part, { now: 1000, immediate: true });
  assert.ok(entry);
  assert.equal(entry.partName, "CORE");
  assert.equal(entry.homeParent, home);
  assert.ok(entry.homeTransform.position.equals(new THREE.Vector3(1, 2, 3)));
  assert.ok(entry.originalScale.equals(new THREE.Vector3(1, 1, 1)));
  assert.equal(entry.ghostMesh, ghost);
  assert.equal(bin.size, 1);
  assert.equal(holder.visible, false);
  assert.equal(ghost.visible, false);
  assert.equal(holder.userData.trashed, true);
  assert.equal(trashed, 1);

  const undone = bin.undoLastTrash(1000);
  assert.equal(undone, entry);
  assert.equal(bin.size, 0);
  assert.equal(holder.visible, true);
  assert.equal(holder.parent, home);
  assert.equal(holder.userData.trashed, false);
  assert.equal(ghost.visible, false);
  assert.equal(restored, 1);
  bin.update(1300, 1 / 60, { holding: false, right: null, width: W, height: H, enabled: true });
  assert.ok(holder.scale.distanceTo(new THREE.Vector3(1, 1, 1)) < 1e-6);
  assert.ok(holder.position.distanceTo(new THREE.Vector3(1, 2, 3)) < 1e-6);
});

test("reassemble restores every trashed part and clear empties the stack", () => {
  const a = makeRig();
  const b = new THREE.Group();
  const holderB = new THREE.Group();
  holderB.userData = {
    partName: "SHELL",
    homeParent: b,
    homePosition: new THREE.Vector3(-1, 0, 0),
    homeQuaternion: new THREE.Quaternion(),
    homeScale: new THREE.Vector3(1, 1, 1),
    ghost: new THREE.Object3D(),
  };
  b.add(holderB);
  a.scene.add(b);
  a.bin.trash(a.part, { now: 0, immediate: true });
  a.bin.trash({ id: "shell", name: "SHELL", holder: holderB }, { now: 0, immediate: true });
  assert.equal(a.bin.size, 2);
  assert.equal(a.bin.restoreAll(0), 2);
  assert.equal(a.bin.size, 0);
  a.bin.update(300, 1 / 60, { holding: false, right: null, width: W, height: H, enabled: true });
  assert.equal(holderB.parent, b);
  assert.equal(holderB.userData.trashed, false);

  a.bin.trash(a.part, { now: 400, immediate: true });
  a.bin.clear();
  assert.equal(a.bin.size, 0);
  assert.equal(a.bin.root.visible, false);
});

test("shelf bay limit stays above the bin capture ring at desktop and tablet sizes", () => {
  for (const [w, h] of [[1280, 800], [820, 1180], [800, 600], [1024, 768]]) {
    const layout = computeBinLayout(w, h);
    const limit = shelfBayLimit(h);
    assert.ok(layout.top >= limit, `bay limit ${limit} <= bin top ${layout.top} at ${w}x${h}`);
    assert.ok(
      layout.cy - layout.captureRadius >= limit,
      `capture top ${layout.cy - layout.captureRadius} must clear shelf limit ${limit}`,
    );
    assert.ok(layout.left > w - 200, "bin stays on the right edge");
  }
});
