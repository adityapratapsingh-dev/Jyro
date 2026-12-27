/* Lower-right holographic disintegration bin. It owns the disposable-part
   stack, the flick velocity tracker, the 3D vortex and the reusable particle
   bursts. The DOM overlay is deliberately separate: this file is testable in
   Node and the UI only paints the current state. */

import * as THREE from "three";

export const BIN_CAPACITY = 16;
export const BIN_CAPTURE_FACTOR = 1.25;
export const BIN_FLICK_SPEED = 1.6;
export const BIN_FLICK_DOT = 0.72;
export const BIN_SHATTER_MS = 220;
export const BIN_PARTICLE_LIFE_MS = 450;
export const BIN_RESTORE_MS = 280;
export const BIN_PARTICLE_COUNT = 50;

const Y_AXIS = new THREE.Vector3(0, 1, 0);
const clamp = (value: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, value));
const finite = (value: number, fallback = 0) => (Number.isFinite(value) ? value : fallback);

export interface BinLayout {
  width: number;
  height: number;
  cx: number;
  cy: number;
  radius: number;
  captureRadius: number;
  left: number;
  right: number;
  top: number;
  bottom: number;
  undoX: number;
  undoY: number;
  undoWidth: number;
  undoHeight: number;
}

export interface BinPoint {
  x: number;
  y: number;
}

export interface BinVelocity extends BinPoint {
  speed: number;
}

export interface BinVisualState {
  layout: BinLayout;
  active: boolean;
  proximity: number;
  locked: boolean;
  flash: number;
  count: number;
}

export interface BinOverlayLike {
  getLayout(width: number, height: number): BinLayout;
  update(state: BinVisualState): void;
  setEnabled?(on: boolean): void;
}

export interface BinPartLike {
  id?: string;
  name?: string;
  holder: THREE.Object3D;
}

export interface TrashEntry {
  id: string;
  partName: string;
  mesh: THREE.Object3D;
  ghostMesh: THREE.Object3D | null;
  homeParent: THREE.Object3D | null;
  homeTransform: {
    position: THREE.Vector3;
    quaternion: THREE.Quaternion;
    scale: THREE.Vector3;
  };
  originalScale: THREE.Vector3;
  part: BinPartLike | null;
}

export interface BinHooks {
  onPartTrashed?(partName: string, entry: TrashEntry): void;
  onPartRestored?(partName: string, entry: TrashEntry): void;
}

export interface BinUpdateInput {
  holding: boolean;
  right?: { screenX: number; screenY: number } | null;
  width: number;
  height: number;
  enabled?: boolean;
}

interface VelocitySample {
  x: number;
  y: number;
  at: number;
  valid: boolean;
}

interface ShatterAnim {
  entry: TrashEntry;
  start: THREE.Vector3;
  control: THREE.Vector3;
  end: THREE.Vector3;
  startQuat: THREE.Quaternion;
  startScale: THREE.Vector3;
  spinSpeed: number;
  startedAt: number;
  impacted: boolean;
}

interface RestoreAnim {
  entry: TrashEntry;
  start: THREE.Vector3;
  target: THREE.Vector3;
  startQuat: THREE.Quaternion;
  targetQuat: THREE.Quaternion;
  startScale: THREE.Vector3;
  targetScale: THREE.Vector3;
  startedAt: number;
}

interface ParticleBurst {
  points: THREE.Points;
  positions: Float32Array;
  velocities: Float32Array;
  colors: Float32Array;
  age: number;
  life: number;
  active: boolean;
}

export function computeBinLayout(
  width: number,
  height: number,
  out?: BinLayout,
  bottomOffset = 0,
): BinLayout {
  const w = Math.max(1, finite(width, 1));
  const h = Math.max(1, finite(height, 1));
  const short = Math.min(w, h);
  const radius = clamp(short * 0.072, 40, 60);
  const margin = clamp(short * 0.022, 12, 22);
  const cx = w - margin - radius;
  const cy = h - margin - radius - Math.max(0, finite(bottomOffset));
  const target = out || {
    width: 0, height: 0, cx: 0, cy: 0, radius: 0, captureRadius: 0,
    left: 0, right: 0, top: 0, bottom: 0,
    undoX: 0, undoY: 0, undoWidth: 64, undoHeight: 24,
  };
  target.width = w;
  target.height = h;
  target.cx = cx;
  target.cy = cy;
  target.radius = radius;
  target.captureRadius = radius * BIN_CAPTURE_FACTOR;
  target.left = cx - radius;
  target.right = cx + radius;
  target.top = cy - radius;
  target.bottom = cy + radius;
  target.undoWidth = 64;
  target.undoHeight = 24;
  target.undoX = Math.max(8, target.left - 12 - target.undoWidth);
  target.undoY = cy - target.undoHeight * 0.5;
  return target;
}

export function insideBin(x: number, y: number, layout: BinLayout): boolean {
  return Math.hypot(x - layout.cx, y - layout.cy) <= layout.captureRadius;
}

export function binProximity(x: number, y: number, layout: BinLayout): number {
  const distance = Math.hypot(x - layout.cx, y - layout.cy);
  return clamp(1 - distance / Math.max(1, layout.captureRadius * 2.4), 0, 1);
}

export function isFlickToBin({
  point,
  velocity,
  layout,
  shelfHover = false,
}: {
  point: BinPoint | null;
  velocity: BinVelocity | null;
  layout: BinLayout;
  shelfHover?: boolean;
}): boolean {
  if (!point || !velocity || shelfHover) return false;
  if (insideBin(point.x, point.y, layout)) return false;
  const speed = finite(velocity.speed, Math.hypot(velocity.x, velocity.y));
  if (speed < BIN_FLICK_SPEED) return false;
  const dx = layout.cx - point.x;
  const dy = layout.cy - point.y;
  const distance = Math.hypot(dx, dy);
  if (distance < 1e-4) return false;
  const dot = (velocity.x * dx + velocity.y * dy) / (speed * distance);
  return dot > BIN_FLICK_DOT;
}

/* Six-frame ring buffer of normalised fingertip coordinates. velocity() uses
   every consecutive pair and weights by its time span, so one noisy frame
   cannot dominate the release speed. No allocation happens in push/velocity. */
export class ScreenVelocityTracker {
  readonly frames: number;
  private readonly samples: VelocitySample[];
  private readonly result: BinVelocity = { x: 0, y: 0, speed: 0 };
  private cursor = 0;
  private count = 0;

  constructor(frames = 6) {
    this.frames = Math.max(2, Math.round(finite(frames, 6)));
    this.samples = Array.from({ length: this.frames }, () => ({
      x: 0, y: 0, at: 0, valid: false,
    }));
  }

  reset(): void {
    this.cursor = 0;
    this.count = 0;
    this.result.x = 0;
    this.result.y = 0;
    this.result.speed = 0;
    for (const sample of this.samples) sample.valid = false;
  }

  push(screenX: number, screenY: number, width: number, height: number, now: number): BinVelocity {
    return this.pushNormalized(
      finite(screenX) / Math.max(1, finite(width, 1)),
      finite(screenY) / Math.max(1, finite(height, 1)),
      now,
    );
  }

  pushNormalized(sx: number, sy: number, now: number): BinVelocity {
    const sample = this.samples[this.cursor];
    sample.x = finite(sx);
    sample.y = finite(sy);
    sample.at = finite(now);
    sample.valid = true;
    this.cursor = (this.cursor + 1) % this.frames;
    this.count = Math.min(this.frames, this.count + 1);
    return this.velocity();
  }

  velocity(): BinVelocity {
    const out = this.result;
    out.x = 0;
    out.y = 0;
    out.speed = 0;
    if (this.count < 2) return out;
    const start = (this.cursor - this.count + this.frames) % this.frames;
    let previous = this.samples[start];
    let sumX = 0;
    let sumY = 0;
    let weight = 0;
    for (let i = 1; i < this.count; i += 1) {
      const sample = this.samples[(start + i) % this.frames];
      if (!sample.valid || !previous.valid) {
        previous = sample;
        continue;
      }
      const dt = (sample.at - previous.at) / 1000;
      if (dt > 1e-4) {
        sumX += ((sample.x - previous.x) / dt) * dt;
        sumY += ((sample.y - previous.y) / dt) * dt;
        weight += dt;
      }
      previous = sample;
    }
    if (weight > 0) {
      out.x = sumX / weight;
      out.y = sumY / weight;
      out.speed = Math.hypot(out.x, out.y);
    }
    return out;
  }
}

export class HoloBin {
  readonly root = new THREE.Group();
  readonly trashStack: TrashEntry[] = [];
  readonly velocity = new ScreenVelocityTracker(6);
  readonly layout: BinLayout;
  readonly hooks: BinHooks;
  active = false;
  proximity = 0;
  locked = false;
  flash = 0;

  private readonly scene: THREE.Scene;
  private readonly camera: THREE.PerspectiveCamera;
  private readonly canvas: { clientWidth: number; clientHeight: number } | null;
  private readonly overlay: BinOverlayLike | null;
  private readonly getDepth: (() => number) | null;
  private readonly capacity: number;
  private readonly rings: THREE.Mesh[] = [];
  private readonly arms: THREE.Mesh[] = [];
  private readonly shatters: ShatterAnim[] = [];
  private readonly restores: RestoreAnim[] = [];
  private readonly bursts: ParticleBurst[] = [];
  private readonly visual: BinVisualState;
  private readonly ndc = new THREE.Vector2();
  private readonly raycaster = new THREE.Raycaster();
  private readonly plane = new THREE.Plane();
  private readonly normal = new THREE.Vector3();
  private readonly anchor = new THREE.Vector3();
  private readonly world = new THREE.Vector3();
  private readonly end = new THREE.Vector3();
  private readonly spinQuat = new THREE.Quaternion();
  private viewportWidth = 1;
  private viewportHeight = 1;
  private intensity = 0;
  private spin = 0;
  private enabled = false;

  constructor({
    scene, camera, canvas = null, overlay = null, getDepth = null,
    capacity = BIN_CAPACITY, hooks = {},
  }: {
    scene: THREE.Scene;
    camera: THREE.PerspectiveCamera;
    canvas?: { clientWidth: number; clientHeight: number } | null;
    overlay?: BinOverlayLike | null;
    getDepth?: (() => number) | null;
    capacity?: number;
    hooks?: BinHooks;
  }) {
    this.scene = scene;
    this.camera = camera;
    this.canvas = canvas;
    this.overlay = overlay;
    this.getDepth = getDepth;
    this.capacity = Math.max(1, Math.round(finite(capacity, BIN_CAPACITY)));
    this.hooks = hooks;
    this.layout = computeBinLayout(1, 1);
    this.visual = {
      layout: this.layout, active: false, proximity: 0, locked: false, flash: 0, count: 0,
    };
    this.root.name = "holo-bin-v2";
    this.root.visible = false;
    scene.add(this.root);
    this._buildVortex();
    this._buildBursts();
  }

  get size(): number {
    return this.trashStack.length;
  }

  get canUndo(): boolean {
    return this.trashStack.length > 0;
  }

  get worldPosition(): THREE.Vector3 {
    return this._binWorld(this.layout, this.world);
  }

  getLayout(width: number, height: number): BinLayout {
    if (this.overlay) {
      const layout = this.overlay.getLayout(width, height);
      Object.assign(this.layout, layout);
      return this.layout;
    }
    return computeBinLayout(width, height, this.layout);
  }

  contains(x: number, y: number, width = this.viewportWidth, height = this.viewportHeight): boolean {
    const layout = this.getLayout(width, height);
    return insideBin(x, y, layout);
  }

  sampleFinger(screenX: number, screenY: number, width: number, height: number, now: number): BinVelocity {
    return this.velocity.push(screenX, screenY, width, height, now);
  }

  releaseVelocity(): BinVelocity {
    return this.velocity.velocity();
  }

  setEnabled(on: boolean): void {
    this.enabled = !!on;
    this.root.visible = this.enabled;
    this.overlay?.setEnabled?.(this.enabled);
  }

  update(now: number, dt: number, input: BinUpdateInput): void {
    const width = Math.max(1, finite(input.width, this.canvas?.clientWidth || 1));
    const height = Math.max(1, finite(input.height, this.canvas?.clientHeight || 1));
    this.viewportWidth = width;
    this.viewportHeight = height;
    this.enabled = input.enabled !== false;
    this.root.visible = this.enabled;
    this.overlay?.setEnabled?.(this.enabled);
    const layout = this.getLayout(width, height);
    const holding = !!input.holding && !!input.right;
    if (holding) {
      this.sampleFinger(input.right!.screenX, input.right!.screenY, width, height, now);
      this.proximity = binProximity(input.right!.screenX, input.right!.screenY, layout);
      this.locked = insideBin(input.right!.screenX, input.right!.screenY, layout);
    } else {
      this.velocity.reset();
      this.proximity = 0;
      this.locked = false;
    }
    this.active = holding;

    const targetIntensity = holding ? 0.35 + this.proximity * 0.65 : 0;
    this.intensity += (targetIntensity - this.intensity) * (1 - Math.exp(-8 * Math.max(0, dt)));
    this.flash = Math.max(0, this.flash - Math.max(0, dt) * 3.4);
    this.spin += Math.max(0, dt) * (0.35 + this.intensity * 4.2 + this.flash * 6);

    const center = this._binWorld(layout, this.world);
    this.root.position.copy(center);
    this.root.quaternion.copy(this.camera.quaternion);
    const depth = Math.max(0.25, this.getDepth ? this.getDepth() : 8.6);
    const visibleHeight = 2 * Math.tan(THREE.MathUtils.degToRad(this.camera.fov) * 0.5) * depth;
    const worldRadius = (layout.radius / height) * visibleHeight;
    this.root.scale.setScalar(worldRadius * (0.94 + this.intensity * 0.1 + this.flash * 0.08));
    this._updateVortex();
    this._updateShatters(now, layout);
    this._updateRestores(now);
    this._updateBursts(dt);
    this._publish(layout);
  }

  trash(
    part: BinPartLike | null,
    {
      now = 0, immediate = false, velocity = null,
    }: { now?: number; immediate?: boolean; velocity?: BinVelocity | null } = {},
  ): TrashEntry | null {
    const holder = part?.holder;
    if (!part || !holder) return null;
    const data = holder.userData || {};
    if (data.trashed) return null;
    const homeParent = data.homeParent || holder.parent || null;
    const homeTransform = this._homeTransform(holder);
    const originalScale = holder.scale.clone();
    const partName = String(part.name || data.partName || data.name || part.id || "PART");
    const entry: TrashEntry = {
      id: String(part.id || data.partId || partName),
      partName,
      mesh: holder,
      ghostMesh: data.ghost || null,
      homeParent,
      homeTransform,
      originalScale,
      part,
    };
    if (holder.parent !== this.scene) this.scene.attach(holder);
    holder.updateWorldMatrix(true, false);
    const start = holder.position.clone();
    const end = this._binWorld(this.layout, new THREE.Vector3());
    const control = start.clone().add(end).multiplyScalar(0.5);
    const direction = end.clone().sub(start);
    const normal = direction.clone().normalize().cross(this.camera.up);
    if (normal.lengthSq() > 1e-4) control.addScaledVector(normal, direction.length() * 0.16);
    data.trashed = true;
    data.shelfParked = false;
    data.manipulated = true;
    data.animationPaused = true;
    holder.visible = true;
    const anim: ShatterAnim = {
      entry,
      start,
      control,
      end,
      startQuat: holder.quaternion.clone(),
      startScale: holder.scale.clone(),
      spinSpeed: 10 + Math.min(14, velocity?.speed || 0),
      startedAt: now,
      impacted: false,
    };
    if (immediate) this._impact(anim);
    else this.shatters.push(anim);
    return entry;
  }

  undoLastTrash(now = 0): TrashEntry | null {
    const entry = this.trashStack.pop();
    if (!entry) return null;
    this._startRestore(entry, now);
    this.hooks.onPartRestored?.(entry.partName, entry);
    return entry;
  }

  restoreAll(now = 0): number {
    let count = 0;
    while (this.trashStack.length) {
      const entry = this.trashStack.pop();
      if (!entry) break;
      this._startRestore(entry, now);
      this.hooks.onPartRestored?.(entry.partName, entry);
      count += 1;
    }
    return count;
  }

  clear({ dispose = true } = {}): void {
    for (const entry of this.trashStack) {
      entry.mesh.removeFromParent();
      if (entry.ghostMesh) {
        entry.ghostMesh.visible = false;
        entry.ghostMesh.removeFromParent();
      }
      if (dispose) this._disposeObject(entry.mesh);
    }
    for (const anim of this.shatters) {
      anim.entry.mesh.removeFromParent();
      if (anim.entry.ghostMesh) {
        anim.entry.ghostMesh.visible = false;
        anim.entry.ghostMesh.removeFromParent();
      }
      if (dispose) this._disposeObject(anim.entry.mesh);
    }
    for (const restore of this.restores) {
      restore.entry.mesh.removeFromParent();
      if (dispose) this._disposeObject(restore.entry.mesh);
    }
    this.trashStack.length = 0;
    this.shatters.length = 0;
    this.restores.length = 0;
    this.active = false;
    this.proximity = 0;
    this.locked = false;
    this.flash = 0;
    this.velocity.reset();
    for (const burst of this.bursts) {
      burst.active = false;
      burst.age = burst.life;
      burst.points.visible = false;
      (burst.points.material as THREE.PointsMaterial).opacity = 0;
    }
    this.root.visible = false;
    this.overlay?.setEnabled?.(false);
  }

  private _buildVortex(): void {
    const ringSpecs = [
      { radius: 1, opacity: 0.14 },
      { radius: 0.7, opacity: 0.1 },
      { radius: 0.44, opacity: 0.08 },
    ];
    for (let i = 0; i < ringSpecs.length; i += 1) {
      const spec = ringSpecs[i];
      const material = new THREE.MeshBasicMaterial({
        color: "#ff7a3d",
        transparent: true,
        opacity: spec.opacity,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        side: THREE.DoubleSide,
      });
      const ring = new THREE.Mesh(
        new THREE.RingGeometry(spec.radius, spec.radius + 0.012, 96),
        material,
      );
      ring.renderOrder = 3;
      this.root.add(ring);
      this.rings.push(ring);
    }
    const armMaterial = new THREE.MeshBasicMaterial({
      color: "#ff335f",
      transparent: true,
      opacity: 0.16,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    for (let i = 0; i < 4; i += 1) {
      const arm = new THREE.Mesh(
        new THREE.TorusGeometry(0.84, 0.006, 4, 48, Math.PI * 0.72),
        armMaterial,
      );
      arm.rotation.z = (i / 4) * Math.PI * 2;
      arm.renderOrder = 3;
      this.root.add(arm);
      this.arms.push(arm);
    }
  }

  private _buildBursts(): void {
    for (let i = 0; i < 4; i += 1) {
      const positions = new Float32Array(BIN_PARTICLE_COUNT * 3);
      const velocities = new Float32Array(BIN_PARTICLE_COUNT * 3);
      const colors = new Float32Array(BIN_PARTICLE_COUNT * 3);
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
      geometry.setAttribute("color", new THREE.BufferAttribute(colors, 3));
      const material = new THREE.PointsMaterial({
        color: 0xffffff,
        size: 0.055,
        sizeAttenuation: true,
        transparent: true,
        opacity: 0,
        vertexColors: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        toneMapped: false,
      });
      const points = new THREE.Points(geometry, material);
      points.name = `holo-bin-burst-${i}`;
      points.visible = false;
      points.frustumCulled = false;
      this.scene.add(points);
      this.bursts.push({
        points, positions, velocities, colors,
        age: BIN_PARTICLE_LIFE_MS / 1000,
        life: BIN_PARTICLE_LIFE_MS / 1000,
        active: false,
      });
    }
  }

  private _updateVortex(): void {
    for (let i = 0; i < this.rings.length; i += 1) {
      const ring = this.rings[i];
      const direction = i % 2 ? -1 : 1;
      ring.rotation.z += 0.012 * direction * (0.4 + this.intensity * 2.8 + this.flash * 3);
      (ring.material as THREE.MeshBasicMaterial).opacity = 0.035 + this.intensity * (0.24 + i * 0.1) + this.flash * 0.2;
      ring.scale.setScalar(0.96 + Math.sin(this.spin + i) * 0.025 * this.intensity);
    }
    for (let i = 0; i < this.arms.length; i += 1) {
      const arm = this.arms[i];
      const direction = i % 2 ? -1 : 1;
      arm.rotation.z = (i / this.arms.length) * Math.PI * 2
        + this.spin * direction * (0.55 + this.intensity * 0.8);
      (arm.material as THREE.MeshBasicMaterial).opacity = 0.04 + this.intensity * 0.38 + this.flash * 0.22;
    }
  }

  private _updateShatters(now: number, layout: BinLayout): void {
    const duration = BIN_SHATTER_MS / 1000;
    for (let i = this.shatters.length - 1; i >= 0; i -= 1) {
      const anim = this.shatters[i];
      const elapsed = Math.max(0, (now - anim.startedAt) / 1000);
      const t = clamp(elapsed / duration, 0, 1);
      const ease = t * t;
      const target = this._binWorld(layout, this.end);
      anim.end.copy(target);
      anim.entry.mesh.position.lerpVectors(anim.start, anim.end, ease);
      const arc = Math.sin(t * Math.PI) * anim.start.distanceTo(anim.end) * 0.16;
      if (arc > 0) {
        this.normal.copy(anim.control).sub(anim.start).normalize();
        anim.entry.mesh.position.addScaledVector(this.normal, arc);
      }
      anim.entry.mesh.scale.copy(anim.startScale).multiplyScalar(1 - 0.98 * ease);
      this.spinQuat.setFromAxisAngle(Y_AXIS, anim.spinSpeed * elapsed);
      anim.entry.mesh.quaternion.copy(anim.startQuat).multiply(this.spinQuat);
      if (t >= 1) {
        this._impact(anim);
        this.shatters.splice(i, 1);
      }
    }
  }

  private _impact(anim: ShatterAnim): void {
    if (anim.impacted) return;
    anim.impacted = true;
    const entry = anim.entry;
    entry.mesh.visible = false;
    entry.mesh.userData.trashed = true;
    entry.mesh.userData.manipulated = false;
    entry.mesh.userData.animationPaused = true;
    if (entry.ghostMesh) entry.ghostMesh.visible = false;
    this._spawnBurst(this._binWorld(this.layout, this.world));
    this.flash = 1;
    this.trashStack.push(entry);
    while (this.trashStack.length > this.capacity) {
      const old = this.trashStack.shift();
      if (old) {
        old.mesh.removeFromParent();
        old.ghostMesh?.removeFromParent();
        this._disposeObject(old.mesh);
      }
    }
    this.hooks.onPartTrashed?.(entry.partName, entry);
  }

  private _startRestore(entry: TrashEntry, now: number): void {
    const holder = entry.mesh;
    holder.visible = true;
    holder.userData.trashed = false;
    holder.userData.manipulated = true;
    holder.userData.animationPaused = true;
    if (entry.ghostMesh) entry.ghostMesh.visible = false;
    const parent = entry.homeParent || this.scene;
    parent.attach(holder);
    const start = holder.position.clone();
    const startQuat = holder.quaternion.clone();
    const targetScale = entry.homeTransform.scale.clone();
    const startScale = entry.originalScale.clone().multiplyScalar(0.2);
    holder.scale.copy(startScale);
    this.restores.push({
      entry,
      start,
      target: entry.homeTransform.position.clone(),
      startQuat,
      targetQuat: entry.homeTransform.quaternion.clone(),
      startScale,
      targetScale,
      startedAt: now,
    });
  }

  private _updateRestores(now: number): void {
    const duration = BIN_RESTORE_MS / 1000;
    for (let i = this.restores.length - 1; i >= 0; i -= 1) {
      const restore = this.restores[i];
      const elapsed = Math.max(0, (now - restore.startedAt) / 1000);
      const t = clamp(elapsed / duration, 0, 1);
      const ease = 1 - Math.pow(1 - t, 3);
      restore.entry.mesh.position.lerpVectors(restore.start, restore.target, ease);
      restore.entry.mesh.quaternion.slerpQuaternions(restore.startQuat, restore.targetQuat, ease);
      restore.entry.mesh.scale.lerpVectors(restore.startScale, restore.targetScale, ease);
      if (t >= 1) {
        restore.entry.mesh.position.copy(restore.target);
        restore.entry.mesh.quaternion.copy(restore.targetQuat);
        restore.entry.mesh.scale.copy(restore.targetScale);
        restore.entry.mesh.userData.manipulated = false;
        restore.entry.mesh.userData.animationPaused = false;
        this.restores.splice(i, 1);
      }
    }
  }

  private _spawnBurst(world: THREE.Vector3): void {
    let burst = this.bursts.find((item) => !item.active);
    if (!burst) burst = this.bursts[0];
    burst.active = true;
    burst.age = 0;
    burst.life = BIN_PARTICLE_LIFE_MS / 1000;
    burst.points.visible = true;
    burst.points.position.copy(world);
    (burst.points.material as THREE.PointsMaterial).opacity = 1;
    for (let i = 0; i < BIN_PARTICLE_COUNT; i += 1) {
      const i3 = i * 3;
      const angle = Math.random() * Math.PI * 2;
      const speed = 0.6 + Math.random() * 2.4;
      burst.positions[i3] = 0;
      burst.positions[i3 + 1] = 0;
      burst.positions[i3 + 2] = 0;
      burst.velocities[i3] = Math.cos(angle) * speed;
      burst.velocities[i3 + 1] = Math.sin(angle) * speed * 0.72 + 0.35;
      burst.velocities[i3 + 2] = (Math.random() - 0.5) * 1.4;
      const amber = Math.random() < 0.62;
      burst.colors[i3] = amber ? 1 : 0.28;
      burst.colors[i3 + 1] = amber ? 0.34 + Math.random() * 0.3 : 0.85;
      burst.colors[i3 + 2] = amber ? 0.08 : 1;
    }
    burst.points.geometry.attributes.position.needsUpdate = true;
    burst.points.geometry.attributes.color.needsUpdate = true;
  }

  private _updateBursts(dt: number): void {
    const step = Math.max(0, dt);
    for (const burst of this.bursts) {
      if (!burst.active) continue;
      burst.age += step;
      const fade = clamp(1 - burst.age / burst.life, 0, 1);
      (burst.points.material as THREE.PointsMaterial).opacity = fade * fade;
      const drag = Math.exp(-2.8 * step);
      for (let i = 0; i < burst.positions.length; i += 3) {
        burst.velocities[i] *= drag;
        burst.velocities[i + 1] *= drag;
        burst.velocities[i + 2] *= drag;
        burst.positions[i] += burst.velocities[i] * step;
        burst.positions[i + 1] += burst.velocities[i + 1] * step;
        burst.positions[i + 2] += burst.velocities[i + 2] * step;
      }
      burst.points.geometry.attributes.position.needsUpdate = true;
      if (burst.age >= burst.life) {
        burst.active = false;
        burst.points.visible = false;
        (burst.points.material as THREE.PointsMaterial).opacity = 0;
      }
    }
  }

  private _publish(layout: BinLayout): void {
    this.visual.layout = layout;
    this.visual.active = this.active;
    this.visual.proximity = this.proximity;
    this.visual.locked = this.locked;
    this.visual.flash = this.flash;
    this.visual.count = this.trashStack.length;
    this.overlay?.update(this.visual);
  }

  private _binWorld(layout: BinLayout, out: THREE.Vector3): THREE.Vector3 {
    const width = Math.max(1, layout.width || this.viewportWidth);
    const height = Math.max(1, layout.height || this.viewportHeight);
    this.ndc.set((layout.cx / width) * 2 - 1, -(layout.cy / height) * 2 + 1);
    this.camera.getWorldDirection(this.normal);
    const depth = Math.max(0.25, this.getDepth ? this.getDepth() : 8.6);
    this.anchor.copy(this.camera.position).addScaledVector(this.normal, depth);
    this.plane.setFromNormalAndCoplanarPoint(this.normal, this.anchor);
    this.raycaster.setFromCamera(this.ndc, this.camera);
    return this.raycaster.ray.intersectPlane(this.plane, out) || out.copy(this.anchor);
  }

  private _homeTransform(holder: THREE.Object3D): TrashEntry["homeTransform"] {
    const data = holder.userData || {};
    const home = data.homeTransform || {};
    const position = data.homePosition
      ? data.homePosition.clone()
      : new THREE.Vector3().fromArray(home.position || [holder.position.x, holder.position.y, holder.position.z]);
    const quaternion = data.homeQuaternion
      ? data.homeQuaternion.clone()
      : new THREE.Quaternion().setFromEuler(new THREE.Euler(
        home.rotation?.[0] || 0,
        home.rotation?.[1] || 0,
        home.rotation?.[2] || 0,
        "YXZ",
      ));
    const scale = data.homeScale
      ? data.homeScale.clone()
      : new THREE.Vector3().fromArray(home.scale || [holder.scale.x, holder.scale.y, holder.scale.z]);
    return { position, quaternion, scale };
  }

  private _disposeObject(root: THREE.Object3D): void {
    root.traverse((node) => {
      const mesh = node as THREE.Mesh;
      mesh.geometry?.dispose();
      const material = mesh.material;
      if (Array.isArray(material)) {
        for (const item of material) item?.dispose?.();
      } else {
        material?.dispose?.();
      }
    });
  }
}
