/* Bimanual part-level CAD manipulation for a compiled hologram.

   Right hand is the manipulator: POINT raycasts and hovers, PINCH_GRAB pulls a
   sub-mesh out of the assembly. Left hand is the modifier: PINCH_GRAB is a
   precision clutch, TWO_FINGER_LOCK scrubs explode/slice. Every vector used in
   the frame path is preallocated. */

import * as THREE from "three";
import { findPart, setPartHover, setGhostVisibility } from "../compiler.js";
import {
  GRID_STEP, ANGLE_STEP_DEG, snapTo, snapAngle, scrubValue, damp,
  palmRoll, angleDelta,
} from "./manip-math.js";
import { Spring3D, TossDetector, BimanualExplode } from "../tracking/precision-filter.js";

const BOUND = 18;
const DOUBLE_PINCH_MS = 460;
const SCRUB_SPAN = 240;
const GRAB_GRACE_MS = 150;
const SNAP_RADIUS = 0.35;
const SNAP_FRACTION = 0.12;
const DETACHED_SLOP = 1e-5;

export class StarkManipulator {
  constructor({ camera, canvas, scene = null, modelRoot = null, callbacks = {} }) {
    this.camera = camera;
    this.canvas = canvas;
    this.scene = scene;
    this.modelRoot = modelRoot;
    this.callbacks = callbacks;
    this.compiled = null;
    this.meshes = [];
    this.raycaster = new THREE.Raycaster();
    this.raycaster.far = 80;
    this.ndc = new THREE.Vector2();
    this.hits = [];
    this.pickRoots = [];
    this.plane = new THREE.Plane();
    this.normal = new THREE.Vector3();
    this.worldPos = new THREE.Vector3();
    this.pointer = new THREE.Vector3();
    this.delta = new THREE.Vector3();
    this.projected = new THREE.Vector3();
    this.box = new THREE.Box3();
    this.size = new THREE.Vector3();
    this.ghostPos = new THREE.Vector3();
    this.modelRadius = 1;
    this.fingerMatrix = new THREE.Matrix4();
    this.inverseFinger = new THREE.Matrix4();
    this.grabOffset = new THREE.Matrix4();
    this.desiredMatrix = new THREE.Matrix4();
    this.parentInverse = new THREE.Matrix4();
    this.localMatrix = new THREE.Matrix4();
    this.worldQuat = new THREE.Quaternion();
    this.targetQuat = new THREE.Quaternion();
    this.quatOffset = new THREE.Quaternion();
    this.targetPos = new THREE.Vector3();
    this.grabOffsetPos = new THREE.Vector3();
    this.homeWorldPos = new THREE.Vector3();
    this.homeWorldQuat = new THREE.Quaternion();
    this.homeWorldScale = new THREE.Vector3();
    this.lastRight = null;
    this.lastRightAt = 0;
    this.orbitPrev = null;
    this.beam = { active: false, x1: 0, y1: 0, x2: 0, y2: 0 };

    this.hoverId = null;
    this.selectedId = null;
    this.hoverLevel = 0;
    this.wasPinching = false;
    this.grab = null;
    this.lastReleaseAt = 0;
    this.lastReleaseId = null;
    this.returning = [];
    this.extracted = new Set();
    this.clutchMix = 0;
    this.scrub = null;
    this.lastScrubValue = -1;
    this.lastRayAt = 0;
    this.toss = new TossDetector({ threshold: 1.8, downward: 0.75, outward: 0.85 });
    this.bimanual = new BimanualExplode();
    this.wasBothFist = false;

    this.info = {
      id: "", name: "", role: "", material: null,
      local: [0, 0, 0], rotation: [0, 0, 0], dims: [1, 1, 1],
      screenX: 0, screenY: 0,
    };
    this.state = {
      mode: "ORBIT",
      clutch: false,
      hover: null,
      selected: null,
      extracted: 0,
      reticle: null,
      scrub: null,
      position: [0, 0, 0],
      rotation: [0, 0, 0],
      dims: [1, 1, 1],
    };
    this._reticle = { x: 0, y: 0, radius: 46, snap: "GRID 0.1 · 15°" };
  }

  _snapRadius() {
    return THREE.MathUtils.clamp(this.modelRadius * SNAP_FRACTION, 0.12, SNAP_RADIUS);
  }

  reattachAll() {
    for (const part of this.compiled?.parts || []) {
      const holder = part?.holder;
      const data = holder?.userData;
      if (!holder || !data?.homeParent) continue;
      if (holder.parent !== data.homeParent) data.homeParent.attach(holder);
      if (data.homePosition) holder.position.copy(data.homePosition);
      if (data.homeQuaternion) holder.quaternion.copy(data.homeQuaternion);
      if (data.homeScale) holder.scale.copy(data.homeScale);
      data.manipulated = false;
      data.animationPaused = false;
      if (data.ghost) data.ghost.visible = false;
    }
    this.grab = null;
    this.returning.length = 0;
    this.extracted.clear();
    this.selectedId = null;
    this.lastRight = null;
    this.lastRightAt = 0;
  }

  setCompiled(compiled) {
    this.reattachAll();
    this._clearHover();
    if (this.grab?.part) {
      this.grab.part.holder.userData.manipulated = false;
      this.grab.part.holder.userData.animationPaused = false;
      setGhostVisibility(this.compiled, this.grab.part.id, false, 0);
    }
    for (const part of this.compiled?.parts || []) {
      if (part?.holder?.userData?.ghost) setGhostVisibility(this.compiled, part.id, false, 0);
    }
    this.compiled = compiled || null;
    this.meshes = compiled ? compiled.parts.map((part) => part.mesh) : [];
    if (compiled?.bounds) {
      compiled.bounds.getSize(this.size);
      this.modelRadius = Math.max(this.size.x, this.size.y, this.size.z) * 0.5 || 1;
    } else {
      this.modelRadius = 1;
    }
    if (!this.modelRoot && compiled?.group) this.modelRoot = compiled.group;
    this.hoverId = null;
    this.selectedId = null;
    this.grab = null;
    this.returning.length = 0;
    this.extracted.clear();
    this.scrub = null;
    this.scrubState = { mode: "", value: 0, label: "" };
    this.clutchMix = 0;
    this.wasPinching = false;
    this.lastReleaseAt = 0;
    this.lastReleaseId = null;
    this.lastRight = null;
    this.lastRightAt = 0;
    this.orbitPrev = null;
    this.toss.reset();
    this.bimanual.reset();
    this.wasBothFist = false;
    this.state.hover = null;
    this.state.selected = null;
    this.state.reticle = null;
    this.state.scrub = null;
    this.state.extracted = 0;
    this.state.beam = this.beam;
    this.beam.active = false;
  }

  clear() {
    this.setCompiled(null);
  }

  get hoveredId() {
    return this.hoverId;
  }

  get activeId() {
    return this.grab?.part?.id || this.selectedId || this.hoverId;
  }

  _screenPoint(part) {
    const width = this.canvas.clientWidth || 1;
    const height = this.canvas.clientHeight || 1;
    part.holder.getWorldPosition(this.worldPos);
    this.projected.copy(this.worldPos).project(this.camera);
    this.info.screenX = (this.projected.x * 0.5 + 0.5) * width;
    this.info.screenY = (-this.projected.y * 0.5 + 0.5) * height;
    return this.info;
  }

  _fillInfo(part) {
    const data = part.holder.userData;
    this.info.id = part.id;
    this.info.name = data.name || part.id;
    this.info.role = data.role || "";
    this.info.material = data.material || null;
    this.info.local[0] = part.holder.position.x;
    this.info.local[1] = part.holder.position.y;
    this.info.local[2] = part.holder.position.z;
    this.info.rotation[0] = THREE.MathUtils.radToDeg(part.holder.rotation.x);
    this.info.rotation[1] = THREE.MathUtils.radToDeg(part.holder.rotation.y);
    this.info.rotation[2] = THREE.MathUtils.radToDeg(part.holder.rotation.z);
    this._screenPoint(part);
    return this.info;
  }

  _measure(part) {
    this.box.setFromObject(part.mesh);
    this.box.getSize(this.size);
    this.info.dims[0] = this.size.x;
    this.info.dims[1] = this.size.y;
    this.info.dims[2] = this.size.z;
  }

  _setHover(part) {
    if (this.hoverId === (part?.id || null)) return;
    this._clearHover();
    if (!part) return;
    this.hoverId = part.id;
    const base = part.edges.material.userData.baseOpacity ?? part.edges.material.opacity;
    part.edges.material.userData.baseOpacity = base;
    part.edges.material.opacity = Math.min(1, base * 1.9 + 0.2);
    this.hoverLevel = 0;
    this._measure(part);
    const info = this._fillInfo(part);
    this.callbacks.onHover?.(info);
  }

  _clearHover() {
    if (!this.hoverId) return;
    for (const part of this.compiled?.parts || []) {
      if (part.id === this.hoverId) {
        const base = part.edges.material.userData.baseOpacity ?? part.edges.material.opacity;
        part.edges.material.opacity = base;
        break;
      }
    }
    this.hoverId = null;
    this.hoverLevel = 0;
    setPartHover(this.compiled, null, 0);
    this.callbacks.onHover?.(null);
  }

  _rayAt(screenX, screenY) {
    const width = this.canvas.clientWidth || 1;
    const height = this.canvas.clientHeight || 1;
    this.ndc.set((screenX / width) * 2 - 1, -(screenY / height) * 2 + 1);
    this.raycaster.setFromCamera(this.ndc, this.camera);
    return this.raycaster;
  }

  _pick(right) {
    if (!right) return null;
    this.pickRoots.length = 0;
    if (this.modelRoot) this.pickRoots.push(this.modelRoot);
    if (this.scene) {
      for (const child of this.scene.children) {
        if (child.userData?.isHologramPart) this.pickRoots.push(child);
      }
    }
    const roots = this.pickRoots.length ? this.pickRoots : this.meshes;
    this._rayAt(right.screenX, right.screenY);
    this.hits.length = 0;
    this.raycaster.intersectObjects(roots, true, this.hits);
    for (const hit of this.hits) {
      const object = hit.object;
      if (!object?.isMesh || object.userData?.isGhostSocket || object.userData?.isRing) continue;
      const id = object.userData?.partId;
      if (!id) continue;
      const part = findPart(this.compiled, id);
      if (part && !part.holder.userData.shelfParked) return part;
    }
    return null;
  }

  _clutchTarget(left) {
    return left?.gesture === "PINCH_GRAB" ? 1 : 0;
  }

  _ensureHome(part) {
    const data = part.holder.userData;
    if (!data.homeParent) data.homeParent = part.holder.parent;
    if (!data.homePosition) {
      const home = data.homeTransform || {};
      data.homePosition = new THREE.Vector3().fromArray(
        home.position || [data.basePosition.x, data.basePosition.y, data.basePosition.z]
      );
    }
    if (!data.homeQuaternion) {
      const home = data.homeTransform || {};
      const rot = home.rotation || [data.baseRotation.x, data.baseRotation.y, data.baseRotation.z];
      data.homeQuaternion = new THREE.Quaternion().setFromEuler(
        new THREE.Euler(rot[0], rot[1], rot[2], "YXZ")
      );
    }
    if (!data.homeScale) {
      const home = data.homeTransform || {};
      data.homeScale = new THREE.Vector3().fromArray(
        home.scale || [data.baseScale.x, data.baseScale.y, data.baseScale.z]
      );
    }
    return data;
  }

  _beginGrab(part, right, now) {
    if (!part || !right) return false;
    const data = this._ensureHome(part);
    const holder = part.holder;
    const rigid = !!(right.hasHandQuat && right.handQuat?.isQuaternion);
    this.camera.getWorldDirection(this.normal);
    holder.updateWorldMatrix(true, false);
    holder.getWorldPosition(this.worldPos);
    this.plane.setFromNormalAndCoplanarPoint(this.normal, this.worldPos);
    this._rayAt(right.screenX, right.screenY);
    const hit = this.raycaster.ray.intersectPlane(this.plane, this.pointer);
    if (!hit) this.pointer.copy(this.worldPos);

    let offset = null;
    let quatOffset = null;
    let startWorldPosition = null;
    if (rigid) {
      // Parent the part at the scene root while preserving its exact world
      // matrix, so there is no visual jump at pinch start. The ghost socket
      // stays behind in the original parent.
      const attachRoot = this.scene || holder.parent;
      offset = this.grabOffsetPos.copy(this.worldPos).sub(this.pointer);
      holder.getWorldQuaternion(this.worldQuat);
      quatOffset = this.quatOffset.copy(right.handQuat).invert().multiply(this.worldQuat);
      startWorldPosition = this.worldPos.clone();
      if (attachRoot) attachRoot.attach(holder);
    }
    data.manipulated = true;
    data.animationPaused = true;
    setGhostVisibility(this.compiled, part.id, true, 0);
    this.grab = {
      part,
      mode: rigid ? "rigid" : "legacy",
      offset,
      quatOffset,
      palmStart: right.palmScale || 1,
      startWorldPosition,
      useMatrix: !rigid && !!right.handMatrix?.isMatrix4,
      matrixOffset: null,
      startPointer: rigid ? null : this.pointer.clone(),
      startPosition: rigid ? null : holder.position.clone(),
      startRotation: rigid ? null : holder.rotation.clone(),
      startScale: rigid ? null : holder.scale.clone(),
      startRoll: palmRoll(right.lm),
      startScreenX: right.screenX,
      startScreenY: right.screenY,
      moved: 0,
      snapProximity: 0,
    };
    if (this.grab.useMatrix) {
      this.fingerMatrix.copy(right.handMatrix);
      this.inverseFinger.copy(this.fingerMatrix).invert();
      this.grab.matrixOffset = this.grabOffset.multiplyMatrices(
        this.inverseFinger, holder.matrixWorld
      );
      this.grab.offset = this.grab.matrixOffset;
    }
    this.selectedId = part.id;
    this.extracted.add(part.id);
    this.toss.reset();
    this.lastRight = right;
    this.lastRightAt = now;
    this._measure(part);
    this.callbacks.onGrab?.(this._fillInfo(part));
    return true;
  }

  beginExternalGrab(partId, right, now = 0) {
    const part = findPart(this.compiled, partId);
    return part ? this._beginGrab(part, right, now) : false;
  }

  _moveGrab(right, now = 0) {
    const grab = this.grab;
    if (!grab) return;
    this.lastRight = right;
    this.lastRightAt = now;
    this.toss.push({ x: right.screenX, y: right.screenY, z: 0 }, now);
    const holder = grab.part.holder;

    if (grab.mode === "rigid") {
      if (!right.handQuat?.isQuaternion) return;
      this._rayAt(right.screenX, right.screenY);
      if (!this.raycaster.ray.intersectPlane(this.plane, this.pointer)) return;
      this.targetPos.copy(this.pointer).add(grab.offset);
      if (this.camera.getWorldDirection(this.normal)) {
        const depth = THREE.MathUtils.clamp(
          (grab.palmStart - (right.palmScale || grab.palmStart)) * 5, -0.7, 0.7
        );
        this.targetPos.addScaledVector(this.normal, depth);
      }
      holder.position.lerp(this.targetPos, 0.45);
      this.targetQuat.copy(right.handQuat).multiply(grab.quatOffset);
      holder.quaternion.slerp(this.targetQuat, 0.35);
      grab.moved = Math.max(grab.moved, holder.position.distanceTo(grab.startWorldPosition));
      this._updateGhostProximity(grab);
      return;
    }

    if (grab.useMatrix && right.handMatrix?.isMatrix4) {
      this.desiredMatrix.multiplyMatrices(right.handMatrix, grab.offset);
      const parent = holder.parent;
      if (parent) {
        parent.updateWorldMatrix(true, false);
        this.parentInverse.copy(parent.matrixWorld).invert();
        this.localMatrix.multiplyMatrices(this.parentInverse, this.desiredMatrix);
      } else {
        this.localMatrix.copy(this.desiredMatrix);
      }
      this.localMatrix.decompose(holder.position, holder.quaternion, holder.scale);
      holder.position.clampScalar(-BOUND, BOUND);
      holder.scale.set(
        THREE.MathUtils.clamp(holder.scale.x, 0.08, 8),
        THREE.MathUtils.clamp(holder.scale.y, 0.08, 8),
        THREE.MathUtils.clamp(holder.scale.z, 0.08, 8)
      );
      grab.moved = Math.max(grab.moved, holder.position.distanceTo(grab.startPosition));
      this._updateGhostProximity(grab);
      return;
    }

    this._rayAt(right.screenX, right.screenY);
    const hit = this.raycaster.ray.intersectPlane(this.plane, this.pointer);
    if (!hit) return;
    this.delta.copy(this.pointer).sub(grab.startPointer);
    grab.moved = Math.max(grab.moved, this.delta.length());

    const sensitivity = 1 - 0.85 * this.clutchMix;
    let x = grab.startPosition.x + this.delta.x * sensitivity;
    let y = grab.startPosition.y + this.delta.y * sensitivity;
    let z = grab.startPosition.z + this.delta.z * sensitivity;
    if (this.clutchMix > 0.5) {
      x = snapTo(x, GRID_STEP);
      y = snapTo(y, GRID_STEP);
      z = snapTo(z, GRID_STEP);
    }
    holder.position.set(
      THREE.MathUtils.clamp(x, -BOUND, BOUND),
      THREE.MathUtils.clamp(y, -BOUND, BOUND),
      THREE.MathUtils.clamp(z, -BOUND, BOUND)
    );

    const roll = angleDelta(grab.startRoll, palmRoll(right.lm)) * sensitivity;
    let yaw = grab.startRotation.y + roll;
    if (this.clutchMix > 0.5) yaw = snapAngle(yaw, ANGLE_STEP_DEG);
    holder.rotation.set(grab.startRotation.x, yaw, grab.startRotation.z, "YXZ");
    this._updateGhostProximity(grab);
  }

  _updateGhostProximity(grab) {
    const data = grab.part.holder.userData;
    if (!data.ghost) return;
    grab.part.holder.getWorldPosition(this.worldPos);
    data.ghost.getWorldPosition(this.ghostPos);
    const radius = this._snapRadius();
    const dist = this.worldPos.distanceTo(this.ghostPos);
    const proximity = 1 - THREE.MathUtils.clamp(dist / Math.max(0.001, radius), 0, 1);
    grab.snapProximity = proximity;
    setGhostVisibility(this.compiled, grab.part.id, true, proximity);
  }

  _homeWorldOf(part) {
    const data = part.holder.userData;
    const ghost = data.ghost;
    if (ghost) {
      ghost.getWorldPosition(this.homeWorldPos);
      ghost.getWorldQuaternion(this.homeWorldQuat);
      ghost.getWorldScale(this.homeWorldScale);
      return;
    }
    const home = this._ensureHome(part);
    this.homeWorldPos.copy(home.homePosition);
    this.homeWorldQuat.copy(home.homeQuaternion);
    this.homeWorldScale.copy(home.homeScale);
    if (home.homeParent) home.homeParent.localToWorld(this.homeWorldPos);
  }

  _queueReturn(part) {
    const holder = part.holder;
    const data = this._ensureHome(part);
    const detached = holder.parent !== data.homeParent;
    if (!detached && !data.manipulated
        && holder.position.distanceToSquared(data.homePosition) < DETACHED_SLOP) return false;
    data.manipulated = true;
    data.animationPaused = true;
    setGhostVisibility(this.compiled, part.id, true, 0);
    if (!this.returning.some((entry) => entry.part === part)) {
      if (detached) {
        holder.getWorldPosition(this.worldPos);
        this._homeWorldOf(part);
        const positionSpring = new Spring3D({ stiffness: 125, dampingRatio: 0.82, mass: 1 });
        positionSpring.set([this.worldPos.x, this.worldPos.y, this.worldPos.z]);
        const scaleSpring = new Spring3D({ stiffness: 150, dampingRatio: 0.88, mass: 1 });
        scaleSpring.set([holder.scale.x, holder.scale.y, holder.scale.z]);
        this.returning.push({
          part,
          mode: "detached",
          positionSpring,
          scaleSpring,
          targetQuat: this.homeWorldQuat.clone(),
        });
      } else {
        const positionSpring = new Spring3D({ stiffness: 125, dampingRatio: 0.82, mass: 1 });
        positionSpring.set([holder.position.x, holder.position.y, holder.position.z]);
        const rotationSpring = new Spring3D({ stiffness: 145, dampingRatio: 0.86, mass: 1 });
        rotationSpring.set([holder.rotation.x, holder.rotation.y, holder.rotation.z]);
        const scaleSpring = new Spring3D({ stiffness: 150, dampingRatio: 0.88, mass: 1 });
        scaleSpring.set([holder.scale.x, holder.scale.y, holder.scale.z]);
        this.returning.push({
          part,
          mode: "local",
          positionSpring,
          rotationSpring,
          scaleSpring,
        });
      }
    }
    this.extracted.delete(part.id);
    return true;
  }

  _endGrab(now) {
    const grab = this.grab;
    if (!grab) return;
    const part = grab.part;
    const holder = part.holder;
    const data = holder.userData;
    const info = this._fillInfo(part);
    const velocity = this.toss.velocity(now);
    const center = { x: this.canvas.clientWidth / 2, y: this.canvas.clientHeight / 2 };
    const tossed = grab.moved > 0.06 && this.toss.isToss({ now, center });
    const point = this.lastRight
      ? { x: this.lastRight.screenX, y: this.lastRight.screenY }
      : null;
    this.lastReleaseAt = now;
    this.lastReleaseId = part.id;

    const drop = point ? this.callbacks.onDrop?.(part.id, point, velocity) : null;
    if (drop) {
      const shelfDrop = drop === "shelf";
      data.manipulated = shelfDrop;
      data.animationPaused = shelfDrop;
      if (!shelfDrop) setGhostVisibility(this.compiled, part.id, false, 0);
      this.extracted.delete(part.id);
      this.selectedId = null;
      this.grab = null;
      this.toss.reset();
      this.lastRight = null;
      this.callbacks.onRelease?.(info);
      return;
    }

    holder.getWorldPosition(this.worldPos);
    let snapDistance = Infinity;
    if (data.ghost) {
      data.ghost.getWorldPosition(this.ghostPos);
      snapDistance = this.worldPos.distanceTo(this.ghostPos);
    }
    const snapRadius = this._snapRadius();
    const shouldSnap = snapDistance <= snapRadius;
    const barelyMoved = grab.moved < 0.03;

    if (tossed && this.callbacks.onToss && !shouldSnap) {
      data.manipulated = false;
      data.animationPaused = false;
      setGhostVisibility(this.compiled, part.id, false, 0);
      this.extracted.delete(part.id);
      this.grab = null;
      this.toss.reset();
      this.lastRight = null;
      this.callbacks.onToss(part.id, velocity, point);
      return;
    }

    if (shouldSnap || barelyMoved) {
      this._queueReturn(part);
      if (shouldSnap) this.callbacks.onSnap?.(part.id);
    }
    // A part released away from its socket stays floating exactly where the
    // hand left it; its ghost socket remains visible for the next grab.
    this.grab = null;
    this.toss.reset();
    this.lastRight = null;
    this.callbacks.onRelease?.(info);
  }

  reassemblePart(nodeId, { silent = false } = {}) {
    const part = findPart(this.compiled, nodeId);
    if (!part) return false;
    if (!this._queueReturn(part)) return false;
    if (!silent) this.callbacks.onReassemble?.(nodeId);
    return true;
  }

  reassembleAll({ silent = false } = {}) {
    if (!silent) this.callbacks.onReassembleAll?.();
    let count = 0;
    this.grab = null;
    this.lastRight = null;
    const ids = new Set(this.extracted);
    if (this.selectedId) ids.add(this.selectedId);
    for (const part of this.compiled?.parts || []) {
      if (part?.holder?.parent !== part?.holder?.userData?.homeParent) ids.add(part.id);
    }
    for (const nodeId of ids) {
      if (this.reassemblePart(nodeId, { silent: true })) count += 1;
    }
    this.selectedId = null;
    if (count && !silent) this.callbacks.onReassemble?.("all");
    return count;
  }

  _updateReturning(dt) {
    for (let i = this.returning.length - 1; i >= 0; i -= 1) {
      const entry = this.returning[i];
      const holder = entry.part.holder;
      const data = holder.userData;
      if (entry.mode === "detached") {
        this._homeWorldOf(entry.part);
        const p = entry.positionSpring.step(
          [this.homeWorldPos.x, this.homeWorldPos.y, this.homeWorldPos.z], dt
        );
        holder.position.set(p[0], p[1], p[2]);
        holder.getWorldQuaternion(this.worldQuat);
        this.worldQuat.slerp(entry.targetQuat, THREE.MathUtils.clamp(dt * 14, 0, 1));
        holder.quaternion.copy(this.worldQuat);
        const s = entry.scaleSpring.step(
          [this.homeWorldScale.x, this.homeWorldScale.y, this.homeWorldScale.z], dt
        );
        holder.scale.set(s[0], s[1], s[2]);
        const aligned = this.worldQuat.angleTo(entry.targetQuat) < 0.012;
        if (entry.positionSpring.settled && entry.scaleSpring.settled && aligned) {
          if (data.homeParent) data.homeParent.attach(holder);
          holder.position.copy(data.homePosition);
          holder.quaternion.copy(data.homeQuaternion);
          holder.scale.copy(data.homeScale);
          data.manipulated = false;
          data.animationPaused = false;
          setGhostVisibility(this.compiled, entry.part.id, false, 0);
          this.extracted.delete(entry.part.id);
          this.callbacks.onSocketLock?.(entry.part.id);
          this.returning.splice(i, 1);
        }
        continue;
      }

      const p = entry.positionSpring.step(
        [data.homePosition.x, data.homePosition.y, data.homePosition.z], dt
      );
      const r = entry.rotationSpring.step(
        [data.homeTransform.rotation[0], data.homeTransform.rotation[1], data.homeTransform.rotation[2]], dt
      );
      const s = entry.scaleSpring.step(
        [data.homeScale.x, data.homeScale.y, data.homeScale.z], dt
      );
      holder.position.set(p[0], p[1], p[2]);
      holder.rotation.set(r[0], r[1], r[2], "YXZ");
      holder.scale.set(s[0], s[1], s[2]);
      if (entry.positionSpring.settled && entry.rotationSpring.settled && entry.scaleSpring.settled) {
        holder.position.copy(data.homePosition);
        holder.quaternion.copy(data.homeQuaternion);
        holder.scale.copy(data.homeScale);
        data.manipulated = false;
        data.animationPaused = false;
        setGhostVisibility(this.compiled, entry.part.id, false, 0);
        this.callbacks.onSocketLock?.(entry.part.id);
        this.returning.splice(i, 1);
      }
    }
  }

  _beginScrub(left, input) {
    this.scrub = {
      startX: left.screenX,
      startY: left.screenY,
      startExplode: Number(input.explode) || 0,
      startSlice: Number(input.slice) || 0,
      mode: null,
      value: 0,
    };
    this.lastScrubValue = -1;
  }

  _updateScrub(left, input) {
    if (!left || left.gesture !== "TWO_FINGER_LOCK") {
      if (this.scrub) {
        this.scrub = null;
        this.state.scrub = null;
        this.callbacks.onScrub?.(null);
      }
      return;
    }
    if (!this.scrub) this._beginScrub(left, input);
    const scrub = this.scrub;
    const dx = left.screenX - scrub.startX;
    const dy = left.screenY - scrub.startY;
    if (!scrub.mode) {
      if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
      scrub.mode = Math.abs(dy) >= Math.abs(dx) ? "explode" : "slice";
    }
    const value = scrub.mode === "explode"
      ? scrubValue(scrub.startExplode, -dy, SCRUB_SPAN)
      : scrubValue(scrub.startSlice, dx, SCRUB_SPAN);
    scrub.value = value;
    this.scrubState.mode = scrub.mode;
    this.scrubState.value = value;
    this.scrubState.label = scrub.mode === "explode" ? "EXPLODE" : "SLICE";
    this.state.scrub = this.scrubState;
    if (Math.abs(value - this.lastScrubValue) < 0.002) return;
    this.lastScrubValue = value;
    this.callbacks.onScrub?.({ mode: scrub.mode, value });
  }

  _updateReticle(part) {
    if (!part || this.clutchMix <= 0.18) {
      this.state.reticle = null;
      return null;
    }
    const info = this._fillInfo(part);
    const width = this.canvas.clientWidth || 1;
    this._reticle.x = info.screenX;
    this._reticle.y = info.screenY;
    this._reticle.radius = THREE.MathUtils.clamp(
      Math.max(info.dims[0], info.dims[1], info.dims[2]) * (width / 12), 34, 92
    );
    this.state.reticle = this._reticle;
    return this._reticle;
  }

  update(input, dt, now = 0) {
    const liveRight = input?.right || null;
    let right = liveRight;
    if (liveRight) {
      this.lastRight = liveRight;
      this.lastRightAt = now;
    } else if (this.grab && this.lastRight && now - this.lastRightAt <= GRAB_GRACE_MS) {
      right = this.lastRight;
    }
    const left = input?.left || null;

    this.clutchMix = damp(this.clutchMix, this._clutchTarget(left), 10, dt);
    this.state.clutch = this.clutchMix > 0.5;

    const pinching = !!(right?.pinching || right?.gesture === "PINCH_GRAB");
    if (pinching && !this.wasPinching && right && !this.grab) {
      const recent = now - this.lastReleaseAt < DOUBLE_PINCH_MS ? this.lastReleaseId : null;
      const target = this.hoverId
        ? findPart(this.compiled, this.hoverId)
        : recent ? findPart(this.compiled, recent) : null;
      const double = target && this.lastReleaseId === target.id
        && now - this.lastReleaseAt < DOUBLE_PINCH_MS;
      if (double) {
        this.reassemblePart(target.id);
      } else if (target) {
        this._beginGrab(target, right, now);
      }
    }
    this.wasPinching = pinching;

    if (this.grab) {
      if (pinching && right) this._moveGrab(right, now);
      else this._endGrab(now);
    }

    const bothFist = right?.gesture === "FIST" && left?.gesture === "FIST";
    if (bothFist && !this.wasBothFist) this.reassembleAll();
    this.wasBothFist = bothFist;

    const bothPinch = pinching && !!(left?.pinching || left?.gesture === "PINCH_GRAB");
    if (bothPinch && !this.grab && !this.hoverId) {
      const span = this.bimanual.update(
        { x: right.wristX, y: right.wristY },
        { x: left.wristX, y: left.wristY },
        now
      );
      this.callbacks.onBimanual?.(span);
    } else {
      this.bimanual.reset();
    }

    const orbitGesture = !this.grab && !this.hoverId && right
      && (right.gesture === "FIST" || right.gesture === "OPEN_PALM");
    if (orbitGesture) {
      if (this.orbitPrev) {
        const dx = right.wristX - this.orbitPrev.x;
        const dy = right.wristY - this.orbitPrev.y;
        if (Math.abs(dx) + Math.abs(dy) > 0.01) this.callbacks.onOrbit?.({ dx, dy });
      }
      if (!this.orbitPrev) this.orbitPrev = { x: 0, y: 0 };
      this.orbitPrev.x = right.wristX;
      this.orbitPrev.y = right.wristY;
    } else {
      this.orbitPrev = null;
    }

    if (!this.grab && right && (right.gesture === "POINT" || pinching)) {
      const part = this._pick(right);
      this._setHover(part);
    } else if (!this.grab) {
      this._clearHover();
    }

    if (this.hoverId && this.hoverLevel < 1) {
      this.hoverLevel = Math.min(1, this.hoverLevel + dt * 7);
      setPartHover(this.compiled, this.hoverId, this.hoverLevel);
    }

    this._updateScrub(left, input);
    this._updateReturning(dt);

    const active = this.grab?.part || findPart(this.compiled, this.selectedId) || findPart(this.compiled, this.hoverId);
    this._updateReticle(active);
    if (active) {
      this._fillInfo(active);
      this.state.position[0] = this.info.local[0];
      this.state.position[1] = this.info.local[1];
      this.state.position[2] = this.info.local[2];
      this.state.rotation[0] = this.info.rotation[0];
      this.state.rotation[1] = this.info.rotation[1];
      this.state.rotation[2] = this.info.rotation[2];
      this.state.dims[0] = this.info.dims[0];
      this.state.dims[1] = this.info.dims[1];
      this.state.dims[2] = this.info.dims[2];
    }
    const beam = this.beam;
    beam.active = !!(right && this.hoverId && (right.gesture === "POINT" || pinching));
    if (beam.active) {
      beam.x1 = right.screenX;
      beam.y1 = right.screenY;
      beam.x2 = this.info.screenX;
      beam.y2 = this.info.screenY;
    }
    this.state.beam = beam;
    this.state.extracted = this.extracted.size;
    this.state.mode = this.state.scrub ? "EXPLODE" : this.state.clutch ? "PRECISION" : active ? "ISOLATE" : "ORBIT";
    this.state.hover = this.hoverId ? this.info : null;
    this.state.selected = this.selectedId;
    return this.state;
  }
}
