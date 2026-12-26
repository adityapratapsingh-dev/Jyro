/* Lower-right Stark containment bin. A low-opacity vector ring when idle,
   spinning amber-crimson vortex when a detached part is near. The particle
   burst and undo entry live in the app; this class only owns the hologram. */

import * as THREE from "three";
import { BIN_ZONE, insideBin } from "./holo-bin.js";

export class HoloBinView {
  constructor({ scene, camera, canvas, getDepth }) {
    this.scene = scene;
    this.camera = camera;
    this.canvas = canvas;
    this.getDepth = getDepth;
    this.group = new THREE.Group();
    this.group.name = "holo-bin";
    this.rings = [];
    this.arms = [];
    this.world = new THREE.Vector3();
    this.raycaster = new THREE.Raycaster();
    this.ndc = new THREE.Vector2();
    this.plane = new THREE.Plane();
    this.normal = new THREE.Vector3();
    this.anchor = new THREE.Vector3();
    this.intensity = 0;
    this.spin = 0;

    const ringMat = () => new THREE.MeshBasicMaterial({
      color: "#ff6a35", transparent: true, opacity: 0.12, blending: THREE.AdditiveBlending,
      depthWrite: false, side: THREE.DoubleSide,
    });
    for (let i = 0; i < 3; i += 1) {
      const radius = 0.34 + i * 0.085;
      const ring = new THREE.Mesh(new THREE.RingGeometry(radius, radius + 0.012, 72), ringMat());
      ring.rotation.x = -Math.PI / 2;
      ring.position.y = i * 0.02;
      this.group.add(ring);
      this.rings.push(ring);
    }
    const armMat = new THREE.MeshBasicMaterial({
      color: "#ff335f", transparent: true, opacity: 0.18, blending: THREE.AdditiveBlending,
      depthWrite: false, side: THREE.DoubleSide,
    });
    for (let i = 0; i < 4; i += 1) {
      const arm = new THREE.Mesh(
        new THREE.TorusGeometry(0.48, 0.009, 4, 40, Math.PI * 1.15),
        armMat.clone()
      );
      arm.rotation.x = -Math.PI / 2;
      arm.rotation.z = (i / 4) * Math.PI * 2;
      arm.position.y = 0.03;
      this.group.add(arm);
      this.arms.push(arm);
    }
    scene.add(this.group);
  }

  get active() {
    return this.intensity > 0.02;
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

  contains(x, y) {
    return insideBin(x, y, this.canvas.clientWidth || 1, this.canvas.clientHeight || 1, BIN_ZONE);
  }

  update({ active = false, proximity = 0 } = {}, dt = 1 / 60) {
    const width = this.canvas.clientWidth || 1;
    const height = this.canvas.clientHeight || 1;
    const target = active ? 0.35 + proximity * 0.65 : 0;
    this.intensity += (target - this.intensity) * (1 - Math.exp(-7 * dt));
    const center = this.screenToWorld(
      width * (BIN_ZONE.x + BIN_ZONE.radius * 0.5),
      height * (BIN_ZONE.y + BIN_ZONE.radius * 0.5)
    );
    this.group.position.copy(center);
    this.group.scale.setScalar(0.72 + this.intensity * 0.42);
    this.group.visible = true;
    this.spin += dt * (0.35 + this.intensity * 4.2);
    for (let i = 0; i < this.rings.length; i += 1) {
      const ring = this.rings[i];
      ring.material.opacity = 0.07 + this.intensity * (0.3 + i * 0.12);
      ring.rotation.z += dt * (i % 2 ? -1 : 1) * (0.2 + this.intensity * 2.2);
      ring.position.y = i * 0.02 + Math.sin(this.spin + i) * 0.015 * this.intensity;
    }
    for (let i = 0; i < this.arms.length; i += 1) {
      const arm = this.arms[i];
      arm.rotation.z = (i / this.arms.length) * Math.PI * 2 + this.spin * (i % 2 ? -1 : 1);
      arm.material.opacity = 0.05 + this.intensity * 0.4;
      arm.position.y = 0.04 + (i - 1.5) * 0.03 * this.intensity;
    }
    return this.intensity;
  }

  get worldPosition() {
    return this.group.position;
  }
}
