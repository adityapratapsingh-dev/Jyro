/* JARVIS command/action contract shared by the browser controller and the
   Node tests. No DOM or network work happens at import time. */

export const JARVIS_ACTIONS = Object.freeze([
  "explode", "reassemble", "toggle_stress_test", "toggle_xray_slice",
  "isolate_part", "rotate_to", "load_blueprint", "patch_part", "undo",
]);

export const JARVIS_LIMITS = Object.freeze({
  replyWords: 20,
  replyChars: 180,
  actions: 6,
  parts: 8,
});

const MATERIALS = new Set(["cyan", "ice", "amber", "emerald", "magenta", "white"]);
const AXES = new Set(["x", "y", "z"]);

const finite = (value, fallback = 0) => (Number.isFinite(Number(value)) ? Number(value) : fallback);
const clamp = (value, lo, hi) => Math.min(hi, Math.max(lo, value));
const slug = (value) => String(value ?? "").toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64);

export class JarvisError extends Error {}

function cleanPatch(raw) {
  if (!raw || typeof raw !== "object") throw new JarvisError("patch_part needs a patch object");
  const out = {};
  if (raw.scale !== undefined) {
    const scale = Array.isArray(raw.scale)
      ? raw.scale.slice(0, 3).map((v) => clamp(finite(v, 1), 0.05, 8))
      : [clamp(finite(raw.scale, 1), 0.05, 8)];
    out.scale = scale.length === 3 ? scale : [scale[0], scale[0], scale[0]];
  }
  if (raw.material !== undefined) {
    const material = String(raw.material).toLowerCase();
    if (!MATERIALS.has(material)) throw new JarvisError(`unknown material ${raw.material}`);
    out.material = material;
  }
  if (raw.ringCount !== undefined) out.ringCount = Math.round(clamp(finite(raw.ringCount, 1), 0, 4));
  if (raw.spinSpeed !== undefined) out.spinSpeed = clamp(finite(raw.spinSpeed, 1), -6, 6);
  if (raw.wireframe !== undefined) out.wireframe = !!raw.wireframe;
  if (raw.addParts !== undefined) {
    if (!Array.isArray(raw.addParts)) throw new JarvisError("addParts must be a list");
    out.addParts = raw.addParts.slice(0, JARVIS_LIMITS.parts).map((part) => ({
      id: slug(part?.id || "jarvis-part"),
      name: String(part?.name || part?.id || "JARVIS Part").slice(0, 48),
      type: String(part?.type || "box").toLowerCase(),
      position: Array.isArray(part?.position)
        ? part.position.slice(0, 3).map((v) => clamp(finite(v, 0), -8, 8)) : [0, 0, 0],
      material: MATERIALS.has(String(part?.material || "").toLowerCase())
        ? String(part.material).toLowerCase() : "cyan",
      scale: Array.isArray(part?.scale)
        ? part.scale.slice(0, 3).map((v) => clamp(finite(v, 1), 0.05, 8)) : [1, 1, 1],
    }));
  }
  if (raw.removeParts !== undefined) {
    if (!Array.isArray(raw.removeParts)) throw new JarvisError("removeParts must be a list");
    out.removeParts = raw.removeParts.slice(0, JARVIS_LIMITS.parts).map(slug).filter(Boolean);
  }
  if (!Object.keys(out).length) throw new JarvisError("patch_part changed nothing");
  return out;
}

export function validateJarvisAction(raw) {
  if (!raw || typeof raw !== "object") throw new JarvisError("each action must be an object");
  const action = String(raw.action || raw.type || "").toLowerCase().replace(/[\s-]+/g, "_");
  if (!JARVIS_ACTIONS.includes(action)) throw new JarvisError(`unknown JARVIS action ${action}`);
  if (action === "explode") return { action, factor: clamp(finite(raw.factor ?? raw.value, 0.65), 0, 1) };
  if (action === "reassemble" || action === "undo") return { action };
  if (action === "toggle_stress_test" || action === "toggle_xray_slice") {
    return { action, enabled: raw.enabled === undefined ? true : !!raw.enabled };
  }
  if (action === "isolate_part") {
    const partId = slug(raw.partId ?? raw.targetPartId ?? "");
    return { action, partId: partId || null };
  }
  if (action === "rotate_to") {
    const axis = String(raw.axis || "y").toLowerCase();
    if (!AXES.has(axis)) throw new JarvisError("rotate_to axis must be x, y or z");
    return { action, axis, degrees: clamp(finite(raw.degrees ?? raw.value, 90), -720, 720) };
  }
  if (action === "load_blueprint") {
    const name = String(raw.name || raw.blueprint || "").trim().slice(0, 48);
    if (!name) throw new JarvisError("load_blueprint needs a name");
    return { action, name };
  }
  if (action === "patch_part") {
    return {
      action,
      partId: slug(raw.partId ?? raw.targetPartId ?? "") || null,
      patch: cleanPatch(raw.patch || raw),
    };
  }
  throw new JarvisError("unreachable JARVIS action");
}

export function validateJarvisResult(raw) {
  if (!raw || typeof raw !== "object") throw new JarvisError("JARVIS result must be an object");
  const spokenReply = String(raw.spokenReply ?? raw.reply ?? "").trim().replace(/\s+/g, " ").slice(0, JARVIS_LIMITS.replyChars);
  const words = spokenReply.split(" ").filter(Boolean);
  const clipped = words.length > JARVIS_LIMITS.replyWords
    ? words.slice(0, JARVIS_LIMITS.replyWords).join(" ")
    : spokenReply;
  if (raw.actions !== undefined && !Array.isArray(raw.actions)) {
    throw new JarvisError("JARVIS actions must be a list");
  }
  const actionList = Array.isArray(raw.actions) ? raw.actions.slice(0, JARVIS_LIMITS.actions) : [];
  const actions = actionList.map(validateJarvisAction);
  return {
    spokenReply: clipped || "At your service, sir.",
    actions,
    source: raw.source || null,
    model: raw.model || null,
  };
}

/* Deterministic offline fallback: the lab still answers when Groq is absent. */
export function localJarvisReply(command, context = {}) {
  const text = String(command || "").toLowerCase();
  const partId = context.selectedPartId || context.parts?.[0]?.id || null;
  if (/\b(undo|revert|back)\b/.test(text)) {
    return { spokenReply: "Rolling the last change back.", actions: [{ action: "undo" }], source: "local" };
  }
  if (/\b(reassemble|reset|home|snap back|return)\b/.test(text)) {
    return { spokenReply: "Magnetic reassembly engaged.", actions: [{ action: "reassemble" }], source: "local" };
  }
  if (/\b(explode|separate|apart|tear down)\b/.test(text)) {
    const m = text.match(/(\d+(?:\.\d+)?)\s*%?/);
    const factor = m ? (Number(m[1]) > 1 ? Number(m[1]) / 100 : Number(m[1])) : 0.65;
    return { spokenReply: `Separating the assembly to ${Math.round(factor * 100)} percent.`, actions: [{ action: "explode", factor }], source: "local" };
  }
  if (/\b(stress|thermal|integrity)\b/.test(text)) {
    return { spokenReply: "Thermal stress telemetry on the glass.", actions: [{ action: "toggle_stress_test", enabled: true }], source: "local" };
  }
  if (/\b(slice|x-ray|xray|cross[- ]?section|cut)\b/.test(text)) {
    return { spokenReply: "X-ray slice plane armed.", actions: [{ action: "toggle_xray_slice", enabled: true }], source: "local" };
  }
  if (/\b(reactor|arc)\b/.test(text)) {
    return { spokenReply: "Bringing up the Mk-85 Arc Reactor.", actions: [{ action: "load_blueprint", name: "reactor" }], source: "local" };
  }
  if (/\b(turbofan|turbine|engine)\b/.test(text)) {
    return { spokenReply: "Axial turbofan spinning up.", actions: [{ action: "load_blueprint", name: "turbofan" }], source: "local" };
  }
  if (/\b(gauntlet|exosuit|repulsor|armor)\b/.test(text)) {
    return { spokenReply: "Tactical gauntlet online, repulsor armed.", actions: [{ action: "load_blueprint", name: "gauntlet" }], source: "local" };
  }
  if (/\b(isolate|focus|show only)\b/.test(text) && partId) {
    return { spokenReply: `Isolating ${String(partId).replace(/-/g, " ")}.`, actions: [{ action: "isolate_part", partId }], source: "local" };
  }
  if (/\b(amber|cyan|emerald|magenta|white|ice)\b/.test(text) && partId) {
    const material = text.match(/\b(amber|cyan|emerald|magenta|white|ice)\b/)[1];
    return {
      spokenReply: `Tinting the selected part ${material}.`,
      actions: [{ action: "patch_part", partId, patch: { material } }],
      source: "local",
    };
  }
  if (/\b(rotate|turn|spin)\b/.test(text)) {
    const axis = text.match(/\b([xyz])\b/)?.[1] || "y";
    const degrees = Number(text.match(/(-?\d+(?:\.\d+)?)/)?.[1] || 90);
    return { spokenReply: `Rotating ${axis.toUpperCase()} by ${degrees} degrees.`, actions: [{ action: "rotate_to", axis, degrees }], source: "local" };
  }
  return {
    spokenReply: "Standing by. Give me a system command, sir.",
    actions: [],
    source: "local",
  };
}

/* Bounded client-side action history. Entries are opaque snapshots supplied by
   the scene; the controller never guesses how to restore them. */
export class JarvisUndoStack {
  constructor(limit = 12) {
    this.limit = Math.max(1, Math.round(limit));
    this.entries = [];
  }

  get size() {
    return this.entries.length;
  }

  push(entry) {
    this.entries.push(entry);
    while (this.entries.length > this.limit) this.entries.shift();
    return this.entries.length;
  }

  undo() {
    return this.entries.pop() || null;
  }

  clear() {
    this.entries.length = 0;
  }
}

export class JarvisController {
  constructor({
    onResult = (..._args) => {}, onState = (..._args) => {}, onTranscript = (..._args) => {},
    fetchImpl = null, now = () => performance.now(),
  } = {}) {
    this.onResult = onResult;
    this.onState = onState;
    this.onTranscript = onTranscript;
    this.fetchImpl = fetchImpl || (typeof fetch === "function" ? fetch : null);
    this.now = now;
    this.context = { sceneSummary: { title: "", parts: [] }, selectedPartId: null, mode: "HOLOGRAM" };
    this.listening = false;
    this.wake = false;
    this.recognition = null;
    this.busy = false;
  }

  setContext(context = {}) {
    this.context = {
      ...this.context,
      ...context,
      sceneSummary: context.sceneSummary || this.context.sceneSummary,
    };
  }

  setMode(mode) {
    this.context.mode = String(mode || "HOLOGRAM");
  }

  async submit(command) {
    const text = String(command || "").trim().slice(0, 280);
    if (!text || this.busy) return null;
    this.busy = true;
    this.onTranscript(text);
    this.onState({ listening: this.listening, busy: true, transcript: text });
    try {
      let data = null;
      if (this.fetchImpl) {
        try {
          const res = await this.fetchImpl("/api/jarvis-command", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              command: text,
              sceneSummary: this.context.sceneSummary,
              selectedPartId: this.context.selectedPartId,
              mode: this.context.mode,
            }),
          });
          if (res?.ok) data = await res.json();
        } catch {
          data = null;
        }
      }
      const result = validateJarvisResult(data || localJarvisReply(text, this.context));
      this.onResult(result);
      return result;
    } catch {
      const result = validateJarvisResult(localJarvisReply(text, this.context));
      this.onResult(result);
      return result;
    } finally {
      this.busy = false;
      this.onState({ listening: this.listening, busy: false });
    }
  }

  startListening({ wake = false } = {}) {
    const Recognition = typeof window !== "undefined"
      ? (window["SpeechRecognition"] || window["webkitSpeechRecognition"]) : null;
    if (!Recognition) return false;
    this.stopListening();
    this.wake = !!wake;
    this.recognition = new Recognition();
    this.recognition.lang = "en-GB";
    this.recognition.continuous = true;
    this.recognition.interimResults = false;
    this.recognition.onresult = (event) => {
      for (let i = event.resultIndex || 0; i < event.results.length; i += 1) {
        if (!event.results[i].isFinal) continue;
        const transcript = event.results[i][0].transcript.trim();
        if (!transcript) continue;
        const match = transcript.match(/\bjarvis\b[,:]?\s*(.*)$/i);
        if (this.wake && !match) continue;
        const command = this.wake ? (match?.[1] || "").trim() : transcript;
        if (command) void this.submit(command);
      }
    };
    this.recognition.onerror = (event) => {
      if (event.error === "no-speech" || event.error === "aborted") return;
      this.stopListening();
    };
    this.recognition.onend = () => {
      if (!this.listening) return;
      try { this.recognition?.start(); } catch { /* restart race */ }
    };
    this.listening = true;
    try { this.recognition.start(); } catch { this.listening = false; }
    this.onState({ listening: this.listening, wake: this.wake });
    return this.listening;
  }

  stopListening() {
    this.listening = false;
    try { this.recognition?.stop(); } catch { /* already stopped */ }
    this.recognition = null;
    this.onState({ listening: false, wake: false });
  }

  toggleListening() {
    if (this.listening) {
      this.stopListening();
      return false;
    }
    return this.startListening({ wake: false });
  }

  pushToTalk() {
    return this.startListening({ wake: false });
  }
}
