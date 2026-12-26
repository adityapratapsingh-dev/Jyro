import test from "node:test";
import assert from "node:assert/strict";
import * as THREE from "three";
import { HoloShelf } from "../src/scene/holoShelf.ts";

const W = 800;
const H = 600;

function boundsFixture() {
  return Array.from({ length: 6 }, (_, i) => ({
    x: 620,
    y: 80 + i * 78,
    width: 165,
    height: 68,
  }));
}

function makeOverlay() {
  const bounds = boundsFixture();
  const state = { open: 0, hoverBay: -1, hoverMode: "none", updates: 0 };
  return {
    state,
    getBayBounds: () => bounds,
    setOpen(amount) { state.open = amount; },
    update(_bays, _amount, hoverBay = -1, hoverMode = "none") {
      state.hoverBay = hoverBay;
      state.hoverMode = hoverMode;
      state.updates += 1;
    },
  };
}

function makePart(id, x = 0) {
  const scene = new THREE.Scene();
  const holder = new THREE.Group();
  holder.name = id;
  holder.position.set(x, 0, 0);
  holder.scale.set(1, 1, 1);
  holder.userData = {
    partName: id.toUpperCase(),
    homeTransform: { position: [x, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] },
    basePosition: new THREE.Vector3(x, 0, 0),
    ghost: new THREE.Object3D(),
  };
  const mesh = new THREE.Mesh(
    new THREE.BoxGeometry(2, 1, 0.5),
    new THREE.MeshBasicMaterial(),
  );
  mesh.userData.partId = id;
  holder.add(mesh);
  return { scene, holder, mesh, part: { id, name: id.toUpperCase(), holder } };
}

function makeShelf() {
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(46, W / H, 0.1, 120);
  camera.position.set(0, 0.4, 8);
  camera.lookAt(0, 0, 0);
  camera.updateMatrixWorld(true);
  const overlay = makeOverlay();
  const shelf = new HoloShelf({ scene, camera, overlay, getDepth: () => 8 });
  return { scene, camera, overlay, shelf };
}

function frame(shelf, now, { holding = false, ratio = 0.5 } = {}) {
  shelf.update(now, 1 / 60, {
    holding,
    right: ratio == null ? null : { screenX: W * ratio, screenY: 300 },
    viewportWidth: W,
    viewportHeight: H,
  });
}

test("park, fit, hover and retrieve a part through a bay", () => {
  const { scene, shelf, overlay } = makeShelf();
  const { holder, part } = makePart("ring");
  scene.add(holder);
  shelf.setPinned(true);
  frame(shelf, 0, { holding: true, ratio: 0.9 });
  for (let i = 0; i < 60; i += 1) frame(shelf, i * 16, { holding: true, ratio: 0.9 });

  const bay = shelf.parkPart(2, part);
  assert.ok(bay);
  assert.equal(bay.index, 2);
  assert.equal(bay.mesh, holder);
  assert.equal(bay.partName, "RING");
  assert.equal(holder.userData.shelfParked, true);
  assert.equal(holder.parent, shelf.root);
  assert.ok(bay.preShelfScale.equals(new THREE.Vector3(1, 1, 1)));
  assert.ok(bay.fitScale.x < bay.preShelfScale.x, "large parts shrink to the bay");
  assert.ok(bay.fitScale.x === bay.fitScale.y && bay.fitScale.y === bay.fitScale.z);
  assert.equal(shelf.occupiedCount, 1);

  frame(shelf, 1200, { holding: false, ratio: 0.9 });
  assert.equal(shelf.hover.bay, 2);
  assert.equal(shelf.hover.mode, "grab");
  assert.equal(overlay.state.hoverMode, "grab");
  assert.ok(overlay.state.open > 0.9);

  const retrieved = shelf.retrievePart(2, { screenX: W * 0.5, screenY: H * 0.5 });
  assert.ok(retrieved);
  assert.equal(holder.parent, scene);
  assert.equal(holder.userData.shelfParked, false);
  assert.equal(holder.scale.x, bay.preShelfScale.x);
  assert.equal(shelf.occupiedCount, 0);
  assert.equal(shelf.has(2), false);
});

test("reveal hysteresis opens near the right edge and closes only after 500 ms left", () => {
  const { shelf } = makeShelf();
  frame(shelf, 0, { holding: false, ratio: 0.8 });
  assert.equal(shelf.revealed, false, "closed shelf needs a deeper right-edge approach");

  frame(shelf, 16, { holding: false, ratio: 0.9 });
  assert.equal(shelf.revealed, true);
  for (let i = 0; i < 80; i += 1) frame(shelf, 32 + i * 16, { holding: false, ratio: 0.9 });
  assert.ok(shelf.shelfOpenAmount > 0.95);

  frame(shelf, 5000, { holding: false, ratio: 0.7 });
  frame(shelf, 5400, { holding: false, ratio: 0.7 });
  assert.equal(shelf.revealed, true, "middle band keeps an open shelf open");

  frame(shelf, 5500, { holding: false, ratio: 0.6 });
  frame(shelf, 5900, { holding: false, ratio: 0.6 });
  assert.equal(shelf.revealed, true, "close waits for the 500 ms dwell");
  frame(shelf, 6100, { holding: false, ratio: 0.6 });
  assert.equal(shelf.revealed, false);
  for (let i = 0; i < 90; i += 1) frame(shelf, 6200 + i * 16, { holding: false, ratio: 0.6 });
  assert.ok(shelf.shelfOpenAmount < 0.05);
  assert.equal(shelf.root.visible, false);
});

test("holding a part opens the shelf at 75% and idle previews spin", () => {
  const { shelf } = makeShelf();
  const { holder, part } = makePart("core");
  shelf.setPinned(false);
  frame(shelf, 0, { holding: true, ratio: 0.8 });
  assert.equal(shelf.revealed, true);
  for (let i = 0; i < 40; i += 1) frame(shelf, 16 + i * 16, { holding: true, ratio: 0.8 });
  shelf.parkPart(0, part);

  const startSpin = shelf.bays[0].spin;
  for (let i = 0; i < 90; i += 1) frame(shelf, 800 + i * 16, { holding: false, ratio: 0.9 });
  assert.ok(shelf.bays[0].spin > startSpin + 0.4, "parked part spins on local Y");
  assert.ok(shelf.bays[0].animProgress >= 1);
  assert.equal(holder.parent, shelf.root);
});

test("ejectAll hands parts to the scene and clear restores home parents", () => {
  const { scene, shelf } = makeShelf();
  const a = makePart("a", -1);
  const b = makePart("b", 1);
  const home = new THREE.Group();
  home.add(a.holder, b.holder);
  scene.add(home);
  shelf.setPinned(true);
  frame(shelf, 0, { holding: true, ratio: 0.9 });
  shelf.parkPart(0, a.part);
  shelf.parkPart(1, b.part);

  assert.equal(shelf.ejectAll(), 2);
  assert.equal(shelf.occupiedCount, 0);
  assert.equal(a.holder.parent, scene);
  assert.equal(b.holder.parent, scene);
  assert.equal(a.holder.userData.shelfParked, false);
  assert.equal(a.holder.userData.manipulated, true);

  home.attach(a.holder);
  home.attach(b.holder);
  shelf.parkPart(0, a.part);
  shelf.parkPart(1, b.part);
  assert.equal(shelf.clear(), 2);
  assert.equal(a.holder.parent, home);
  assert.equal(b.holder.parent, home);
  assert.ok(a.holder.position.distanceTo(new THREE.Vector3(-1, 0, 0)) < 1e-6);
  assert.ok(a.holder.scale.distanceTo(new THREE.Vector3(1, 1, 1)) < 1e-6);
  assert.equal(shelf.occupiedCount, 0);
});

test("hovering an empty bay with a held part reports DROP, occupied reports OCCUPIED", () => {
  const { shelf, overlay } = makeShelf();
  const { part } = makePart("wing");
  shelf.setPinned(true);
  for (let i = 0; i < 50; i += 1) frame(shelf, i * 16, { holding: true, ratio: 0.9 });
  shelf.parkPart(0, part);
  // Use the center of bay 0 from the fixture bounds.
  shelf.update(1000, 1 / 60, {
    holding: true,
    right: { screenX: 700, screenY: 110 },
    viewportWidth: W,
    viewportHeight: H,
  });
  assert.equal(shelf.hover.mode, "occupied");
  assert.equal(overlay.state.hoverMode, "occupied");
  shelf.update(1016, 1 / 60, {
    holding: true,
    right: { screenX: 700, screenY: 188 },
    viewportWidth: W,
    viewportHeight: H,
  });
  assert.equal(shelf.hover.mode, "drop");
  assert.equal(overlay.state.hoverMode, "drop");
});

test("close stows the rail without discarding parked parts", () => {
  const { shelf, overlay } = makeShelf();
  const { part } = makePart("shell");
  shelf.setPinned(true);
  for (let i = 0; i < 40; i += 1) frame(shelf, i * 16, { holding: false, ratio: 0.9 });
  shelf.parkPart(0, part);
  shelf.close();
  assert.equal(shelf.pinned, false);
  assert.equal(shelf.revealed, false);
  assert.equal(shelf.shelfOpenAmount, 0);
  assert.equal(shelf.root.visible, false);
  assert.equal(shelf.occupiedCount, 1);
  assert.equal(overlay.state.open, 0);
});
