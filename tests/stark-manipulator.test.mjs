import test from "node:test";
import assert from "node:assert/strict";
import * as THREE from "three";
import { compileBlueprint } from "../static/compiler.js";
import { StarkManipulator } from "../static/scene/stark-manipulator.js";

globalThis.document ??= {
  createElement() {
    const canvas = { width: 0, height: 0 };
    canvas.getContext = () => ({
      clearRect() {}, fillRect() {}, strokeRect() {}, fillText() {},
      measureText() { return { width: 8 }; },
      set fillStyle(_) {}, set strokeStyle(_) {}, set lineWidth(_) {},
      set font(_) {}, set textBaseline(_) {},
    });
    return canvas;
  },
};

function buildRig(callbacks = {}) {
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(46, 800 / 600, 0.1, 100);
  camera.position.set(0, 0, 7);
  camera.lookAt(0, 0, 0);
  camera.updateMatrixWorld(true);
  const compiled = compileBlueprint({
    title: "Rig",
    summary: "Test rig",
    parts: [
      {
        id: "core", name: "Core", geometry: { type: "box", size: [1, 1, 1] },
        position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1],
      },
      {
        id: "wing", name: "Wing", geometry: { type: "box", size: [1, 0.4, 0.4] },
        position: [1.6, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1],
      },
    ],
  });
  scene.add(compiled.group);
  scene.updateMatrixWorld(true);
  const canvas = { clientWidth: 800, clientHeight: 600 };
  const manipulator = new StarkManipulator({
    camera, canvas, scene, modelRoot: compiled.group, callbacks,
  });
  manipulator.setCompiled(compiled);
  return { scene, camera, canvas, compiled, manipulator };
}

function screenFor(camera, canvas, position) {
  const point = position.clone().project(camera);
  return {
    x: (point.x * 0.5 + 0.5) * canvas.clientWidth,
    y: (-point.y * 0.5 + 0.5) * canvas.clientHeight,
  };
}

function rightHand(screen, { pinching = false, rotationY = 0 } = {}) {
  const lm = Array.from({ length: 21 }, () => ({ x: 0.5, y: 0.5, z: 0 }));
  const handQuat = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), rotationY);
  return {
    present: true,
    lm,
    gesture: pinching ? "PINCH_GRAB" : "POINT",
    screenX: screen.x,
    screenY: screen.y,
    wristX: screen.x,
    wristY: screen.y,
    palmScale: 1,
    pinchDistance: pinching ? 0.1 : 0.6,
    pinching,
    pinched: pinching,
    hasHandQuat: true,
    handQuat,
  };
}

test("pinch detaches a part with zero jump and rigidly follows hand twist", () => {
  const { scene, camera, canvas, compiled, manipulator } = buildRig();
  const part = compiled.parts[0];
  const holder = part.holder;
  const startScreen = screenFor(camera, canvas, holder.getWorldPosition(new THREE.Vector3()));
  const startWorld = holder.getWorldPosition(new THREE.Vector3());

  manipulator.update({ right: rightHand(startScreen) }, 1 / 60, 1000);
  assert.equal(manipulator.hoveredId, "core");
  manipulator.update({ right: rightHand(startScreen, { pinching: true }) }, 1 / 60, 1016);

  assert.ok(manipulator.grab, "pinch should grab the hovered part");
  assert.equal(holder.parent, scene, "part must be detached at the scene root");
  const afterDetach = holder.getWorldPosition(new THREE.Vector3());
  assert.ok(afterDetach.distanceTo(startWorld) < 1e-5, "detach must not jump");

  const moveScreen = { x: startScreen.x + 120, y: startScreen.y - 40 };
  manipulator.update({
    right: rightHand(moveScreen, { pinching: true, rotationY: Math.PI / 3 }),
  }, 1 / 60, 1032);
  assert.ok(holder.getWorldPosition(new THREE.Vector3()).distanceTo(startWorld) > 0.1);
  assert.ok(Math.abs(holder.quaternion.y) > 0.05, "hand twist must rotate the part");

  manipulator.update({ right: rightHand(moveScreen) }, 1 / 60, 1048);
  assert.equal(manipulator.grab, null);
  assert.equal(holder.parent, scene, "a part released away from home stays floating");
  assert.equal(holder.userData.ghost.visible, true, "the socket remains visible");

  const floatingScreen = screenFor(camera, canvas, holder.getWorldPosition(new THREE.Vector3()));
  manipulator.update({ right: rightHand(floatingScreen) }, 1 / 60, 1600);
  assert.equal(manipulator.hoveredId, "core", "a floating part can be targeted again");
  manipulator.update({ right: rightHand(floatingScreen, { pinching: true }) }, 1 / 60, 1616);
  assert.ok(manipulator.grab, "a floating part can be grabbed again");
});

test("release near the socket returns the part home and reassemble clears it", () => {
  const { scene, camera, canvas, compiled, manipulator } = buildRig();
  const part = compiled.parts[1];
  const holder = part.holder;
  const startScreen = screenFor(camera, canvas, holder.getWorldPosition(new THREE.Vector3()));

  manipulator.update({ right: rightHand(startScreen) }, 1 / 60, 1000);
  manipulator.update({ right: rightHand(startScreen, { pinching: true }) }, 1 / 60, 1016);
  assert.ok(manipulator.grab);
  manipulator.update({ right: rightHand(startScreen) }, 1 / 60, 1032);
  assert.equal(manipulator.grab, null);
  for (let i = 0; i < 240; i += 1) manipulator.update({}, 1 / 60, 1048 + i * 16);
  assert.equal(holder.parent, part.holder.userData.homeParent);
  assert.ok(holder.position.distanceTo(part.holder.userData.homePosition) < 1e-4);
  assert.equal(holder.userData.ghost.visible, false);
  assert.ok(part.holder.parent !== scene || part.holder.userData.homeParent === scene);
});

test("a shelf drop keeps the ghost socket and parked flags intact", () => {
  const { camera, canvas, compiled, manipulator } = buildRig({
    onDrop: () => "shelf",
  });
  const part = compiled.parts[0];
  const holder = part.holder;
  const screen = screenFor(camera, canvas, holder.getWorldPosition(new THREE.Vector3()));
  manipulator.update({ right: rightHand(screen) }, 1 / 60, 1000);
  manipulator.update({ right: rightHand(screen, { pinching: true }) }, 1 / 60, 1016);
  assert.ok(manipulator.grab);
  holder.userData.shelfParked = true;
  manipulator.update({ right: rightHand(screen) }, 1 / 60, 1032);
  assert.equal(manipulator.grab, null);
  assert.equal(holder.userData.ghost.visible, true, "ghost socket stays visible on the shelf");
  assert.equal(holder.userData.manipulated, true);
  assert.equal(holder.userData.animationPaused, true);
  assert.equal(holder.userData.shelfParked, true);
});

test("reassembleAll notifies the shelf before it rebuilds the model", () => {
  let ejected = 0;
  const { manipulator } = buildRig({ onReassembleAll: () => { ejected += 1; } });
  manipulator.reassembleAll();
  assert.equal(ejected, 1);
  manipulator.reassembleAll({ silent: true });
  assert.equal(ejected, 1, "silent internal calls stay quiet");
});
