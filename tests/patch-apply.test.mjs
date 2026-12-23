import test from "node:test";
import assert from "node:assert/strict";

import {
  applyPatchOps, normalizeOp, PatchHistory, PatchError, MATERIALS, PATCH_LIMIT, HISTORY_LIMIT,
} from "../static/patch-apply.js";

function fixture() {
  return {
    title: "Test core",
    scale: 1,
    summary: "",
    voiceLine: "",
    parts: [
      {
        id: "core", name: "Core", parentId: null, role: "core",
        geometry: { type: "icosahedron", params: { radius: 0.8, detail: 1 } },
        position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1],
        explodeVector: [0, 0, 0], animation: null, telemetry: "core · 42 MW", material: "cyan",
      },
      {
        id: "ring", name: "Ring", parentId: null, role: "ring",
        geometry: { type: "torus", params: { radius: 1.6, tube: 0.05 } },
        position: [0, 0, 0], rotation: [Math.PI / 2, 0, 0], scale: [1, 1, 1],
        explodeVector: [0, 0.2, 0], animation: { type: "spin", axis: "y", speed: 0.7 },
        telemetry: null, material: "cyan",
      },
    ],
  };
}

test("transform: clamps values and leaves the input blueprint untouched", () => {
  const before = fixture();
  const { blueprint, inverse, affected } = applyPatchOps(before, [
    { op: "transform", nodeId: "core", position: [99, -99, 0.5], rotation: [0, 1.2, 0], scale: [2, 2, 2] },
  ]);
  const core = blueprint.parts.find((part) => part.id === "core");
  assert.deepEqual(core.position, [12, -12, 0.5]);
  assert.deepEqual(core.rotation, [0, 1.2, 0]);
  assert.deepEqual(core.scale, [2, 2, 2]);
  assert.deepEqual(affected, ["core"]);
  assert.deepEqual(before.parts[0].position, [0, 0, 0], "input was mutated");
  assert.equal(inverse[0].op, "transform");
  assert.deepEqual(inverse[0].position, [0, 0, 0]);
});

test("set_material and update_node change only the target", () => {
  const before = fixture();
  const { blueprint } = applyPatchOps(before, [
    { op: "set_material", nodeId: "ring", material: "amber" },
    { op: "update_node", nodeId: "core", patch: { name: "Fusion Core", telemetry: "core · 88 MW" } },
  ]);
  assert.equal(blueprint.parts[1].material, "amber");
  assert.equal(blueprint.parts[0].name, "Fusion Core");
  assert.equal(blueprint.parts[0].telemetry, "core · 88 MW");
  assert.equal(blueprint.parts[1].name, "Ring");
  assert.equal(blueprint.parts[0].material, "cyan");
});

test("add_node: gets a unique id and a valid material", () => {
  const { blueprint, affected } = applyPatchOps(fixture(), [
    {
      op: "add_node",
      node: {
        id: "core", name: "Second core", geometry: { type: "sphere", params: { radius: 99 } },
        position: [1, 2, 3], material: "emerald",
      },
    },
  ]);
  const added = blueprint.parts.at(-1);
  assert.equal(added.id, "core-2");
  assert.equal(added.name, "Second core");
  assert.equal(added.material, "emerald");
  assert.deepEqual(added.position, [1, 2, 3]);
  assert.deepEqual(added.scale, [1, 1, 1]);
  assert.ok(added.geometry.params.radius <= 12);
  assert.deepEqual(affected, ["core-2"]);
});

test("remove_node: children are re-parented, not orphaned to a missing id", () => {
  const before = fixture();
  before.parts[1].parentId = "core";
  const { blueprint, inverse } = applyPatchOps(before, [
    { op: "remove_node", nodeId: "core" },
  ]);
  assert.equal(blueprint.parts.length, 1);
  assert.equal(blueprint.parts[0].parentId, null);
  assert.equal(inverse[0].op, "add_node");
  assert.equal(inverse[0].node.id, "core");
});

test("inverse ops restore the original blueprint exactly", () => {
  const before = fixture();
  const { blueprint, inverse } = applyPatchOps(before, [
    { op: "set_material", nodeId: "ring", material: "magenta" },
    { op: "transform", nodeId: "core", position: [1, 1, 1] },
    { op: "update_node", nodeId: "core", patch: { telemetry: "changed" } },
    { op: "remove_node", nodeId: "ring" },
    { op: "add_node", node: { id: "fin", geometry: { type: "cone", params: {} } } },
  ]);
  const undone = applyPatchOps(blueprint, inverse);
  assert.deepEqual(undone.blueprint.parts.map((part) => part.id), before.parts.map((part) => part.id));
  const core = undone.blueprint.parts.find((part) => part.id === "core");
  assert.deepEqual(core.position, [0, 0, 0]);
  assert.equal(core.telemetry, "core · 42 MW");
  assert.equal(undone.blueprint.parts.find((part) => part.id === "ring").material, "cyan");
});

test("invalid ops are rejected instead of guessed", () => {
  const blueprint = fixture();
  const bad = [
    [{ op: "explode" }],
    [{ op: "transform", nodeId: "nope", position: [0, 0, 0] }],
    [{ op: "set_material", nodeId: "core", material: "unobtainium" }],
    [{ op: "transform", nodeId: "core" }],
    [{ op: "update_node", nodeId: "core", patch: { role: "wizard" } }],
    [{ op: "add_node", node: { geometry: { type: "dodecahedron" } } }],
    [],
    Array.from({ length: PATCH_LIMIT + 1 }, () => ({ op: "transform", nodeId: "core", scale: [1, 1, 1] })),
  ];
  for (const ops of bad) {
    assert.throws(() => applyPatchOps(blueprint, ops), PatchError);
  }
  assert.throws(() => normalizeOp({ op: "set_material", nodeId: "core", material: "plaid" }, blueprint), PatchError);
  assert.ok(MATERIALS.includes("ice"));
});

test("PatchHistory: bounded to the last ten patches and undo is exact", () => {
  const history = new PatchHistory(HISTORY_LIMIT);
  const original = fixture();
  for (let i = 0; i < 14; i += 1) {
    history.record(original, { affected: ["core"], label: `patch ${i}` });
  }
  assert.equal(history.size, 10);
  assert.equal(history.canUndo(), true);
  const last = history.undo();
  assert.equal(last.label, "patch 13");
  assert.deepEqual(last.blueprint, original);
  for (let i = 0; i < 10; i += 1) history.undo();
  assert.equal(history.canUndo(), false);
  assert.equal(history.undo(), null);
  history.record(original);
  history.clear();
  assert.equal(history.canUndo(), false);
});
