/* Minimal right-edge holographic shelf overlay. It owns no 3D state: the
   HoloShelfView parks real holders, this class only draws the edge line, six
   bays and their crisp monospace labels. */

import { ShelfState } from "../scene/holo-shelf.js";

export class ShelfOverlay {
  constructor(capacity = 6) {
    this.state = new ShelfState(capacity);
    this.pinned = false;
    this.el = document.createElement("aside");
    this.el.id = "holo-shelf";
    this.el.setAttribute("aria-label", "Holographic part shelf");
    this.el.innerHTML = `
      <div class="shelf-edge" aria-hidden="true"></div>
      <div class="shelf-head"><span>STORAGE</span><b>6 BAY</b></div>
      <div class="shelf-bays"></div>`;
    document.body.appendChild(this.el);
    this.bayRoot = this.el.querySelector(".shelf-bays");
    this.bays = [];
    for (let i = 0; i < this.state.capacity; i += 1) {
      const bay = document.createElement("button");
      bay.className = "holo-bay";
      bay.type = "button";
      bay.dataset.bay = String(i);
      bay.innerHTML = `<i aria-hidden="true"></i><span class="bay-label">BAY ${String(i + 1).padStart(2, "0")}</span><span class="bay-name">EMPTY</span>`;
      this.bayRoot.appendChild(bay);
      this.bays.push(bay);
    }
    this.reveal(false, true);
  }

  reveal(on = true, immediate = false) {
    this.state.reveal(on);
    this.el.classList.toggle("open", !!on);
    this.el.classList.toggle("instant", !!immediate);
    if (immediate) requestAnimationFrame(() => this.el.classList.remove("instant"));
    return this.state.revealed;
  }

  get revealed() {
    return this.state.revealed;
  }

  toggle() {
    this.pinned = !this.pinned;
    this.reveal(this.pinned);
    return this.pinned;
  }

  update(state = this.state) {
    this.state = state;
    for (let i = 0; i < this.bays.length; i += 1) {
      const bay = state.bayAt(i);
      const el = this.bays[i];
      el.classList.toggle("occupied", !!bay);
      el.querySelector(".bay-name").textContent = bay?.name || "EMPTY";
    }
    return this;
  }

  centers() {
    const out = [];
    for (const bay of this.bays) {
      const rect = bay.getBoundingClientRect();
      out.push({ x: rect.left + rect.width * 0.72, y: rect.top + rect.height * 0.5 });
    }
    return out;
  }

  hitTest(x, y) {
    for (let i = 0; i < this.bays.length; i += 1) {
      const rect = this.bays[i].getBoundingClientRect();
      if (x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom) return i;
    }
    return -1;
  }

  destroy() {
    this.el.remove();
  }
}
