/* Pure Iron Man containment-bin state. The Three.js vortex and the HUD only
   read this model, so disposal and undo are testable without WebGL. */

export const BIN_ZONE = Object.freeze({ x: 0.74, y: 0.62, radius: 0.24 });
export const BIN_TOSS_SPEED = 900;

const finite = (value, fallback = 0) => (Number.isFinite(value) ? value : fallback);

export function insideBin(x, y, width, height, zone = BIN_ZONE) {
  const w = Math.max(1, finite(width, 1));
  const h = Math.max(1, finite(height, 1));
  const cx = w * (zone.x + zone.radius * 0.5);
  const cy = h * (zone.y + zone.radius * 0.5);
  const radius = Math.min(w, h) * zone.radius;
  return Math.hypot(x - cx, y - cy) <= radius && x >= w * zone.x && y >= h * zone.y;
}

export function isBinToss(point, velocity, width, height) {
  if (!point || !velocity) return false;
  if (finite(velocity.speed, Math.hypot(velocity.x || 0, velocity.y || 0)) < BIN_TOSS_SPEED) return false;
  return point.x >= width * 0.55 && point.y >= height * 0.55;
}

export class BinState {
  constructor({ capacity = 16 } = {}) {
    this.capacity = Math.max(1, Math.round(capacity) || 16);
    this.stack = [];
    this.disposed = 0;
    this.active = false;
    this.proximity = 0;
  }

  setActive(active, proximity = 0) {
    this.active = !!active;
    this.proximity = Math.min(1, Math.max(0, finite(proximity, 0)));
    return this.active;
  }

  dispose(entry) {
    if (!entry) return null;
    const item = {
      ...entry,
      id: entry.id || entry.partId || "part",
      disposedAt: Date.now(),
    };
    this.stack.push(item);
    while (this.stack.length > this.capacity) this.stack.shift();
    this.disposed += 1;
    return item;
  }

  undo() {
    return this.stack.length ? this.stack.pop() : null;
  }

  get canUndo() {
    return this.stack.length > 0;
  }

  get size() {
    return this.stack.length;
  }

  clear() {
    this.stack.length = 0;
    this.active = false;
    this.proximity = 0;
  }
}
