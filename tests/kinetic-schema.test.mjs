import test from "node:test";
import assert from "node:assert/strict";

import {
  mechanicalEnricher, KINETIC_GEOMETRY, KINETIC_ANIMATIONS,
} from "../static/scene/kinetic-schema.js";

const sparse = {
  title: "Sparse Test",
  parts: [
    { id: "core", name: "Core", role: "core", geometry: { type: "octa_core", params: { radius: 0.6 } }, position: [0, 0, 0] },
    { id: "shell", name: "Shell", role: "shell", geometry: { type: "sphere", params: { radius: 1 } }, position: [0, 0, 0] },
    { id: "box", name: "Box", role: "shell", geometry: { type: "box", params: {} }, position: [1, 0, 0] },
  ],
};

test("schema advertises the new mechanical geometry and animation tracks", () => {
  for (const type of ["gear_ring", "segmented_arc", "turbine_blade_array", "piston_rod", "conduit_tube", "beveled_plate", "gyro_gimbal", "octa_core", "holo_ring", "capsule"]) {
    assert.ok(KINETIC_GEOMETRY.includes(type), type);
  }
  for (const type of ["spin", "oscillate", "orbit", "pulse", "energyFlow"]) {
    assert.ok(KINETIC_ANIMATIONS.includes(type), type);
  }
});

test("sparse clusters are enriched to at least 14 mechanical parts", () => {
  const enriched = mechanicalEnricher(sparse);
  assert.ok(enriched.parts.length >= 14, `only ${enriched.parts.length} parts`);
  assert.ok(enriched.parts.length <= 24);
  const ids = enriched.parts.map((part) => part.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(enriched.parts.some((part) => part.geometry.type === "holo_ring"));
  assert.ok(enriched.parts.some((part) => part.geometry.type === "conduit_tube"));
});

test("at least half of the parts get native animation and separation vectors", () => {
  const enriched = mechanicalEnricher(sparse);
  const animated = enriched.parts.filter((part) => part.animation).length;
  assert.ok(animated >= Math.ceil(enriched.parts.length / 2), `${animated}/${enriched.parts.length}`);
  for (const part of enriched.parts) {
    if (part.position.some((value) => Math.abs(value) > 0.01)) {
      assert.ok(part.explodeVector, `missing explode vector on ${part.id}`);
    }
  }
});

test("non-sparse input is preserved and remains idempotent enough", () => {
  const dense = { ...sparse, parts: Array.from({ length: 20 }, (_, i) => ({
    id: `p-${i}`, name: `Part ${i}`, role: i % 2 ? "ring" : "shell",
    geometry: { type: "holo_ring", params: {} }, position: [i * 0.1, 0, 0],
    animation: { type: i % 2 ? "spin" : "oscillate", speed: 0.5 },
  })) };
  const enriched = mechanicalEnricher(dense);
  assert.equal(enriched.parts.length, 20);
  assert.equal(enriched.parts[0].id, dense.parts[0].id);
  assert.deepEqual(enriched.parts[0].geometry, dense.parts[0].geometry);
  assert.deepEqual(enriched.parts[0].animation, dense.parts[0].animation);
});

test("enricher leaves an empty or invalid input untouched", () => {
  assert.deepEqual(mechanicalEnricher(null), null);
  assert.deepEqual(mechanicalEnricher({ parts: [] }), { parts: [] });
});
