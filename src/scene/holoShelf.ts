/* Camera-locked six-bay staging shelf for detached hologram parts.
   The manager owns the 3D previews and the reveal hysteresis; the DOM overlay
   only supplies bay rectangles and renders the rail. update() does not allocate
   any Three.js objects. */

import * as THREE from "three";

export const SHELF_BAYS = 6;
export const SHELF_VISIBLE_AT = 0.05;
export const SHELF_LEFT_CLOSE_RATIO = 0.68;
export const SHELF_CLOSE_HOLD_MS = 500;
export const SHELF_BOTTOM_CLEARANCE = 160;

export function shelfBottomClearance(height: number): number {
  return Math.min(160, Math.max(140, height * 0.2));
}

export function shelfBayLimit(height: number): number {
  return Math.max(0, height - shelfBottomClearance(height));
}

export type ShelfHoverMode = "none" | "drop" | "occupied" | "grab";

export interface ShelfPartLike {
  id?: string;
  name?: string;
  holder: THREE.Object3D;
}

export interface ShelfBay {
  index: number;
  mesh: THREE.Object3D | null;
  partName: string;
  preShelfScale: THREE.Vector3;
  fitScale: THREE.Vector3;
  animProgress: number;
  part: ShelfPartLike | null;
  holder: THREE.Object3D | null;
  restoreParent: THREE.Object3D | null;
  restoreLocalScale: THREE.Vector3;
  previewQuat: THREE.Quaternion;
  spin: number;
}

export interface ShelfBayBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ShelfOverlayLike {
  getBayBounds(): ShelfBayBounds[];
  setOpen?(amount: number): void;
  update?(
    bays: readonly ShelfBay[],
    openAmount: number,
    hoverBay?: number,
    hoverMode?: ShelfHoverMode,
  ): void;
}

export interface ShelfFinger {
  screenX: number;
  screenY: number;
  pinching?: boolean;
}

export interface ShelfUpdateInput {
  holding: boolean;
  right?: ShelfFinger | null;
  viewportWidth: number;
  viewportHeight: number;
}

interface BayAnchor {
  position: THREE.Vector3;
  worldSize: number;
}

const Y_AXIS = new THREE.Vector3(0, 1, 0);
const clamp = (value: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, value));
const damp = (current: number, target: number, lambda: number, dt: number) =>
  target + (current - target) * Math.exp(-lambda * Math.max(0, dt));

export class HoloShelf {
  readonly capacity: number;
  readonly bays: ShelfBay[] = [];
  readonly root = new THREE.Group();
  readonly hover = { bay: -1, mode: "none" as ShelfHoverMode };
  shelfOpenAmount = 0;
  revealed = false;
  pinned = false;

  private readonly scene: THREE.Scene;
  private readonly camera: THREE.PerspectiveCamera;
  private readonly getDepth: () => number;
  private readonly overlay: ShelfOverlayLike | null;
  private readonly bounds: ShelfBayBounds[] = [];
  private readonly fallbackBounds: ShelfBayBounds[] = [];
  private readonly anchors: BayAnchor[] = [];
  private anchorsAt = -Infinity;
  private anchorsWidth = 0;
  private anchorsHeight = 0;
  private readonly worldScale = new THREE.Vector3();
  private readonly targetQuat = new THREE.Quaternion();
  private readonly spinQuat = new THREE.Quaternion();
  private readonly box = new THREE.Box3();
  private readonly size = new THREE.Vector3();
  private readonly ndc = new THREE.Vector2();
  private readonly raycaster = new THREE.Raycaster();
  private readonly plane = new THREE.Plane();
  private readonly normal = new THREE.Vector3();
  private readonly planePoint = new THREE.Vector3();
  private readonly rayPoint = new THREE.Vector3();
  private leftSince = -1;
  private viewportWidth = 1;
  private viewportHeight = 1;
  private lastPublish = "";

  constructor({
    scene,
    camera,
    overlay = null,
    getDepth = () => 8.6,
    capacity = SHELF_BAYS,
  }: {
    scene: THREE.Scene;
    camera: THREE.PerspectiveCamera;
    overlay?: ShelfOverlayLike | null;
    getDepth?: () => number;
    capacity?: number;
  }) {
    this.scene = scene;
    this.camera = camera;
    this.overlay = overlay;
    this.getDepth = getDepth;
    this.capacity = Math.max(1, Math.min(12, Math.round(capacity) || SHELF_BAYS));
    this.root.name = "holo-shelf-3d";
    this.root.visible = false;
    scene.add(camera);
    camera.add(this.root);
    for (let i = 0; i < this.capacity; i += 1) {
      this.bays.push({
        index: i,
        mesh: null,
        partName: "",
        preShelfScale: new THREE.Vector3(1, 1, 1),
        fitScale: new THREE.Vector3(1, 1, 1),
        animProgress: 0,
        part: null,
        holder: null,
        restoreParent: null,
        restoreLocalScale: new THREE.Vector3(1, 1, 1),
        previewQuat: new THREE.Quaternion(),
        spin: 0,
      });
      this.bounds.push({ x: 0, y: 0, width: 0, height: 0 });
      this.fallbackBounds.push({ x: 0, y: 0, width: 0, height: 0 });
      this.anchors.push({ position: new THREE.Vector3(), worldSize: 1 });
    }
  }

  get occupiedCount(): number {
    let count = 0;
    for (const bay of this.bays) if (bay.mesh) count += 1;
    return count;
  }

  get full(): boolean {
    return this.occupiedCount >= this.capacity;
  }

  get visible(): boolean {
    return this.shelfOpenAmount >= SHELF_VISIBLE_AT;
  }

  bayAt(index: number): ShelfBay | null {
    return Number.isInteger(index) && index >= 0 && index < this.capacity
      ? this.bays[index] : null;
  }

  has(index: number): boolean {
    return !!this.bayAt(index)?.mesh;
  }

  firstOpen(): number {
    return this.bays.findIndex((bay) => !bay.mesh);
  }

  setPinned(on = !this.pinned): boolean {
    this.pinned = !!on;
    if (this.pinned) {
      this.revealed = true;
      this.leftSince = -1;
    } else {
      this.revealed = false;
      this.leftSince = -1;
    }
    return this.pinned;
  }

  toggle(): boolean {
    return this.setPinned(!this.pinned);
  }

  close(): void {
    this.pinned = false;
    this.revealed = false;
    this.shelfOpenAmount = 0;
    this.leftSince = -1;
    this.root.visible = false;
    this.anchorsAt = -Infinity;
    this.overlay?.setOpen?.(0);
    this._publish();
  }

  /* Park a compiled part in a specific bay. The holder keeps its ghost socket
     in the assembly; only the preview object moves to the camera shelf. */
  parkPart(index: number, source: ShelfPartLike | THREE.Object3D | null): ShelfBay | null {
    const part = this._asPart(source);
    if (!part?.holder) return null;
    const bay = this.bayAt(index);
    if (!bay || bay.mesh) return null;
    const holder = part.holder;
    holder.updateWorldMatrix(true, false);
    this.camera.updateMatrixWorld(true);
    this.box.setFromObject(holder);
    this.box.getSize(this.size);
    const maxDimension = Math.max(this.size.x, this.size.y, this.size.z) || 1;
    const previewSize = this._previewWorldSize(index);
    const fitFactor = clamp(previewSize / maxDimension, 0.01, 12);
    holder.getWorldScale(this.worldScale);
    bay.preShelfScale.copy(this.worldScale);
    bay.fitScale.copy(this.worldScale).multiplyScalar(fitFactor);
    bay.part = part;
    bay.holder = holder;
    bay.mesh = holder;
    bay.partName = String(
      part.name || holder.userData.partName || holder.userData.name || part.id || "PART",
    );
    bay.animProgress = 0;
    bay.spin = 0;
    bay.restoreParent = holder.parent;
    bay.restoreLocalScale.copy(holder.scale);
    // The preview is upright in camera space; the slerp below eases the
    // captured orientation into that clean specimen pose before it spins.
    bay.previewQuat.identity();

    const data = holder.userData;
    data.shelfParked = true;
    data.manipulated = true;
    data.animationPaused = true;
    if (data.ghost) data.ghost.visible = true;
    this.root.attach(holder);
    this._publish();
    return bay;
  }

  /* Move a parked preview back into the live scene. When a fingertip is
     supplied the holder is placed under it before Step 1 starts its grab, so
     the rigid lock fuses without an offset jump. */
  retrievePart(index: number, right?: ShelfFinger | null): ShelfBay | null {
    const bay = this.bayAt(index);
    if (!bay?.holder || !bay.mesh) return null;
    const holder = bay.holder;
    holder.removeFromParent();
    const data = holder.userData;
    if (right) {
      this.scene.attach(holder);
      holder.scale.copy(bay.preShelfScale);
      this._placeAtScreen(holder, right.screenX, right.screenY);
    } else {
      if (bay.restoreParent) bay.restoreParent.attach(holder);
      else this.scene.attach(holder);
      holder.position.fromArray(data.homeTransform?.position || [0, 0, 0]);
      holder.quaternion.setFromEuler(new THREE.Euler(
        data.homeTransform?.rotation?.[0] || 0,
        data.homeTransform?.rotation?.[1] || 0,
        data.homeTransform?.rotation?.[2] || 0,
        "YXZ",
      ));
      holder.scale.copy(bay.restoreLocalScale);
    }
    data.shelfParked = false;
    data.manipulated = false;
    data.animationPaused = false;
    if (data.ghost) data.ghost.visible = true;
    this._resetBay(bay);
    this._publish();
    return bay;
  }

  /* Reassemble route: hand every preview back to the scene with its pre-shelf
     world scale. Step 1 then springs the holder to its home transform. */
  ejectAll(): number {
    let count = 0;
    for (const bay of this.bays) {
      if (!bay.holder || !bay.mesh) continue;
      const holder = bay.holder;
      holder.removeFromParent();
      this.scene.attach(holder);
      holder.scale.copy(bay.preShelfScale);
      const data = holder.userData;
      data.shelfParked = false;
      data.manipulated = true;
      data.animationPaused = true;
      if (data.ghost) data.ghost.visible = true;
      this._resetBay(bay);
      count += 1;
    }
    if (count) this._publish();
    return count;
  }

  /* Model-switch route: restore each holder to its original parent/local
     transform so the caller can dispose the whole assembly safely. */
  clear(): number {
    let count = 0;
    for (const bay of this.bays) {
      if (!bay.holder || !bay.mesh) continue;
      const holder = bay.holder;
      const data = holder.userData;
      holder.removeFromParent();
      if (bay.restoreParent) bay.restoreParent.attach(holder);
      else this.scene.attach(holder);
      holder.position.fromArray(
        data.homeTransform?.position || data.basePosition?.toArray?.() || [0, 0, 0],
      );
      holder.quaternion.setFromEuler(new THREE.Euler(
        data.homeTransform?.rotation?.[0] || 0,
        data.homeTransform?.rotation?.[1] || 0,
        data.homeTransform?.rotation?.[2] || 0,
        "YXZ",
      ));
      holder.scale.copy(bay.restoreLocalScale);
      data.shelfParked = false;
      data.manipulated = false;
      data.animationPaused = false;
      if (data.ghost) data.ghost.visible = false;
      this._resetBay(bay);
      count += 1;
    }
    if (count) this._publish();
    return count;
  }

  remove(partId: string): ShelfBay | null {
    for (const bay of this.bays) {
      if (!bay.mesh || bay.part?.id !== partId) continue;
      const holder = bay.holder;
      if (holder) {
        holder.removeFromParent();
        if (bay.restoreParent) bay.restoreParent.add(holder);
        holder.scale.copy(bay.restoreLocalScale);
        holder.userData.shelfParked = false;
        holder.userData.manipulated = false;
        holder.userData.animationPaused = false;
      }
      this._resetBay(bay);
      this._publish();
      return bay;
    }
    return null;
  }

  hitTest(x: number, y: number): number {
    const bounds = this.overlay ? this.overlay.getBayBounds() : this.bounds;
    for (let i = 0; i < bounds.length; i += 1) {
      const rect = bounds[i];
      if (x >= rect.x && x <= rect.x + rect.width && y >= rect.y && y <= rect.y + rect.height) {
        return i;
      }
    }
    return -1;
  }

  update(now: number, dt: number, input: ShelfUpdateInput): void {
    const width = Math.max(1, input.viewportWidth);
    const height = Math.max(1, input.viewportHeight);
    this.viewportWidth = width;
    this.viewportHeight = height;
    const right = input.right || null;
    const ratio = right ? clamp(right.screenX / width, 0, 1) : 0;
    this._updateReveal(now, input.holding, ratio, !!right);
    const target = this.pinned || this.revealed ? 1 : 0;
    this.shelfOpenAmount = clamp(damp(this.shelfOpenAmount, target, 9, dt), 0, 1);
    if (Math.abs(this.shelfOpenAmount - target) < 0.002) this.shelfOpenAmount = target;

    this.overlay?.setOpen?.(this.shelfOpenAmount);
    const needAnchors = this.visible || this.shelfOpenAmount > 1e-4 || this.revealed || this.pinned;
    if (needAnchors && (
      this.anchorsWidth !== width || this.anchorsHeight !== height
      || now - this.anchorsAt > 120
    )) {
      this._updateAnchors(width, height);
      this.anchorsAt = now;
      this.anchorsWidth = width;
      this.anchorsHeight = height;
    }
    this.root.visible = this.visible;

    const hoverBay = right && this.visible ? this.hitTest(right.screenX, right.screenY) : -1;
    const hoverMode: ShelfHoverMode = hoverBay < 0
      ? "none"
      : input.holding
        ? (this.has(hoverBay) ? "occupied" : "drop")
        : (this.has(hoverBay) ? "grab" : "none");
    this.hover.bay = hoverBay;
    this.hover.mode = hoverMode;
    this._publish();

    if (!this.visible) return;
    for (const bay of this.bays) {
      if (!bay.mesh) {
        bay.animProgress = 0;
        continue;
      }
      const anchor = this.anchors[bay.index];
      const alpha = 1 - Math.exp(-9 * Math.max(0, dt));
      bay.mesh.position.lerp(anchor.position, alpha);
      bay.mesh.scale.lerp(bay.fitScale, alpha);
      bay.animProgress = Math.min(1, bay.animProgress + dt * 2.6);
      if (bay.animProgress > 0.78) {
        bay.spin += dt * 0.6;
        this.spinQuat.setFromAxisAngle(Y_AXIS, bay.spin);
        this.targetQuat.copy(bay.previewQuat).multiply(this.spinQuat);
      } else {
        this.targetQuat.copy(bay.previewQuat);
      }
      bay.mesh.quaternion.slerp(this.targetQuat, alpha);
    }
  }

  private _updateReveal(now: number, holding: boolean, ratio: number, hasFinger: boolean): void {
    if (this.pinned) {
      this.revealed = true;
      this.leftSince = -1;
      return;
    }
    const enter = this.revealed ? 0.75 : 0.86;
    const near = hasFinger && ratio > (holding ? 0.75 : enter);
    if (near) {
      this.revealed = true;
      this.leftSince = -1;
      return;
    }
    if (!this.revealed) return;
    const left = !hasFinger || ratio < SHELF_LEFT_CLOSE_RATIO;
    if (!left) {
      this.leftSince = -1;
      return;
    }
    if (this.leftSince < 0) this.leftSince = now;
    if (now - this.leftSince >= SHELF_CLOSE_HOLD_MS) {
      this.revealed = false;
      this.leftSince = -1;
    }
  }

  private _updateAnchors(width: number, height: number): void {
    const overlayBounds = this.overlay ? this.overlay.getBayBounds() : null;
    const depth = Math.max(0.25, this.getDepth());
    const halfHeight = Math.tan(THREE.MathUtils.degToRad(this.camera.fov) * 0.5) * depth;
    const worldHeight = halfHeight * 2;
    const aspect = this.camera.aspect || width / height;
    const bounds = overlayBounds || this._fallbackBounds(width, height);
    for (let i = 0; i < this.capacity; i += 1) {
      const rect = bounds[i] || this.fallbackBounds[i];
      const ndcX = ((rect.x + rect.width * 0.5) / width) * 2 - 1;
      const ndcY = -(((rect.y + rect.height * 0.5) / height) * 2 - 1);
      const anchor = this.anchors[i];
      anchor.position.set(ndcX * halfHeight * aspect, ndcY * halfHeight, -depth);
      anchor.worldSize = Math.min(rect.width, rect.height) * (worldHeight / height) * 0.68;
      this.bounds[i].x = rect.x;
      this.bounds[i].y = rect.y;
      this.bounds[i].width = rect.width;
      this.bounds[i].height = rect.height;
    }
  }

  private _fallbackBounds(width: number, height: number): ShelfBayBounds[] {
    const panelWidth = clamp(width * 0.2, 150, 190);
    const top = height * 0.14;
    const bottom = height * 0.88;
    const gap = 8;
    const row = (bottom - top - gap * (this.capacity - 1)) / this.capacity;
    const open = this.shelfOpenAmount;
    for (let i = 0; i < this.capacity; i += 1) {
      const rect = this.fallbackBounds[i];
      rect.width = panelWidth;
      rect.height = Math.max(24, row);
      rect.x = width - panelWidth + (1 - open) * (panelWidth + 4);
      rect.y = top + i * (rect.height + gap);
    }
    return this.fallbackBounds;
  }

  private _previewWorldSize(index: number): number {
    const bounds = this.overlay ? this.overlay.getBayBounds() : null;
    const rect = bounds?.[index];
    if (!rect) return Math.max(0.45, this.getDepth() * 0.16);
    const depth = Math.max(0.25, this.getDepth());
    const worldHeight = 2 * Math.tan(THREE.MathUtils.degToRad(this.camera.fov) * 0.5) * depth;
    return Math.max(
      0.12,
      Math.min(rect.width, rect.height) * (worldHeight / Math.max(1, this.viewportHeight)) * 0.68,
    );
  }

  private _placeAtScreen(holder: THREE.Object3D, x: number, y: number): void {
    const width = Math.max(1, this.viewportWidth || 1);
    const height = Math.max(1, this.viewportHeight || 1);
    this.ndc.set((x / width) * 2 - 1, -(y / height) * 2 + 1);
    this.camera.getWorldDirection(this.normal);
    this.planePoint.copy(this.camera.position)
      .addScaledVector(this.normal, Math.max(0.25, this.getDepth()));
    this.plane.setFromNormalAndCoplanarPoint(this.normal, this.planePoint);
    this.raycaster.setFromCamera(this.ndc, this.camera);
    if (this.raycaster.ray.intersectPlane(this.plane, this.rayPoint)) {
      holder.position.copy(this.rayPoint);
    }
  }

  private _asPart(source: ShelfPartLike | THREE.Object3D | null): ShelfPartLike | null {
    if (!source) return null;
    if ((source as THREE.Object3D).isObject3D) {
      const object = source as THREE.Object3D;
      const holder = (object.userData?.homeTransform || !object.parent?.userData?.homeTransform)
        ? object : object.parent;
      return {
        id: String(holder.userData.partId || object.userData.partId || holder.userData.id || ""),
        name: String(holder.userData.partName || holder.userData.name || ""),
        holder,
      };
    }
    return (source as ShelfPartLike).holder ? (source as ShelfPartLike) : null;
  }

  private _resetBay(bay: ShelfBay): void {
    bay.mesh = null;
    bay.partName = "";
    bay.part = null;
    bay.holder = null;
    bay.restoreParent = null;
    bay.animProgress = 0;
    bay.spin = 0;
    bay.preShelfScale.set(1, 1, 1);
    bay.fitScale.set(1, 1, 1);
    bay.previewQuat.identity();
  }

  private _publish(): void {
    const key = `${this.hover.bay}:${this.hover.mode}:${this.occupiedCount}:${this.shelfOpenAmount.toFixed(3)}`;
    if (key === this.lastPublish) return;
    this.lastPublish = key;
    this.overlay?.update?.(
      this.bays,
      this.shelfOpenAmount,
      this.hover.bay,
      this.hover.mode,
    );
  }
}
