/* Pure helpers for the hologram look and the virtual feed.
   No three.js, no DOM: everything here is importable by node --test. */

/* Groq keys are ASCII. Browsers reject header values containing anything
   outside ISO-8859-1, so a smart quote or non-breaking space pasted from a
   chat app would make fetch() throw before the request leaves the page. */
export function normalizeApiKey(value) {
  return String(value ?? "").replace(/[^\x21-\x7E]/g, "");
}

export const HOLO_PRESETS = {
  cyan: { rim: "#00f0ff", core: "#082b3a", accent: "#7ffcff", glow: 0.55 },
  amber: { rim: "#ffb347", core: "#3a2408", accent: "#ffd9a0", glow: 0.5 },
  emerald: { rim: "#39ff9e", core: "#082f20", accent: "#b6ffd9", glow: 0.5 },
};

export const HOLO_DEFAULT = "cyan";

export function presetFor(name) {
  return HOLO_PRESETS[name] || HOLO_PRESETS[HOLO_DEFAULT];
}

/* A short, irregular flicker so the surface reads as a projected light field
   instead of a lit mesh. Returns 0..1, zero most of the time. */
export function glitchPulse(seconds) {
  const t = Number.isFinite(seconds) ? Math.max(0, seconds) : 0;
  const period = 4.2;
  const start = 0.04;
  const span = 0.18;
  const phase = t % period;
  if (phase <= start || phase > start + span) return 0;
  return 0.9 * Math.sin(((phase - start) / span) * Math.PI);
}

/* Composite size: cap by height, never upscale, keep dimensions even so VP8/VP9
   do not pad them. */
export function fitToHeight(width, height, targetHeight) {
  const w = Number(width) > 0 ? Number(width) : 1280;
  const h = Number(height) > 0 ? Number(height) : 720;
  const cap = Number(targetHeight) > 0 ? Number(targetHeight) : 720;
  const scale = Math.min(1, cap / h);
  const even = (value) => Math.max(2, Math.round((value * scale) / 2) * 2);
  return { width: even(w), height: even(h) };
}

/* Step the render budget down when frames are dropping, back up when there is
   room. Bloom goes before resolution: it is the expensive half. */
export function nextQuality(current, fps, { low = 40, high = 55, minScale = 0.6 } = {}) {
  const state = { scale: 1, bloom: true, ...(current || {}) };
  if (!(fps > 0)) return state;
  if (fps < low) {
    if (state.bloom) return { ...state, bloom: false };
    if (state.scale > minScale) {
      return { ...state, scale: Math.max(minScale, Math.round((state.scale - 0.2) * 100) / 100) };
    }
    return state;
  }
  if (fps > high) {
    if (state.scale < 1) {
      return { ...state, scale: Math.min(1, Math.round((state.scale + 0.2) * 100) / 100) };
    }
    if (!state.bloom) return { ...state, bloom: true };
  }
  return state;
}

export const RECORDER_MIMES = ["video/webm;codecs=vp9", "video/webm;codecs=vp8", "video/webm"];

/* `isSupported` is injected so this stays testable without MediaRecorder. */
export function pickRecorderMime(isSupported) {
  for (const mime of RECORDER_MIMES) {
    try {
      if (isSupported(mime)) return mime;
    } catch {
      /* a browser that throws on a mime it does not know */
    }
  }
  return "";
}

export function formatDuration(ms) {
  const total = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

export function fileNameFor(date) {
  const d = date instanceof Date ? date : new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `air3d-holo-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}.webm`;
}
