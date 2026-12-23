/* Validated JSON-patch operations for a hologram blueprint plus a bounded
   undo stack. Pure data: no three.js, no DOM, importable by node --test. */

export const PATCH_OPS = Object.freeze([
  "update_node", "add_node", "remove_node", "set_material", "transform",
]);

export const PATCH_LIMIT = 8;
export const HISTORY_LIMIT = 10;
export const MAX_PARTS = 48;
export const BOUND = 12;

export const MATERIALS = Object.freeze(["cyan", "ice", "amber", "emerald", "magenta", "white"]);

export const GEOMETRY_TYPES = Object.freeze([
  "box", "sphere", "cylinder", "cone", "torus",
  "octahedron", "icosahedron", "ring", "tube", "lathe",
]);

export const ROLES = Object.freeze(["core", "shell", "ring", "conduit", "strut", "emitter", "hud"]);
export const ANIMATIONS = Object.freeze(["spin", "orbit", "pulse", "bob"]);

export class PatchError extends Error {}

const finite = (value, fallback = 0) => (Number.isFinite(Number(value)) ? Number(value) : fallback);
const clamp = (value, lo, hi) => Math.min(hi, Math.max(lo, value));
const clampVec = (value, fallback, lo, hi) => fallback.map((f, i) =>
  clamp(finite(Array.isArray(value) ? value[i] : undefined, f), lo, hi));

const slug = (value, fallback) => {
  const text = String(value || "").toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
  return text.slice(0, 32) || fallback;
};

export const cloneBlueprint = (blueprint) => {
  if (typeof structuredClone === "function") return structuredClone(blueprint);
  return JSON.parse(JSON.stringify(blueprint));
};

const idsOf = (blueprint) => new Set((blueprint?.parts || []).map((part) => part.id));

function cleanAnimation(raw) {
  if (!raw || typeof raw !== "object") return null;
  const type = String(raw.type || "").toLowerCase();
  if (!ANIMATIONS.includes(type)) return null;
  const axis = ["x", "y", "z"].includes(String(raw.axis).toLowerCase()) ? String(raw.axis).toLowerCase() : "y";
  return { type, axis, speed: clamp(finite(raw.speed, 1), 0.05, 4) };
}

function cleanGeometry(raw) {
  const type = String(raw?.type || "box").toLowerCase();
  if (!GEOMETRY_TYPES.includes(type)) throw new PatchError(`unsupported geometry ${type}`);
  const source = raw?.params && typeof raw.params === "object" ? raw.params : {};
  const params = {};
  for (const [name, value] of Object.entries(source)) {
    if (typeof value === "number" && Number.isFinite(value)) params[name] = clamp(value, 0, BOUND);
    else if (Array.isArray(value)) {
      params[name] = value.slice(0, 32)
        .filter((point) => Array.isArray(point))
        .map((point) => point.slice(0, 3).map((n) => clamp(finite(n, 0), -BOUND, BOUND)));
    }
  }
  return { type, params };
}

function cleanNode(raw) {
  if (!raw || typeof raw !== "object") throw new PatchError("add_node needs a node object");
  const geometry = cleanGeometry(raw.geometry);
  return {
    id: slug(raw.id, "node"),
    name: String(raw.name || raw.id || "Node").slice(0, 48),
    parentId: typeof raw.parentId === "string" && raw.parentId ? slug(raw.parentId, "") : null,
    geometry,
    position: clampVec(raw.position, [0, 0, 0], -BOUND, BOUND),
    rotation: clampVec(raw.rotation, [0, 0, 0], -Math.PI * 4, Math.PI * 4),
    scale: clampVec(raw.scale, [1, 1, 1], 0.05, 12),
    explodeVector: clampVec(raw.explodeVector, [0, 0, 0], -8, 8),
    role: ROLES.includes(String(raw.role).toLowerCase()) ? String(raw.role).toLowerCase() : "shell",
    animation: cleanAnimation(raw.animation),
    telemetry: raw.telemetry ? String(raw.telemetry).slice(0, 48) : null,
    material: MATERIALS.includes(String(raw.material).toLowerCase()) ? String(raw.material).toLowerCase() : null,
  };
}

export function normalizeOp(raw, blueprint) {
  if (!raw || typeof raw !== "object") throw new PatchError("each op must be an object");
  const op = String(raw.op || "").toLowerCase();
  if (!PATCH_OPS.includes(op)) throw new PatchError(`unknown op ${op}`);
  const ids = idsOf(blueprint);
  const nodeId = typeof raw.nodeId === "string" ? slug(raw.nodeId, "") : "";

  if (op === "add_node") {
    const node = cleanNode(raw.node || raw);
    let id = node.id;
    let suffix = 2;
    while (ids.has(id)) id = `${node.id}-${suffix++}`;
    node.id = id;
    if (node.parentId && !ids.has(node.parentId)) node.parentId = null;
    return { op, node };
  }
  if (!nodeId || !ids.has(nodeId)) throw new PatchError(`${op} needs a nodeId in this scene`);

  if (op === "remove_node") return { op, nodeId };

  if (op === "set_material") {
    const material = String(raw.material || "").toLowerCase();
    if (!MATERIALS.includes(material)) throw new PatchError(`unknown material ${material}`);
    return { op, nodeId, material };
  }

  if (op === "transform") {
    const out = { op, nodeId };
    if (raw.position !== undefined) out.position = clampVec(raw.position, [0, 0, 0], -BOUND, BOUND);
    if (raw.rotation !== undefined) out.rotation = clampVec(raw.rotation, [0, 0, 0], -Math.PI * 4, Math.PI * 4);
    if (raw.scale !== undefined) out.scale = clampVec(raw.scale, [1, 1, 1], 0.05, 12);
    if (!out.position && !out.rotation && !out.scale) {
      throw new PatchError("transform needs position, rotation or scale");
    }
    return out;
  }

  const patch = raw.patch && typeof raw.patch === "object" ? raw.patch : raw;
  const out = { op, nodeId, patch: {} };
  if (patch.name !== undefined) out.patch.name = String(patch.name).slice(0, 48);
  if (patch.telemetry !== undefined) {
    out.patch.telemetry = patch.telemetry === null ? null : String(patch.telemetry).slice(0, 48);
  }
  if (patch.role !== undefined && ROLES.includes(String(patch.role).toLowerCase())) {
    out.patch.role = String(patch.role).toLowerCase();
  }
  if (patch.material !== undefined) {
    const material = String(patch.material).toLowerCase();
    if (MATERIALS.includes(material)) out.patch.material = material;
  }
  if (patch.explodeVector !== undefined) {
    out.patch.explodeVector = clampVec(patch.explodeVector, [0, 0, 0], -8, 8);
  }
  if (patch.animation !== undefined) out.patch.animation = cleanAnimation(patch.animation);
  if (!Object.keys(out.patch).length) throw new PatchError("update_node changed nothing");
  return out;
}

function inverseFor(part) {
  return {
    op: "add_node",
    node: {
      id: part.id,
      name: part.name,
      parentId: part.parentId,
      geometry: part.geometry,
      position: part.position,
      rotation: part.rotation,
      scale: part.scale,
      explodeVector: part.explodeVector,
      role: part.role,
      animation: part.animation,
      telemetry: part.telemetry,
      material: part.material ?? null,
    },
  };
}

/* Apply a validated patch to a blueprint. Returns the next blueprint, the
   inverse ops that undo it, and the ids that changed (for the materialise
   flash). The input is never mutated. */
export function applyPatchOps(blueprint, ops) {
  if (!blueprint || !Array.isArray(blueprint.parts)) throw new PatchError("no blueprint to patch");
  if (!Array.isArray(ops) || !ops.length) throw new PatchError("the patch is empty");
  if (ops.length > PATCH_LIMIT) throw new PatchError(`too many ops (max ${PATCH_LIMIT})`);

  const next = cloneBlueprint(blueprint);
  const inverse = [];
  const affected = [];

  for (const raw of ops) {
    const op = normalizeOp(raw, next);
    const parts = next.parts;
    if (op.op === "add_node") {
      if (parts.length >= MAX_PARTS) throw new PatchError(`part cap is ${MAX_PARTS}`);
      parts.push(op.node);
      inverse.unshift({ op: "remove_node", nodeId: op.node.id });
      affected.push(op.node.id);
    } else if (op.op === "remove_node") {
      const index = parts.findIndex((part) => part.id === op.nodeId);
      inverse.unshift(inverseFor(parts[index]));
      parts.splice(index, 1);
      for (const part of parts) if (part.parentId === op.nodeId) part.parentId = null;
      affected.push(op.nodeId);
    } else if (op.op === "set_material") {
      const part = parts.find((item) => item.id === op.nodeId);
      inverse.unshift({ op: "set_material", nodeId: part.id, material: part.material ?? "cyan" });
      part.material = op.material;
      affected.push(part.id);
    } else if (op.op === "transform") {
      const part = parts.find((item) => item.id === op.nodeId);
      inverse.unshift({
        op: "transform",
        nodeId: part.id,
        position: [...part.position],
        rotation: [...part.rotation],
        scale: [...part.scale],
      });
      if (op.position) part.position = op.position;
      if (op.rotation) part.rotation = op.rotation;
      if (op.scale) part.scale = op.scale;
      affected.push(part.id);
    } else if (op.op === "update_node") {
      const part = parts.find((item) => item.id === op.nodeId);
      const before = {};
      for (const key of Object.keys(op.patch)) before[key] = part[key];
      inverse.unshift({ op: "update_node", nodeId: part.id, patch: before });
      Object.assign(part, op.patch);
      affected.push(part.id);
    }
  }
  return { blueprint: next, inverse, affected: [...new Set(affected)] };
}

/* Last ten applied patches, snapshot-based so undo is exact even when a patch
   adds or removes nodes. */
export class PatchHistory {
  constructor(limit = HISTORY_LIMIT) {
    this.limit = Math.max(1, Math.round(limit));
    this.entries = [];
  }

  get size() {
    return this.entries.length;
  }

  canUndo() {
    return this.entries.length > 0;
  }

  record(before, { affected = [], label = "", ops = [] } = {}) {
    this.entries.push({
      blueprint: cloneBlueprint(before),
      affected: [...affected],
      label: String(label || "").slice(0, 120),
      ops,
    });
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
