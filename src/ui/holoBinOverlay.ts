/* Minimal lower-right Stark disposal ring. It paints the engine state and owns
   only the undo chip; the 3D vortex and particle burst stay in holoBin.ts. */

import {
  computeBinLayout,
  type BinLayout,
  type BinOverlayLike,
  type BinVisualState,
} from "../scene/holoBin.js";

const clamp = (value: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, value));

let cachedLayout: BinLayout | null = null;
let cachedKey = "";
let cachedAt = 0;

function copyLayout(source: BinLayout, target: BinLayout): void {
  target.width = source.width;
  target.height = source.height;
  target.cx = source.cx;
  target.cy = source.cy;
  target.radius = source.radius;
  target.captureRadius = source.captureRadius;
  target.left = source.left;
  target.right = source.right;
  target.top = source.top;
  target.bottom = source.bottom;
  target.undoX = source.undoX;
  target.undoY = source.undoY;
  target.undoWidth = source.undoWidth;
  target.undoHeight = source.undoHeight;
}

/* Keep the bin out of the composer on narrow tablets. The same function feeds
   the shelf, so bay hit-testing and the visible bin never disagree. The
   composer is measured at most four times a second; frame paths stay cheap. */
export function binLayoutForViewport(
  width: number,
  height: number,
  out?: BinLayout,
): BinLayout {
  const now = typeof performance === "undefined" ? 0 : performance.now();
  const key = `${Math.round(width)}:${Math.round(height)}`;
  if (cachedLayout && key === cachedKey && now - cachedAt < 250) {
    if (out) {
      copyLayout(cachedLayout, out);
      return out;
    }
    return cachedLayout;
  }
  const target = out || computeBinLayout(width, height);
  let layout = computeBinLayout(width, height, target);
  if (typeof document !== "undefined") {
    const composer = document.getElementById("composer");
    if (composer) {
      const rect = composer.getBoundingClientRect();
      if (rect.height > 0 && layout.right > rect.left && layout.left < rect.right) {
        const bottomOffset = Math.max(0, height - rect.top + 12);
        layout = computeBinLayout(width, height, target, bottomOffset);
      }
    }
  }
  cachedLayout = { ...layout };
  cachedKey = key;
  cachedAt = now;
  return layout;
}

export class HoloBinOverlay implements BinOverlayLike {
  readonly el: HTMLElement;
  readonly undo: HTMLButtonElement;
  private readonly layout: BinLayout;
  private readonly label: HTMLElement;
  private readonly rings: SVGGElement[] = [];
  private readonly state: BinVisualState;
  private lastCx = -1;
  private lastCy = -1;
  private lastRadius = -1;
  private lastActive = false;
  private lastLocked = false;
  private lastCount = -1;
  private lastFlash = false;
  private forceVisual = true;
  private enabled = true;
  private lastRate = 0;

  constructor({ onUndo }: { onUndo?: () => void } = {}) {
    this.layout = computeBinLayout(1, 1);
    this.el = document.createElement("aside");
    this.el.id = "holo-bin-ui";
    this.el.className = "holo-bin-ui";
    this.el.setAttribute("aria-label", "Holographic disintegration bin");
    this.el.setAttribute("aria-hidden", "true");
    this.el.innerHTML = `
      <svg class="bin-svg" viewBox="0 0 200 200" aria-hidden="true">
        <g class="bin-ring bin-ring-idle">
          <circle cx="100" cy="100" r="92"></circle>
        </g>
        <g class="bin-ring bin-ring-a">
          <circle cx="100" cy="100" r="76" stroke-dasharray="4 10"></circle>
          <circle cx="100" cy="100" r="72" stroke-dasharray="1 6" opacity="0.55"></circle>
        </g>
        <g class="bin-ring bin-ring-b">
          <circle cx="100" cy="100" r="57" stroke-dasharray="22 8 5 8"></circle>
        </g>
        <g class="bin-ring bin-ring-c">
          <circle cx="100" cy="100" r="36" stroke-dasharray="2 7"></circle>
        </g>
        <g class="bin-segments">
          <path d="M100 9 L100 18 M100 182 L100 191 M9 100 L18 100 M182 100 L191 100"></path>
          <path d="M32 32 L38 38 M168 32 L162 38 M32 168 L38 162 M168 168 L162 162" opacity="0.55"></path>
        </g>
        <circle class="bin-core" cx="100" cy="100" r="13"></circle>
      </svg>
      <span class="bin-label">BIN</span>
      <button class="bin-undo" type="button" hidden>UNDO</button>`;
    document.body.appendChild(this.el);
    this.label = this.el.querySelector(".bin-label") as HTMLElement;
    this.undo = this.el.querySelector(".bin-undo") as HTMLButtonElement;
    const ringNodes = this.el.querySelectorAll(".bin-ring");
    for (let i = 0; i < ringNodes.length; i += 1) {
      this.rings.push(ringNodes[i] as SVGGElement);
    }
    this.undo.addEventListener("click", () => onUndo?.());
    this.state = {
      layout: this.layout,
      active: false,
      proximity: 0,
      locked: false,
      flash: 0,
      count: 0,
    };
    this.update(this.state);
  }

  getLayout(width: number, height: number): BinLayout {
    return binLayoutForViewport(width, height, this.layout);
  }

  setEnabled(on: boolean): void {
    if (this.enabled === !!on) return;
    this.enabled = !!on;
    this.el.classList.toggle("enabled", !!on);
    this.el.setAttribute("aria-hidden", on ? "false" : "true");
    if (!on) {
      this.el.classList.remove("armed", "locked", "flash");
      this.undo.hidden = true;
    }
    this.forceVisual = true;
  }

  update(state: BinVisualState): void {
    const layout = state.layout;
    if (
      Math.abs(layout.cx - this.lastCx) > 0.5
      || Math.abs(layout.cy - this.lastCy) > 0.5
      || Math.abs(layout.radius - this.lastRadius) > 0.5
    ) {
      this.lastCx = layout.cx;
      this.lastCy = layout.cy;
      this.lastRadius = layout.radius;
      this.el.style.left = `${layout.cx}px`;
      this.el.style.top = `${layout.cy}px`;
      this.el.style.width = `${layout.radius * 2}px`;
      this.el.style.height = `${layout.radius * 2}px`;
    }

    const flash = state.flash > 0.05;
    if (
      this.forceVisual
      || state.active !== this.lastActive
      || state.locked !== this.lastLocked
      || state.count !== this.lastCount
      || flash !== this.lastFlash
    ) {
      this.forceVisual = false;
      this.lastActive = state.active;
      this.lastLocked = state.locked;
      this.lastCount = state.count;
      this.lastFlash = flash;
      this.el.classList.toggle("armed", state.active && !state.locked);
      this.el.classList.toggle("locked", state.locked);
      this.el.classList.toggle("flash", flash);
      this.label.textContent = state.locked ? "DISCARD" : state.active ? "RELEASE" : "BIN";
      this.undo.hidden = state.count <= 0;
      if (state.count > 0) this.undo.textContent = `UNDO ${state.count}`;
      this.el.setAttribute(
        "aria-label",
        state.locked ? "Disintegration bin locked" : "Holographic disintegration bin",
      );
    }

    const proximity = clamp(state.proximity, 0, 1);
    const rate = state.active ? Math.max(1.8, 9 - proximity * 6) : 13;
    if (Math.abs(rate - this.lastRate) > 0.05) {
      this.lastRate = rate;
      for (let i = 0; i < this.rings.length; i += 1) {
        this.rings[i].style.animationDuration = `${rate + i * 1.35}s`;
      }
    }
    this.el.style.setProperty("--bin-proximity", proximity.toFixed(3));
    this.el.style.setProperty("--bin-flash", clamp(state.flash, 0, 1).toFixed(3));
  }

  destroy(): void {
    this.el.remove();
  }
}
