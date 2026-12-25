import test from "node:test";
import assert from "node:assert/strict";

import {
  JARVIS_ACTIONS, validateJarvisAction, validateJarvisResult,
  localJarvisReply, JarvisUndoStack, JarvisController,
} from "../static/jarvis/controller.js";

const CONTEXT = {
  selectedPartId: "core",
  parts: [{ id: "core" }],
  sceneSummary: { title: "Arc", parts: [{ id: "core" }, { id: "ring" }] },
};

test("actions are whitelisted and clamped", () => {
  assert.ok(JARVIS_ACTIONS.includes("explode"));
  assert.deepEqual(validateJarvisAction({ action: "explode", factor: 9 }), { action: "explode", factor: 1 });
  assert.deepEqual(validateJarvisAction({ action: "rotate_to", axis: "x", degrees: 9999 }),
    { action: "rotate_to", axis: "x", degrees: 720 });
  assert.deepEqual(validateJarvisAction({ action: "toggle_stress_test", enabled: false }),
    { action: "toggle_stress_test", enabled: false });
  assert.throws(() => validateJarvisAction({ action: "launch_missiles" }));
  assert.throws(() => validateJarvisAction({ action: "rotate_to", axis: "q" }));
  assert.throws(() => validateJarvisAction({ action: "patch_part", partId: "core", patch: { material: "plaid" } }));
});

test("results clip the spoken reply and reject malformed actions", () => {
  const result = validateJarvisResult({
    spokenReply: "one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty twentyone",
    actions: [{ action: "reassemble" }],
  });
  assert.equal(result.spokenReply.split(" ").length, 20);
  assert.equal(result.actions[0].action, "reassemble");
  assert.throws(() => validateJarvisResult({ spokenReply: "x", actions: "nope" }));
  assert.equal(validateJarvisResult({}).spokenReply, "At your service, sir.");
});

test("local fallback maps the core lab commands", () => {
  assert.equal(localJarvisReply("JARVIS explode 60%").actions[0].factor, 0.6);
  assert.equal(localJarvisReply("load the turbofan").actions[0].name, "turbofan");
  assert.equal(localJarvisReply("show me thermal stress").actions[0].action, "toggle_stress_test");
  assert.equal(localJarvisReply("isolate the core", CONTEXT).actions[0].partId, "core");
  assert.equal(localJarvisReply("make this amber", CONTEXT).actions[0].patch.material, "amber");
  assert.equal(localJarvisReply("undo that").actions[0].action, "undo");
});

test("undo stack is bounded and LIFO", () => {
  const stack = new JarvisUndoStack(2);
  stack.push("a");
  stack.push("b");
  stack.push("c");
  assert.equal(stack.size, 2);
  assert.equal(stack.undo(), "c");
  assert.equal(stack.undo(), "b");
  assert.equal(stack.undo(), null);
});

test("controller falls back to local actions when the endpoint is offline", async () => {
  const seen = [];
  const controller = new JarvisController({
    fetchImpl: async () => { throw new Error("offline"); },
    onResult: (result) => seen.push(result),
  });
  controller.setContext(CONTEXT);
  const result = await controller.submit("explode 40%");
  assert.equal(result.actions[0].factor, 0.4);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].source, "local");
});
