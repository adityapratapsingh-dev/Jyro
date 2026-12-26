/* Procedural hologram feedback: pure Web Audio, no audio files. Muted until the
   first user gesture resumes the context. Allocation happens on an event, never
   in the render loop. */

export const SYNTH_DEFAULTS = Object.freeze({
  master: 0.22,
  hoverHz: [1700, 2700],
  clickMs: 24,
  lockHz: 132,
  lockMs: 260,
  sweepMs: 620,
});

const finite = (value, fallback = 0) => (Number.isFinite(value) ? value : fallback);

export function gainEnvelope(peak, ms, sampleMs) {
  const span = Math.max(1, finite(ms, 1));
  const at = Math.min(span, Math.max(0, finite(sampleMs)));
  return Math.max(0.0001, finite(peak) * (1 - at / span) ** 2);
}

export function sweepFrequency(progress, { from = 420, to = 2400 } = {}) {
  const t = Math.min(1, Math.max(0, finite(progress)));
  return from + (to - from) * Math.sin(Math.PI * t);
}

export class HologramSynth {
  constructor({ master = SYNTH_DEFAULTS.master } = {}) {
    this.masterLevel = Math.min(1, Math.max(0, finite(master, SYNTH_DEFAULTS.master)));
    this.enabled = true;
    this.ctx = null;
    this.master = null;
    this.noise = null;
    this.lastHoverAt = 0;
    const scope = /** @type {any} */ (typeof window !== "undefined" ? window : {});
    this.available = !!(scope.AudioContext || scope.webkitAudioContext);
  }

  setEnabled(on) {
    this.enabled = !!on;
    if (!this.enabled && this.ctx) {
      this.master.gain.setTargetAtTime(0.0001, this.ctx.currentTime, 0.02);
    } else if (this.enabled && this.ctx) {
      this.master.gain.setTargetAtTime(this.masterLevel, this.ctx.currentTime, 0.02);
    }
  }

  toggle() {
    this.setEnabled(!this.enabled);
    return this.enabled;
  }

  /* Called from a real click/keydown; browsers refuse to start audio before. */
  unlock() {
    if (!this.available) return false;
    if (!this.ctx) {
      const scope = /** @type {any} */ (window);
      const Ctor = scope.AudioContext || scope.webkitAudioContext;
      this.ctx = new Ctor();
      this.master = this.ctx.createGain();
      this.master.gain.value = this.enabled ? this.masterLevel : 0.0001;
      this.master.connect(this.ctx.destination);
    }
    if (this.ctx.state === "suspended") this.ctx.resume().catch(() => {});
    return true;
  }

  _ready() {
    return this.available && this.enabled && this.ctx && this.master && this.ctx.state === "running";
  }

  /**
   * @param {{ type?: string, from?: number, to?: number, gain?: number, ms?: number, delay?: number }} spec
   */
  _tone({ type = "sine", from = 440, to = from, gain = 0.02, ms = 30, delay = 0 }) {
    if (!this._ready()) return;
    const now = this.ctx.currentTime + delay;
    const osc = this.ctx.createOscillator();
    const env = this.ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(from, now);
    if (to && to !== from) osc.frequency.exponentialRampToValueAtTime(to, now + ms / 1000);
    env.gain.setValueAtTime(0.0001, now);
    env.gain.exponentialRampToValueAtTime(Math.max(0.0002, gain), now + 0.008);
    env.gain.exponentialRampToValueAtTime(0.0001, now + ms / 1000);
    osc.connect(env);
    env.connect(this.master);
    osc.start(now);
    osc.stop(now + ms / 1000 + 0.02);
  }

  hover(now = 0) {
    if (now && now - this.lastHoverAt < 55) return;
    this.lastHoverAt = now;
    const [from, to] = SYNTH_DEFAULTS.hoverHz;
    this._tone({ type: "sine", from, to, gain: 0.022, ms: SYNTH_DEFAULTS.clickMs });
  }

  snap() {
    this._tone({ type: "triangle", from: 2400, to: 3100, gain: 0.03, ms: 20 });
    this._tone({ type: "sine", from: 1550, to: 1900, gain: 0.018, ms: 30, delay: 0.03 });
  }

  lock() {
    this._tone({ type: "sine", from: SYNTH_DEFAULTS.lockHz, gain: 0.085, ms: SYNTH_DEFAULTS.lockMs });
    this._tone({
      type: "triangle", from: SYNTH_DEFAULTS.lockHz * 2.01, gain: 0.026,
      ms: SYNTH_DEFAULTS.lockMs * 0.7, delay: 0.01,
    });
  }

  release() {
    this._tone({ type: "sine", from: 190, to: 120, gain: 0.04, ms: 180 });
  }

  sweep(direction = 1) {
    if (!this._ready()) return;
    if (!this.noise) this.noise = this._makeNoise();
    const now = this.ctx.currentTime;
    const ms = SYNTH_DEFAULTS.sweepMs;
    const source = this.ctx.createBufferSource();
    source.buffer = this.noise;
    const band = this.ctx.createBiquadFilter();
    band.type = "bandpass";
    band.Q.value = 1.4;
    const peak = direction >= 0 ? 2600 : 700;
    band.frequency.setValueAtTime(direction >= 0 ? 380 : 2400, now);
    band.frequency.exponentialRampToValueAtTime(peak, now + (ms / 1000) * 0.55);
    band.frequency.exponentialRampToValueAtTime(direction >= 0 ? 2600 : 380, now + ms / 1000);
    const env = this.ctx.createGain();
    env.gain.setValueAtTime(0.0001, now);
    env.gain.exponentialRampToValueAtTime(0.055, now + 0.06);
    env.gain.exponentialRampToValueAtTime(0.0001, now + ms / 1000);
    source.connect(band);
    band.connect(env);
    env.connect(this.master);
    source.start(now);
    source.stop(now + ms / 1000 + 0.02);
  }

  materialize() {
    this._tone({ type: "sine", from: 320, to: 980, gain: 0.04, ms: 220 });
    this._tone({ type: "triangle", from: 2100, to: 1500, gain: 0.02, ms: 160, delay: 0.05 });
  }

  /* Rising harmonic hum while the assembly separates. */
  explode(intensity = 0.7) {
    const amount = Math.min(1, Math.max(0, Number(intensity) || 0));
    this._tone({ type: "sine", from: 92, to: 210 + amount * 120, gain: 0.05 + amount * 0.04, ms: 720 });
    this._tone({ type: "triangle", from: 460, to: 1280, gain: 0.02 + amount * 0.02, ms: 620, delay: 0.04 });
    this.sweep(1);
  }

  /* Short cyan particle burst: filtered noise plus a glassy click. */
  trash() {
    if (!this._ready()) return;
    if (!this.noise) this.noise = this._makeNoise();
    const now = this.ctx.currentTime;
    const source = this.ctx.createBufferSource();
    source.buffer = this.noise;
    const high = this.ctx.createBiquadFilter();
    high.type = "highpass";
    high.frequency.setValueAtTime(1800, now);
    const env = this.ctx.createGain();
    env.gain.setValueAtTime(0.0001, now);
    env.gain.exponentialRampToValueAtTime(0.075, now + 0.01);
    env.gain.exponentialRampToValueAtTime(0.0001, now + 0.34);
    source.connect(high);
    high.connect(env);
    env.connect(this.master);
    source.start(now);
    source.stop(now + 0.36);
    this._tone({ type: "triangle", from: 2600, to: 900, gain: 0.03, ms: 180 });
  }

  /* Soft hydraulic rail slide when the storage shelf reveals. */
  shelfSlide(open = true) {
    if (!this._ready()) return;
    if (!this.noise) this.noise = this._makeNoise();
    const now = this.ctx.currentTime;
    const source = this.ctx.createBufferSource();
    source.buffer = this.noise;
    const band = this.ctx.createBiquadFilter();
    band.type = "lowpass";
    band.Q.value = 0.9;
    band.frequency.setValueAtTime(open ? 320 : 760, now);
    band.frequency.exponentialRampToValueAtTime(open ? 760 : 320, now + 0.32);
    const env = this.ctx.createGain();
    env.gain.setValueAtTime(0.0001, now);
    env.gain.exponentialRampToValueAtTime(0.022, now + 0.05);
    env.gain.exponentialRampToValueAtTime(0.0001, now + 0.36);
    source.connect(band);
    band.connect(env);
    env.connect(this.master);
    source.start(now);
    source.stop(now + 0.38);
    this._tone({ type: "sine", from: open ? 180 : 260, to: open ? 260 : 180, gain: 0.02, ms: 240 });
  }

  /* Sharp amber-crimson disintegration sweep. */
  vortexShatter() {
    if (!this._ready()) return;
    if (!this.noise) this.noise = this._makeNoise();
    const now = this.ctx.currentTime;
    const source = this.ctx.createBufferSource();
    source.buffer = this.noise;
    const band = this.ctx.createBiquadFilter();
    band.type = "bandpass";
    band.Q.value = 2.2;
    band.frequency.setValueAtTime(2600, now);
    band.frequency.exponentialRampToValueAtTime(180, now + 0.42);
    const env = this.ctx.createGain();
    env.gain.setValueAtTime(0.0001, now);
    env.gain.exponentialRampToValueAtTime(0.09, now + 0.012);
    env.gain.exponentialRampToValueAtTime(0.0001, now + 0.46);
    source.connect(band);
    band.connect(env);
    env.connect(this.master);
    source.start(now);
    source.stop(now + 0.48);
    this._tone({ type: "sawtooth", from: 440, to: 54, gain: 0.035, ms: 380 });
  }

  /* Crisp magnetic lock when a part snaps into its ghost socket. */
  socketLock() {
    this._tone({ type: "triangle", from: 880, to: 1320, gain: 0.045, ms: 34 });
    this._tone({ type: "sine", from: 140, to: 96, gain: 0.06, ms: 180, delay: 0.02 });
  }

  /* Deep sub-bass magnetic lock. */
  reassemble() {
    this._tone({ type: "sine", from: 74, to: 48, gain: 0.12, ms: 430 });
    this._tone({ type: "sine", from: 148, to: 92, gain: 0.04, ms: 320, delay: 0.02 });
    this._tone({ type: "triangle", from: 840, to: 420, gain: 0.018, ms: 180, delay: 0.06 });
  }

  _makeNoise() {
    const length = Math.floor(this.ctx.sampleRate * 0.7);
    const buffer = this.ctx.createBuffer(1, length, this.ctx.sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < length; i += 1) data[i] = Math.random() * 2 - 1;
    return buffer;
  }
}
