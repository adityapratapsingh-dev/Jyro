/* Minimal right-edge staging rail. The manager decides what is open and what
   is hovered; this class only paints the edge, six frames and their labels. */

import { binLayoutForViewport } from "./holoBinOverlay.js";
import {
  shelfBayLimit,
  type ShelfBay,
  type ShelfBayBounds,
  type ShelfHoverMode,
  type ShelfOverlayLike,
} from "../scene/holoShelf.js";

const BAY_COUNT = 6;
const clamp = (value: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, value));

export class HoloShelfOverlay implements ShelfOverlayLike {
  readonly el: HTMLElement;
  readonly bays: HTMLButtonElement[] = [];
  private readonly bayRoot: HTMLElement;
  private readonly pillCount: HTMLElement;
  private readonly bounds: ShelfBayBounds[] = [];
  private openAmount = 0;
  private lastOpenClass = false;
  private lastOccupied = -1;
  private lastHover = -1;
  private lastHoverMode: ShelfHoverMode = "none";
  private lastPadding = -1;

  constructor({ capacity = BAY_COUNT, onActivate }: {
    capacity?: number;
    onActivate?: (index: number) => void;
  } = {}) {
    this.el = document.createElement("aside");
    this.el.id = "holo-shelf";
    this.el.className = "holo-v2";
    this.el.setAttribute("aria-label", "Holographic staging shelf");
    this.el.innerHTML = `
      <div class="shelf-edge" aria-hidden="true"></div>
      <div class="shelf-pill" aria-live="polite"><b>0</b><span>/6</span></div>
      <div class="shelf-head"><span>SPECIMEN STAGING</span><b>06 BAY</b></div>
      <div class="shelf-bays"></div>`;
    document.body.appendChild(this.el);
    this.bayRoot = this.el.querySelector(".shelf-bays") as HTMLElement;
    const pill = this.el.querySelector(".shelf-pill");
    this.pillCount = pill?.querySelector("b") as HTMLElement;
    const count = clamp(Math.round(capacity) || BAY_COUNT, 1, 12);
    for (let i = 0; i < count; i += 1) {
      const bay = document.createElement("button");
      bay.type = "button";
      bay.className = "holo-bay";
      bay.dataset.bay = String(i);
      bay.setAttribute("aria-label", `Bay ${String(i + 1).padStart(2, "0")}`);
      bay.innerHTML = `
        <span class="bay-index">${String(i + 1).padStart(2, "0")}</span>
        <span class="bay-frame" aria-hidden="true"></span>
        <span class="bay-name">EMPTY</span>
        <span class="bay-hint" aria-hidden="true"></span>`;
      bay.addEventListener("click", () => onActivate?.(i));
      this.bayRoot.appendChild(bay);
      this.bays.push(bay);
      this.bounds.push({ x: 0, y: 0, width: 0, height: 0 });
    }
    this.setOpen(0);
    this.updateBays([], 0, -1, "none");
  }

  setOpen(amount: number): void {
    this.openAmount = clamp(amount, 0, 1);
    const offset = (1 - this.openAmount) * 100;
    this.el.style.transform = `translateX(calc(${offset.toFixed(3)}% - 2px))`;
    this.el.style.opacity = String(0.58 + this.openAmount * 0.42);
    const open = this.openAmount > 0.05;
    if (open !== this.lastOpenClass) {
      this.lastOpenClass = open;
      this.el.classList.toggle("open", open);
    }
    this.el.classList.toggle("active", this.openAmount > 0.52);
    this.el.style.pointerEvents = this.openAmount > 0.52 ? "auto" : "none";
    if (typeof document !== "undefined" && document.body) {
      document.body.classList.toggle("shelf-open", this.openAmount > 0.12);
    }
    this.el.setAttribute("aria-hidden", open ? "false" : "true");
  }

  update(
    bays: readonly ShelfBay[],
    openAmount: number,
    hoverBay = -1,
    hoverMode: ShelfHoverMode = "none",
  ): void {
    this.syncBottomClearance();
    this.updateBays(bays, openAmount, hoverBay, hoverMode);
  }

  private syncBottomClearance(): void {
    if (typeof window === "undefined") return;
    const height = window.innerHeight;
    if (!height) return;
    const bin = binLayoutForViewport(window.innerWidth, height);
    const limit = Math.min(shelfBayLimit(height), bin.top - 10);
    const padding = Math.max(0, Math.round(height - limit));
    if (padding !== this.lastPadding) {
      this.lastPadding = padding;
      this.el.style.paddingBottom = `${padding}px`;
    }
  }

  private updateBays(
    bays: readonly ShelfBay[],
    openAmount: number,
    hoverBay: number,
    hoverMode: ShelfHoverMode,
  ): void {
    let occupied = 0;
    for (let i = 0; i < this.bays.length; i += 1) {
      const bay = bays[i];
      const el = this.bays[i];
      const name = bay?.partName || "EMPTY";
      const has = !!bay?.mesh;
      if (has) occupied += 1;
      el.classList.toggle("occupied", has);
      el.classList.toggle("empty", !has);
      const nameEl = el.querySelector(".bay-name");
      if (nameEl && nameEl.textContent !== name) nameEl.textContent = name;
      const hint = el.querySelector(".bay-hint");
      if (hint) hint.textContent = "";
    }
    if (this.pillCount) this.pillCount.textContent = String(occupied);
    this.el.classList.toggle("has-parts", occupied > 0);
    this.el.style.setProperty("--shelf-count", String(occupied));
    this.lastOccupied = occupied;

    if (hoverBay >= 0 && this.bays[hoverBay]) this.setHover(hoverBay, hoverMode);
    else this.setHover(-1, "none");
    this.setOpen(openAmount);
  }

  setHover(index: number, mode: ShelfHoverMode): void {
    if (index === this.lastHover && mode === this.lastHoverMode) return;
    this.lastHover = index;
    this.lastHoverMode = mode;
    for (const el of this.bays) {
      el.classList.remove("hover-drop", "hover-grab", "hover-occupied");
    }
    const el = this.bays[index];
    if (!el) return;
    if (mode === "drop") el.classList.add("hover-drop");
    else if (mode === "grab") el.classList.add("hover-grab");
    else if (mode === "occupied") el.classList.add("hover-occupied");
    const hint = el.querySelector(".bay-hint");
    if (hint) {
      hint.textContent = mode === "drop" ? "DROP"
        : mode === "grab" ? "GRAB"
          : mode === "occupied" ? "OCCUPIED" : "";
    }
  }

  getBayBounds(): ShelfBayBounds[] {
    this.syncBottomClearance();
    const height = typeof window === "undefined" ? 0 : window.innerHeight;
    const bin = height > 0 ? binLayoutForViewport(window.innerWidth, height) : null;
    const limit = height > 0
      ? Math.min(shelfBayLimit(height), bin ? bin.top - 10 : Infinity)
      : Infinity;
    for (let i = 0; i < this.bays.length; i += 1) {
      const rect = this.bays[i].getBoundingClientRect();
      const target = this.bounds[i];
      target.x = rect.left;
      target.y = rect.top;
      target.width = rect.width;
      target.height = Math.max(0, Math.min(rect.bottom, limit) - rect.top);
    }
    return this.bounds;
  }

  hitTest(x: number, y: number): number {
    const bounds = this.getBayBounds();
    for (let i = 0; i < bounds.length; i += 1) {
      const rect = bounds[i];
      if (x >= rect.x && x <= rect.x + rect.width && y >= rect.y && y <= rect.y + rect.height) {
        return i;
      }
    }
    return -1;
  }

  get occupiedCount(): number {
    return this.lastOccupied;
  }

  get isOpen(): boolean {
    return this.openAmount > 0.05;
  }

  destroy(): void {
    this.el.remove();
  }
}
