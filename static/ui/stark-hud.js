/* Diegetic Stark-lab HUD drawn on the existing 2D overlay canvas.
   Monochrome + ice-blue vector linework, no icons, no cards. The pure geometry
   helpers at the top are unit-tested; the class owns no DOM. */

export const HUD_ACCENT = "#7ffcff";
export const HUD_DIM = "rgba(127, 252, 255, 0.38)";
export const HUD_TEXT = "rgba(226, 250, 255, 0.84)";

export const RADIAL_SEGMENTS = Object.freeze([
  { id: "isolate", label: "ISOLATE" },
  { id: "explode", label: "EXPLODE" },
  { id: "slice", label: "SLICE" },
  { id: "voice", label: "VOICE EDIT" },
]);

export const RADIAL = Object.freeze({
  inner: 42,
  outer: 92,
  holdMs: 400,
  dwellMs: 380,
  cooldownMs: 700,
  drift: 0.055,
});

const RETICLE_AXES = Object.freeze([
  { color: "rgba(127, 252, 255, 0.9)", sx: 1.28, sy: 0.42, rot: 0, label: "X" },
  { color: "rgba(150, 255, 196, 0.8)", sx: 0.42, sy: 1.28, rot: 0, label: "Y" },
  { color: "rgba(255, 158, 232, 0.7)", sx: 1.12, sy: 1.12, rot: 0.55, label: "Z" },
]);

const clamp = (value, lo, hi) => Math.min(hi, Math.max(lo, value));
const finite = (value, fallback = 0) => (Number.isFinite(value) ? value : fallback);
const sign = (value) => (value >= 0 ? "+" : "−");

export function formatXyz(v) {
  if (!v) return "X +0.00  Y +0.00  Z +0.00";
  return ["x", "y", "z"].map((axis, i) => {
    const n = Math.abs(finite(v[i]));
    return `${axis.toUpperCase()} ${sign(finite(v[i]))}${n.toFixed(2)}`;
  }).join("  ");
}

export function formatDeg(v) {
  if (!v) return "0°";
  return ["X", "Y", "Z"].map((axis, i) => `${axis} ${Math.round(finite(v[i]))}°`).join("  ");
}

export function formatTelemetry({ confidence = 0, mode = "ORBIT", fps = 0 } = {}) {
  const pct = Math.round(clamp(finite(confidence), 0, 1) * 100);
  return {
    line: `TRACK ${String(pct).padStart(3, " ")}%  ·  ${String(mode).toUpperCase()}  ·  ${Math.round(finite(fps))} FPS`,
    confidence: pct,
  };
}

/* Segment index for an index-finger offset from the wrist. -1 is the dead
   zone in the middle (and anything outside the outer radius). */
export function segmentIndexFor(dx, dy, { inner = RADIAL.inner, outer = RADIAL.outer } = {}) {
  const x = finite(dx);
  const y = finite(dy);
  const radius = Math.hypot(x, y);
  if (radius < inner || radius > outer) return -1;
  const angle = Math.atan2(y, x);
  const shifted = (angle + Math.PI / 2 + Math.PI / 4 + Math.PI * 4) % (Math.PI * 2);
  return Math.floor(shifted / (Math.PI / 2)) % RADIAL_SEGMENTS.length;
}

export function segmentAngles(index) {
  const step = (Math.PI * 2) / RADIAL_SEGMENTS.length;
  const start = -Math.PI / 2 - step / 2 + index * step + 0.07;
  return { start, end: start + step - 0.14 };
}

export class StarkHUD {
  constructor() {
    this.telemetry = { line: "", confidence: 0 };
    this._lastTelemetry = { confidence: -1, mode: "", fps: -1 };
    this.pose = null;
    this._poseText = { xyz: "", deg: "" };
    this._poseKey = "";
    this.callout = null;
    this.reticle = null;
    this.scrub = null;
    this.beam = null;
    this.menu = {
      open: false,
      wristX: 0,
      wristY: 0,
      palmSince: 0,
      anchorX: 0,
      anchorY: 0,
      hoverIndex: -1,
      hoverSince: 0,
      cooldownUntil: 0,
    };
    this.visible = true;
  }

  setTelemetry({ confidence, mode, fps }) {
    const nextConfidence = Math.round(clamp(finite(confidence), 0, 1) * 100);
    const nextFps = Math.round(finite(fps));
    const nextMode = String(mode || "ORBIT").toUpperCase();
    if (nextConfidence === this._lastTelemetry.confidence
      && nextFps === this._lastTelemetry.fps
      && nextMode === this._lastTelemetry.mode) return;
    this._lastTelemetry = { confidence: nextConfidence, mode: nextMode, fps: nextFps };
    this.telemetry = formatTelemetry({ confidence: nextConfidence / 100, mode: nextMode, fps: nextFps });
  }

  setPose(position, rotation) {
    const key = `${Math.round(finite(position?.[0]) * 100)},${Math.round(finite(position?.[1]) * 100)},`
      + `${Math.round(finite(position?.[2]) * 100)}|${Math.round(finite(rotation?.[0]))},`
      + `${Math.round(finite(rotation?.[1]))},${Math.round(finite(rotation?.[2]))}`;
    this.pose = position ? position : null;
    if (key === this._poseKey) return;
    this._poseKey = key;
    this._poseText.xyz = position ? formatXyz(position) : "";
    this._poseText.deg = rotation ? formatDeg(rotation) : "";
  }

  setCallout(info) {
    this.callout = info || null;
  }

  setReticle(info) {
    this.reticle = info || null;
  }

  setBeam(info) {
    this.beam = info && info.active ? info : null;
  }

  setScrub(info) {
    this.scrub = info || null;
  }

  closeMenu() {
    this.menu.open = false;
    this.menu.hoverIndex = -1;
    this.menu.palmSince = 0;
  }

  /* Left open palm held steady for 400 ms opens the radial arc at the wrist.
     The right index chooses a segment; holding it for 380 ms (or pinching)
     commits. Returns a segment id once per selection. */
  updateRadial({
    wrist = null, leftGesture = "", index = null, indexGesture = "", now = 0,
  } = {}) {
    const menu = this.menu;
    if (now < menu.cooldownUntil) {
      menu.open = false;
      return null;
    }
    if (!wrist || leftGesture !== "OPEN_PALM") {
      menu.open = false;
      menu.palmSince = 0;
      menu.hoverIndex = -1;
      return null;
    }
    if (!menu.open) {
      const drift = Math.hypot(wrist.x - menu.anchorX, wrist.y - menu.anchorY);
      if (!menu.palmSince || drift > RADIAL.drift) {
        menu.anchorX = wrist.x;
        menu.anchorY = wrist.y;
        menu.palmSince = now;
        menu.hoverIndex = -1;
        return null;
      }
      if (now - menu.palmSince < RADIAL.holdMs) return null;
      menu.open = true;
      menu.wristX = wrist.x;
      menu.wristY = wrist.y;
    }

    if (!index) {
      menu.hoverIndex = -1;
      return null;
    }
    const index$ = segmentIndexFor(index.x - menu.wristX, index.y - menu.wristY);
    if (index$ !== menu.hoverIndex) {
      menu.hoverIndex = index$;
      menu.hoverSince = now;
      return null;
    }
    if (index$ < 0) return null;
    const committed = now - menu.hoverSince >= RADIAL.dwellMs || indexGesture === "PINCH_GRAB";
    if (!committed) return null;
    const id = RADIAL_SEGMENTS[index$].id;
    menu.cooldownUntil = now + RADIAL.cooldownMs;
    menu.open = false;
    menu.hoverIndex = -1;
    menu.palmSince = 0;
    return id;
  }

  draw(ctx, width, height, now = 0) {
    if (!this.visible || !ctx) return;
    ctx.save();
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    this._drawTelemetry(ctx, width);
    if (this.beam) this._drawBeam(ctx);
    if (this.callout) this._drawCallout(ctx);
    if (this.reticle) this._drawReticle(ctx, now);
    if (this.scrub) this._drawScrub(ctx, width);
    if (this.menu.open) this._drawRadial(ctx);
    ctx.restore();
  }

  _drawTelemetry(ctx, width) {
    const line = this.telemetry.line;
    if (!line) return;
    ctx.font = "600 10px 'JetBrains Mono', monospace";
    ctx.textAlign = "right";
    ctx.fillStyle = HUD_DIM;
    ctx.fillText(line, width - 26, 66);
    if (this._poseText.xyz) {
      ctx.fillStyle = HUD_TEXT;
      ctx.fillText(this._poseText.xyz, width - 26, 82);
      if (this._poseText.deg) ctx.fillText(this._poseText.deg, width - 26, 96);
    }
    ctx.strokeStyle = "rgba(127, 252, 255, 0.18)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(width - 268, 72);
    ctx.lineTo(width - 26, 72);
    ctx.stroke();
  }

  _drawBeam(ctx) {
    const beam = this.beam;
    ctx.save();
    ctx.strokeStyle = "rgba(127, 252, 255, 0.28)";
    ctx.lineWidth = 1;
    ctx.setLineDash([5, 7]);
    ctx.beginPath();
    ctx.moveTo(beam.x1, beam.y1);
    ctx.lineTo(beam.x2, beam.y2);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.strokeStyle = "rgba(127, 252, 255, 0.72)";
    ctx.beginPath();
    ctx.arc(beam.x1, beam.y1, 3, 0, Math.PI * 2);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(beam.x2 - 5, beam.y2);
    ctx.lineTo(beam.x2 + 5, beam.y2);
    ctx.moveTo(beam.x2, beam.y2 - 5);
    ctx.lineTo(beam.x2, beam.y2 + 5);
    ctx.stroke();
    ctx.restore();
  }

  _drawCallout(ctx) {
    const info = this.callout;
    const x = info.x;
    const y = info.y;
    const bx = clamp(x + 54, 16, ctx.canvas.clientWidth - 220);
    const by = clamp(y - 46, 40, ctx.canvas.clientHeight - 90);
    ctx.strokeStyle = HUD_ACCENT;
    ctx.globalAlpha = 0.75;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.lineTo(bx - 12, by + 8);
    ctx.lineTo(bx, by + 8);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(x, y, 3.2, 0, Math.PI * 2);
    ctx.stroke();
    ctx.globalAlpha = 1;

    ctx.font = "600 10px 'JetBrains Mono', monospace";
    ctx.textAlign = "left";
    ctx.fillStyle = HUD_ACCENT;
    ctx.fillText(info.name || info.id, bx + 8, by);
    ctx.font = "400 9px 'JetBrains Mono', monospace";
    ctx.fillStyle = HUD_DIM;
    ctx.fillText(`${info.id}${info.role ? " · " + info.role : ""}`, bx + 8, by + 14);
    if (info.local) ctx.fillText(`LOC ${info.local}`, bx + 8, by + 28);
    if (info.dims) ctx.fillText(`SIZE ${info.dims}`, bx + 8, by + 42);
    ctx.strokeStyle = "rgba(127, 252, 255, 0.25)";
    ctx.beginPath();
    ctx.moveTo(bx + 8, by + 48);
    ctx.lineTo(bx + 196, by + 48);
    ctx.stroke();
  }

  _drawReticle(ctx, now) {
    const r = this.reticle;
    const pulse = 0.72 + 0.14 * Math.sin(now / 320);
    ctx.save();
    ctx.translate(r.x, r.y);
    ctx.strokeStyle = HUD_ACCENT;
    ctx.globalAlpha = 0.8 * pulse;
    ctx.lineWidth = 1.1;
    ctx.beginPath();
    ctx.arc(0, 0, r.radius, 0, Math.PI * 2);
    ctx.stroke();

    ctx.globalAlpha = 0.5;
    for (let i = 0; i < 4; i += 1) {
      const a = (i / 4) * Math.PI * 2;
      ctx.beginPath();
      ctx.moveTo(Math.cos(a) * (r.radius - 7), Math.sin(a) * (r.radius - 7));
      ctx.lineTo(Math.cos(a) * (r.radius + 7), Math.sin(a) * (r.radius + 7));
      ctx.stroke();
    }

    ctx.font = "600 9px 'JetBrains Mono', monospace";
    ctx.textAlign = "center";
    for (const axis of RETICLE_AXES) {
      const rx = r.radius * axis.sx;
      const ry = r.radius * axis.sy;
      ctx.globalAlpha = 0.42 * pulse;
      ctx.strokeStyle = axis.color;
      ctx.beginPath();
      ctx.ellipse(0, 0, rx, ry, axis.rot, 0, Math.PI * 2);
      ctx.stroke();
      ctx.globalAlpha = 0.6;
      ctx.fillStyle = axis.color;
      ctx.fillText(axis.label, Math.cos(axis.rot) * rx, Math.sin(axis.rot) * ry - 3);
    }
    if (r.snap) {
      ctx.globalAlpha = 0.75;
      ctx.fillStyle = HUD_ACCENT;
      ctx.font = "600 9px 'JetBrains Mono', monospace";
      ctx.textAlign = "left";
      ctx.fillText(r.snap, 12, -r.radius - 10);
    }
    ctx.restore();
  }

  _drawScrub(ctx, width) {
    const s = this.scrub;
    const x = width / 2;
    const y = ctx.canvas.clientHeight - 74;
    const w = Math.min(320, width * 0.34);
    ctx.strokeStyle = "rgba(127, 252, 255, 0.35)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(x - w / 2, y);
    ctx.lineTo(x + w / 2, y);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(x - w / 2 + w * s.value, y - 6);
    ctx.lineTo(x - w / 2 + w * s.value, y + 6);
    ctx.stroke();
    ctx.font = "600 10px 'JetBrains Mono', monospace";
    ctx.textAlign = "center";
    ctx.fillStyle = HUD_TEXT;
    ctx.fillText(`${s.label} ${Math.round(s.value * 100)}%`, x, y - 14);
  }

  _drawRadial(ctx) {
    const menu = this.menu;
    ctx.save();
    ctx.translate(menu.wristX, menu.wristY);
    ctx.font = "600 9px 'JetBrains Mono', monospace";
    ctx.textAlign = "center";
    const step = (Math.PI * 2) / RADIAL_SEGMENTS.length;
    for (let i = 0; i < RADIAL_SEGMENTS.length; i += 1) {
      const start = -Math.PI / 2 - step / 2 + i * step + 0.07;
      const end = start + step - 0.14;
      const active = i === menu.hoverIndex;
      ctx.beginPath();
      ctx.arc(0, 0, RADIAL.outer, start, end);
      ctx.arc(0, 0, RADIAL.inner, end, start, true);
      ctx.closePath();
      ctx.fillStyle = active ? "rgba(127, 252, 255, 0.16)" : "rgba(5, 18, 26, 0.42)";
      ctx.fill();
      ctx.strokeStyle = active ? HUD_ACCENT : "rgba(127, 252, 255, 0.35)";
      ctx.lineWidth = active ? 1.4 : 1;
      ctx.stroke();
      const angle = (start + end) / 2;
      const radius = (RADIAL.inner + RADIAL.outer) * 0.62;
      ctx.fillStyle = active ? HUD_ACCENT : HUD_TEXT;
      ctx.fillText(RADIAL_SEGMENTS[i].label, Math.cos(angle) * radius, Math.sin(angle) * radius + 3);
    }
    ctx.strokeStyle = "rgba(127, 252, 255, 0.22)";
    ctx.beginPath();
    ctx.arc(0, 0, 3.2, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
  }
}
