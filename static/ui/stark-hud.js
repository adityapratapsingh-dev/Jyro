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
    this.aimReticle = null;
    this.scrub = null;
    this.beam = null;
    this.caliper = null;
    this.fingertips = [];
    this.diagnostic = "HOLOGRAM";
    this.integrity = 100;
    this.handLock = 0;
    this.rightInset = 0;
    this.jarvis = { transcript: "JARVIS standby", level: 0, listening: false };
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

  setRightInset(value) {
    this.rightInset = Math.max(0, Number(value) || 0);
    return this;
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

  setAimReticle(info) {
    this.aimReticle = info || null;
  }

  setBeam(info) {
    this.beam = info && info.active ? info : null;
  }

  setScrub(info) {
    this.scrub = info || null;
  }

  setDiagnostic(mode, integrity = 100) {
    this.diagnostic = String(mode || "HOLOGRAM");
    this.integrity = Math.round(clamp(finite(integrity, 100), 0, 100));
  }

  setHandLock(value) {
    this.handLock = clamp(finite(value), 0, 1);
  }

  setCaliper(info) {
    this.caliper = info || null;
  }

  setFingertips(points) {
    this.fingertips = Array.isArray(points) ? points : [];
  }

  setJarvis({ transcript = "", level = 0, listening = false } = {}) {
    const next = String(transcript || "JARVIS standby").slice(0, 120);
    if (next !== this.jarvis.transcript) this.jarvis.transcript = next;
    this.jarvis.level = clamp(finite(level), 0, 1);
    this.jarvis.listening = !!listening;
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
    if (this.aimReticle) this._drawAimReticle(ctx, now);
    if (this.fingertips.length) this._drawFingertips(ctx, now);
    if (this.caliper) this._drawCaliper(ctx);
    if (this.scrub) this._drawScrub(ctx, width);
    if (this.menu.open) this._drawRadial(ctx);
    this._drawJarvis(ctx, width, ctx.canvas.clientHeight, now);
    ctx.restore();
  }

  _drawTelemetry(ctx, width) {
    const line = this.telemetry.line;
    if (!line) return;
    const right = Math.max(26, width - 26 - this.rightInset);
    ctx.font = "600 10px 'JetBrains Mono', monospace";
    ctx.textAlign = "right";
    ctx.fillStyle = HUD_DIM;
    ctx.fillText(line, right, 66);
    if (this._poseText.xyz) {
      ctx.fillStyle = HUD_TEXT;
      ctx.fillText(this._poseText.xyz, right, 82);
      if (this._poseText.deg) ctx.fillText(this._poseText.deg, right, 96);
    }
    ctx.strokeStyle = "rgba(127, 252, 255, 0.18)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(Math.max(0, right - 242), 72);
    ctx.lineTo(right, 72);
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

  _drawAimReticle(ctx, now) {
    const aim = this.aimReticle;
    if (!aim) return;
    const state = aim.state || "idle";
    const pulse = 0.78 + 0.12 * Math.sin(now / 260);
    const radius = state === "lock" ? 10 : state === "hover" ? 14 : 22;
    const color = state === "lock" ? "#e9ffff" : state === "hover" ? "#bffcff" : "rgba(127, 252, 255, 0.78)";
    ctx.save();
    ctx.translate(aim.x, aim.y);
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.globalAlpha = state === "idle" ? pulse : 1;
    ctx.lineWidth = state === "lock" ? 2.2 : state === "hover" ? 1.7 : 1;
    if (state === "lock") {
      ctx.beginPath();
      ctx.arc(0, 0, radius, 0, Math.PI * 2);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(0, 0, radius + 4, -0.55, 0.55);
      ctx.arc(0, 0, radius + 4, Math.PI - 0.55, Math.PI + 0.55);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(-radius, 0);
      ctx.lineTo(radius, 0);
      ctx.moveTo(0, -radius);
      ctx.lineTo(0, radius);
      ctx.stroke();
    } else {
      ctx.beginPath();
      ctx.arc(0, 0, radius, 0, Math.PI * 2);
      ctx.stroke();
      for (let i = 0; i < 4; i += 1) {
        const a = (i / 4) * Math.PI * 2;
        const inner = radius + 3;
        const outer = inner + (state === "hover" ? 7 : 5);
        ctx.beginPath();
        ctx.moveTo(Math.cos(a) * inner, Math.sin(a) * inner);
        ctx.lineTo(Math.cos(a) * outer, Math.sin(a) * outer);
        ctx.stroke();
      }
      if (state === "hover") {
        ctx.beginPath();
        ctx.arc(0, 0, 2, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    if (aim.label && state !== "idle") {
      ctx.font = "600 9px 'JetBrains Mono', monospace";
      ctx.textAlign = "center";
      ctx.globalAlpha = 0.92;
      ctx.fillText(String(aim.label).slice(0, 32), 0, -radius - 12);
    }
    ctx.restore();
  }

  _drawFingertips(ctx, now) {
    for (let i = 0; i < this.fingertips.length; i += 1) {
      const point = this.fingertips[i];
      if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) continue;
      const pulse = 0.65 + 0.25 * Math.sin(now / 240 + i);
      ctx.save();
      ctx.translate(point.x, point.y);
      ctx.strokeStyle = point.color || HUD_ACCENT;
      ctx.globalAlpha = pulse;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.arc(0, 0, 13, 0, Math.PI * 2);
      ctx.stroke();
      for (let k = 0; k < 4; k += 1) {
        const a = (k / 4) * Math.PI * 2 + now / 900;
        ctx.beginPath();
        ctx.moveTo(Math.cos(a) * 16, Math.sin(a) * 16);
        ctx.lineTo(Math.cos(a) * 21, Math.sin(a) * 21);
        ctx.stroke();
      }
      ctx.globalAlpha = 0.9;
      ctx.font = "600 8px 'JetBrains Mono', monospace";
      ctx.textAlign = "center";
      ctx.fillStyle = point.color || HUD_ACCENT;
      ctx.fillText(point.label || "", 0, -23);
      ctx.restore();
    }
  }

  _drawCaliper(ctx) {
    const c = this.caliper;
    const x0 = Math.min(c.x0, c.x1);
    const y0 = Math.min(c.y0, c.y1);
    const x1 = Math.max(c.x0, c.x1);
    const y1 = Math.max(c.y0, c.y1);
    const tick = 9;
    ctx.save();
    ctx.strokeStyle = "rgba(127, 252, 255, 0.65)";
    ctx.lineWidth = 1;
    const corners = [[x0, y0, 1, 1], [x1, y0, -1, 1], [x0, y1, 1, -1], [x1, y1, -1, -1]];
    for (const [x, y, sx, sy] of corners) {
      ctx.beginPath();
      ctx.moveTo(x + sx * tick, y);
      ctx.lineTo(x, y);
      ctx.lineTo(x, y + sy * tick);
      ctx.stroke();
    }
    ctx.font = "600 9px 'JetBrains Mono', monospace";
    ctx.textAlign = "left";
    ctx.fillStyle = HUD_DIM;
    if (c.label) ctx.fillText(c.label, x0, y0 - 8);
    ctx.restore();
  }

  _drawJarvis(ctx, width, height, now) {
    const y = Math.max(150, height - 224);
    const w = Math.min(360, width * 0.46);
    const x = width / 2;
    ctx.save();
    ctx.textAlign = "center";
    ctx.font = "600 9.5px 'JetBrains Mono', monospace";
    ctx.fillStyle = this.jarvis.listening ? HUD_ACCENT : HUD_DIM;
    ctx.fillText((this.jarvis.transcript || "JARVIS standby").toUpperCase(), x, y - 14);

    const bars = 18;
    const gap = 3;
    const barW = 2.2;
    const total = bars * (barW + gap);
    const level = Math.max(0.08, this.jarvis.level);
    for (let i = 0; i < bars; i += 1) {
      const phase = Math.sin(now / 150 + i * 0.7) * 0.5 + 0.5;
      const envelope = 0.35 + 0.65 * Math.sin((i / (bars - 1)) * Math.PI);
      const h = 2 + level * 18 * phase * envelope;
      ctx.fillStyle = i === Math.floor(bars / 2) ? HUD_ACCENT : "rgba(127, 252, 255, 0.44)";
      ctx.fillRect(x - total / 2 + i * (barW + gap), y + 10 - h, barW, h);
    }
    ctx.strokeStyle = "rgba(127, 252, 255, 0.18)";
    ctx.beginPath();
    ctx.moveTo(x - w / 2, y + 16);
    ctx.lineTo(x + w / 2, y + 16);
    ctx.stroke();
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
