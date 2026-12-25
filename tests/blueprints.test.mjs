import test from "node:test";
import assert from "node:assert/strict";

import {
  HERO_BLUEPRINTS, HERO_BLUEPRINT_LIST, getHeroBlueprint, blueprintNames,
} from "../static/scene/blueprints.js";
import {
  DIAGNOSTIC_MODES, stressForPart, integrityPercent, stressColor,
  caliperPoints, nextDiagnosticMode,
} from "../static/scene/diagnostic-shaders.js";

const GEOMETRY = new Set([
  "box", "sphere", "cylinder", "cone", "torus",
  "octahedron", "icosahedron", "ring", "tube", "lathe",
]);

test("hero library ships three coherent 15-25 part assemblies", () => {
  assert.deepEqual(blueprintNames().sort(), ["gauntlet", "reactor", "turbofan"]);
  assert.equal(HERO_BLUEPRINT_LIST.length, 3);
  for (const name of blueprintNames()) {
    const blueprint = HERO_BLUEPRINTS[name];
    assert.ok(blueprint.parts.length >= 15 && blueprint.parts.length <= 25,
      `${name} has ${blueprint.parts.length} parts`);
    const ids = new Set();
    for (const part of blueprint.parts) {
      assert.ok(!ids.has(part.id), `${name} duplicate id ${part.id}`);
      ids.add(part.id);
      assert.ok(GEOMETRY.has(part.geometry.type), `${name} bad geometry ${part.geometry.type}`);
      for (const value of part.position) assert.ok(Math.abs(value) <= 4);
    }
    assert.match(blueprint.title, /\w/);
    assert.match(blueprint.voiceLine, /\w/);
  }
});

test("getHeroBlueprint resolves spoken names", () => {
  assert.equal(getHeroBlueprint("load the arc reactor"), HERO_BLUEPRINTS.reactor);
  assert.equal(getHeroBlueprint("turbofan"), HERO_BLUEPRINTS.turbofan);
  assert.equal(getHeroBlueprint("tactical exosuit gauntlet"), HERO_BLUEPRINTS.gauntlet);
  assert.equal(getHeroBlueprint("unknown thing"), null);
});

test("stress and integrity stay in range and move with time", () => {
  const part = HERO_BLUEPRINTS.reactor.parts[0];
  const low = stressForPart(part, 0);
  const high = stressForPart(part, 0.9);
  assert.ok(low >= 0 && low <= 1);
  assert.ok(high >= 0 && high <= 1);
  assert.ok(Math.abs(low - high) > 1e-6, "thermal map should animate");
  assert.equal(integrityPercent([]), 100);
  assert.ok(integrityPercent([1, 1, 1]) < 100);
  const color = stressColor(0.9);
  assert.ok(color[0] > color[2], "hot stress should be red");
});

test("calipers and diagnostic cycling are bounded", () => {
  const calipers = caliperPoints({ min: { x: -1, y: -2, z: 0 }, max: { x: 2, y: 3, z: 1 } });
  assert.ok(calipers.size[0] > 2.9 && calipers.size[1] > 4.9);
  assert.equal(nextDiagnosticMode(DIAGNOSTIC_MODES.HOLOGRAM), DIAGNOSTIC_MODES.STRESS_TEST);
  assert.equal(nextDiagnosticMode(DIAGNOSTIC_MODES.WIREFRAME_CAD), DIAGNOSTIC_MODES.HOLOGRAM);
});
