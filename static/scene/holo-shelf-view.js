/* Three.js side of the storage shelf. Parked holders leave the assembly and
   become small rotating previews; retrieval restores their home transform and
   hands them back to the manipulator for a fresh 6-DoF lock. */

import * as THREE from "three";
import { ShelfState } from "./holo-shelf.js";

export class HoloShelfView {
  constructor({ scene, camera, canvas, getDepth, state = new ShelfState() }) {
    this.scene = scene;
    this.camera = camera;
    this.canvas = canvas;
    this.getDepth = getDepth;
    this.state = state;
    this.root = new THREE.Group();
    this.root.name = "holo-shelf-root";
    scene.add(this.root);
    this.entries = new Map();
    this.raycaster = new THREE.Raycaster();
    this.ndc = new THREE.Vector2();
    this.plane = new THREE.Plane();
    this.normal = new THREE.Vector3();
    this.anchor = new THREE.Vector3();
    this.world = new THREE.Vector3();
  }

  get full() {
    return this.state.full;
  }

  isParked(partId) {
    return this.entries.has(partId);
  }

  park(part, index = -1) {
    if (!part || !part.holder) return null;
    let bay = Number.isInteger(index) && index >= 0 && !this.state.has(index) ? index : this.state.firstOpen();
    if (bay < 0) return null;
    const holder = part.holder;
    const data = holder.userData;
    const parent = holder.parent;
    if (parent) parent.remove(holder);
    this.root.add(holder);
    data.manipulated = true;
    data.animationPaused = true;
    data.shelfParked = true;
    data.shelfParent = parent;
    holder.scale.copy(data.baseScale).multiplyScalar(0.22);
    holder.rotation.set(0, 0, 0);
    const entry = {
      part,
      parent,
      bay,
      name: data.name || part.id,
      scale: data.baseScale.clone(),
      rotation: data.baseRotation.clone(),
    };
    this.entries.set(part.id, entry);
    this.state.park({ partId: part.id, name: entry.name, role: data.role }, bay);
    this.scene.updateMatrixWorld(true);
    return entry;
  }

  retrieve(index) {
    const bay = this.state.retrieve(index);
    if (!bay) return null;
    const entry = this.entries.get(bay.partId);
    if (!entry) return null;
    const holder = entry.part.holder;
    const data = holder.userData;
    this.root.remove(holder);
    if (entry.parent) entry.parent.add(holder);
    else this.scene.add(holder);
    holder.scale.copy(entry.scale);
    holder.rotation.copy(entry.rotation);
    holder.position.fromArray(data.homeTransform?.position || [0, 0, 0]);
    data.manipulated = false;
    data.animationPaused = false;
    data.shelfParked = false;
    holder.updateWorldMatrix(true, false);
    this.entries.delete(bay.partId);
    return entry;
  }

  remove(partId) {
    const entry = this.entries.get(partId);
    if (!entry) return null;
    this.root.remove(entry.part.holder);
    entry.part.holder.userData.shelfParked = false;
    this.entries.delete(partId);
    for (let i = 0; i < this.state.capacity; i += 1) {
      if (this.state.bayAt(i)?.partId === partId) this.state.retrieve(i);
    }
    return entry;
  }

  clear() {
    for (const entry of this.entries.values()) {
      const holder = entry.part.holder;
      this.root.remove(holder);
      if (entry.parent) entry.parent.add(holder);
      holder.userData.shelfParked = false;
      holder.userData.manipulated = false;
      holder.userData.animationPaused = false;
    }
    this.entries.clear();
    this.state.clear();
  }

  screenToWorld(x, y) {
    const width = this.canvas.clientWidth || 1;
    const height = this.canvas.clientHeight || 1;
    this.ndc.set((x / width) * 2 - 1, -(y / height) * 2 + 1);
    this.camera.getWorldDirection(this.normal);
    const depth = this.getDepth ? this.getDepth() : 8.6;
    this.anchor.copy(this.camera.position).addScaledVector(this.normal, depth);
    this.plane.setFromNormalAndCoplanarPoint(this.normal, this.anchor);
    this.raycaster.setFromCamera(this.ndc, this.camera);
    return this.raycaster.ray.intersectPlane(this.plane, this.world) || this.world.copy(this.anchor);
  }

  update(centers, dt = 1 / 60) {
    let index = 0;
    for (const entry of this.entries.values()) {
      const center = centers?.[entry.bay] || null;
      if (center) {
        const world = this.screenToWorld(center.x, center.y);
        entry.part.holder.position.copy(world);
      }
      entry.part.holder.rotation.y += dt * 0.9;
      entry.part.holder.rotation.x = 0.12 + Math.sin(performance.now() / 1600 + index) * 0.04;
      index += 1;
    }
  }
}
