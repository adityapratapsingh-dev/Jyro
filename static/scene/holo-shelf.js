/* Pure six-bay staging shelf state. The Three.js preview and the DOM overlay
   both read this model, so parking/retrieval is testable without a browser. */

export const SHELF_BAYS = 6;

export class ShelfState {
  constructor(capacity = SHELF_BAYS) {
    this.capacity = Math.max(1, Math.min(12, Math.round(capacity) || SHELF_BAYS));
    this.bays = new Array(this.capacity).fill(null);
    this.revealed = false;
  }

  reveal(on = true) {
    const next = !!on;
    const changed = next !== this.revealed;
    this.revealed = next;
    return changed;
  }

  get openCount() {
    return this.bays.reduce((count, bay) => count + (bay ? 0 : 1), 0);
  }

  get occupiedCount() {
    return this.capacity - this.openCount;
  }

  get full() {
    return this.openCount === 0;
  }

  firstOpen() {
    return this.bays.indexOf(null);
  }

  bayAt(index) {
    return Number.isInteger(index) && index >= 0 && index < this.capacity ? this.bays[index] : null;
  }

  has(index) {
    return !!this.bayAt(index);
  }

  /* Park an item. Without an explicit bay the first free slot is used. */
  park(item, index = this.firstOpen()) {
    if (!item || !Number.isInteger(index) || index < 0 || index >= this.capacity) return null;
    if (this.bays[index]) return null;
    this.bays[index] = { ...item, bay: index, parkedAt: Date.now() };
    return this.bays[index];
  }

  retrieve(index) {
    const bay = this.bayAt(index);
    if (!bay) return null;
    this.bays[index] = null;
    return bay;
  }

  swap(index, item) {
    if (!this.has(index) || !item) return null;
    const previous = this.bays[index];
    this.bays[index] = { ...item, bay: index, parkedAt: Date.now() };
    return previous;
  }

  clear() {
    this.bays.fill(null);
  }

  toJSON() {
    return {
      revealed: this.revealed,
      capacity: this.capacity,
      bays: this.bays.map((bay) => (bay ? { ...bay } : null)),
    };
  }
}

/* y in CSS pixels -> bay index. The overlay reserves the middle 72% of the
   screen height for six equal rows. Returns -1 outside the shelf. */
export function shelfBayAtY(y, height, top = 0.12, bottom = 0.88) {
  const h = Math.max(1, Number(height) || 1);
  const t = top * h;
  const b = bottom * h;
  if (y < t || y > b) return -1;
  const index = Math.floor(((y - t) / Math.max(1, b - t)) * SHELF_BAYS);
  return Math.max(0, Math.min(SHELF_BAYS - 1, index));
}
