import test from "node:test";
import assert from "node:assert/strict";

import {
  formatXyz, formatDeg, formatTelemetry, segmentIndexFor, segmentAngles,
  RADIAL_SEGMENTS, RADIAL, StarkHUD,
} from "../static/ui/stark-hud.js";
import {
  gainEnvelope, sweepFrequency, HologramSynth, SYNTH_DEFAULTS,
} from "../static/audio/hologram-synth.js";

test("formatXyz/formatDeg: fixed precision with explicit signs", () => {
  assert.equal(formatXyz([0, 0, 0]), "X +0.00  Y +0.00  Z +0.00");
  assert.match(formatXyz([-1.234, 2, -0.005]), /^X −1\.23 {2}Y \+2\.00 {2}Z −0\.01$/);
  assert.equal(formatDeg([90, -45, 0]), "X 90°  Y -45°  Z 0°");
  assert.equal(formatDeg(null), "0°");
  assert.equal(formatXyz(undefined), "X +0.00  Y +0.00  Z +0.00");
});

test("formatTelemetry: clamps confidence and names the active mode", () => {
  assert.equal(formatTelemetry({ confidence: 0.973, mode: "precision", fps: 59.6 }).line,
    "TRACK  97%  ·  PRECISION  ·  60 FPS");
  assert.equal(formatTelemetry({ confidence: 4 }).confidence, 100);
  assert.equal(formatTelemetry({}).confidence, 0);
});

test("segmentIndexFor: four sectors, a dead zone and an outer bound", () => {
  const r = (RADIAL.inner + RADIAL.outer) / 2;
  assert.ok(RADIAL_SEGMENTS.length === 4);
  assert.equal(segmentIndexFor(0, 0), -1);
  assert.equal(segmentIndexFor(RADIAL.outer * 2, 0), -1);
  assert.equal(segmentIndexFor(0, -r), 0);
  assert.equal(segmentIndexFor(r, 0), 1);
  assert.equal(segmentIndexFor(0, r), 2);
  assert.equal(segmentIndexFor(-r, 0), 3);
  const angles = segmentAngles(1);
  assert.ok(angles.end > angles.start);
});

test("StarkHUD: telemetry text only changes when the values change", () => {
  const hud = new StarkHUD();
  hud.setTelemetry({ confidence: 0.98, mode: "ORBIT", fps: 60 });
  const line = hud.telemetry.line;
  hud.setTelemetry({ confidence: 0.981, mode: "ORBIT", fps: 60 });
  assert.equal(hud.telemetry.line, line);
  hud.setTelemetry({ confidence: 0.5, mode: "ISOLATE", fps: 30 });
  assert.notEqual(hud.telemetry.line, line);
  assert.match(hud.telemetry.line, /ISOLATE/);
});

test("StarkHUD radial: opens after a steady open palm and commits one action", () => {
  const hud = new StarkHUD();
  const wrist = { x: 400, y: 300 };
  assert.equal(hud.updateRadial({ wrist, leftGesture: "OPEN_PALM", now: 1000 }), null);
  assert.equal(hud.updateRadial({ wrist, leftGesture: "OPEN_PALM", now: 1200 }), null);
  assert.equal(hud.updateRadial({ wrist, leftGesture: "OPEN_PALM", now: 1450 }), null);
  assert.equal(hud.menu.open, true, "400 ms hold should open the arc");
  assert.equal(hud.menu.open, true);

  const r = (RADIAL.inner + RADIAL.outer) / 2;
  const index = { x: wrist.x, y: wrist.y - r }; // top segment: isolate
  hud.updateRadial({ wrist, leftGesture: "OPEN_PALM", index, now: 1500 });
  assert.equal(hud.menu.hoverIndex, 0);
  assert.equal(hud.updateRadial({ wrist, leftGesture: "OPEN_PALM", index, now: 1700 }), null);
  assert.equal(hud.updateRadial({ wrist, leftGesture: "OPEN_PALM", index, now: 1900 }), "isolate");
  assert.equal(hud.menu.open, false);
  assert.equal(hud.updateRadial({ wrist, leftGesture: "OPEN_PALM", index, now: 1950 }), null,
    "cooldown suppresses a second commit");
});

test("StarkHUD radial: a drifting palm or a pinch cancels/commits cleanly", () => {
  const hud = new StarkHUD();
  const wrist = { x: 100, y: 100 };
  hud.updateRadial({ wrist, leftGesture: "OPEN_PALM", now: 0 });
  hud.updateRadial({ wrist: { x: 200, y: 200 }, leftGesture: "OPEN_PALM", now: 100 });
  assert.equal(hud.menu.open, false);
  hud.closeMenu();
  assert.equal(hud.menu.open, false);
});

test("audio: gain envelope decays to silence and sweep rises then falls", () => {
  assert.ok(gainEnvelope(0.1, 100, 0) > gainEnvelope(0.1, 100, 50));
  assert.ok(gainEnvelope(0.1, 100, 100) < 0.001);
  assert.ok(gainEnvelope(0.1, 100, 999) < 0.001);
  const low = sweepFrequency(0);
  const mid = sweepFrequency(0.5);
  const high = sweepFrequency(1);
  assert.ok(low < mid && mid > high);
  assert.ok(Math.abs(low - high) < 1e-9);
  assert.ok(SYNTH_DEFAULTS.sweepMs > 0);
});

test("audio: the synth is a safe no-op without a browser AudioContext", () => {
  const synth = new HologramSynth();
  assert.equal(synth.available, false);
  assert.equal(synth.unlock(), false);
  assert.doesNotThrow(() => {
    synth.hover(0);
    synth.snap();
    synth.lock();
    synth.release();
    synth.sweep(1);
    synth.materialize();
  });
  assert.equal(synth.toggle(), false);
  assert.equal(synth.enabled, false);
  assert.equal(synth.toggle(), true);
});

test("StarkHUD aim reticle draws idle, hover, and lock states", () => {
  const hud = new StarkHUD();
  const labels = [];
  const ctx = {
    save() {}, restore() {}, translate() {}, beginPath() {}, arc() {},
    stroke() {}, moveTo() {}, lineTo() {}, fill() {},
    fillText(text) { labels.push(text); },
    font: "", textAlign: "", globalAlpha: 1, strokeStyle: "", fillStyle: "", lineWidth: 1,
  };
  hud.setAimReticle({ x: 10, y: 20, state: "idle", label: "Core" });
  hud._drawAimReticle(ctx, 0);
  assert.deepEqual(labels, [], "idle keeps the reticle unlabelled");
  hud.setAimReticle({ x: 10, y: 20, state: "hover", label: "Core" });
  hud._drawAimReticle(ctx, 0);
  assert.equal(labels.pop(), "Core");
  hud.setAimReticle({ x: 10, y: 20, state: "lock", label: "Wing" });
  hud._drawAimReticle(ctx, 0);
  assert.equal(labels.pop(), "Wing");
});
