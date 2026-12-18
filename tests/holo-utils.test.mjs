import test from "node:test";
import assert from "node:assert/strict";

import {
  HOLO_PRESETS, HOLO_DEFAULT, presetFor, glitchPulse, fitToHeight,
  nextQuality, pickRecorderMime, RECORDER_MIMES, formatDuration, fileNameFor,
  normalizeApiKey,
} from "../static/holo-utils.js";

test("normalizeApiKey: strips characters that break fetch headers", () => {
  assert.equal(normalizeApiKey(" gsk_abc123\n"), "gsk_abc123");
  assert.equal(normalizeApiKey("gsk_\u201cabc\u201d"), "gsk_abc");
  assert.equal(normalizeApiKey("gsk_abc\u00a0def"), "gsk_abcdef");
  assert.equal(normalizeApiKey("gsk_abc-def_123"), "gsk_abc-def_123");
  assert.equal(normalizeApiKey(undefined), "");
  assert.equal(normalizeApiKey(null), "");
});

test("presets: cyan is the default and unknown names fall back to it", () => {
  assert.equal(HOLO_DEFAULT, "cyan");
  assert.deepEqual(Object.keys(HOLO_PRESETS).sort(), ["amber", "cyan", "emerald"]);
  assert.equal(presetFor("amber"), HOLO_PRESETS.amber);
  assert.equal(presetFor("nope"), HOLO_PRESETS.cyan);
  assert.equal(presetFor(undefined), HOLO_PRESETS.cyan);
});

test("presets: every palette carries a rim, a core and an accent hex", () => {
  for (const [name, palette] of Object.entries(HOLO_PRESETS)) {
    for (const key of ["rim", "core", "accent"]) {
      assert.match(palette[key], /^#[0-9a-f]{6}$/i, `${name}.${key}`);
    }
    assert.ok(palette.glow > 0 && palette.glow <= 1, `${name}.glow`);
  }
});

test("glitchPulse: rests at zero and only fires in a short window", () => {
  assert.equal(glitchPulse(0), 0);
  assert.equal(glitchPulse(1.0), 0);
  assert.equal(glitchPulse(4.19), 0);
  assert.equal(glitchPulse(0.02), 0);
  const inPulse = glitchPulse(0.13);
  assert.ok(inPulse > 0 && inPulse <= 1, `expected a pulse, got ${inPulse}`);
  for (let t = 0; t < 20; t += 0.01) {
    const value = glitchPulse(t);
    assert.ok(value >= 0 && value <= 1, `out of range at ${t}: ${value}`);
  }
  assert.equal(glitchPulse(Number.NaN), 0);
  assert.equal(glitchPulse(-5), 0);
});

test("fitToHeight: caps by height, keeps the aspect and never upscales", () => {
  assert.deepEqual(fitToHeight(1920, 1080, 720), { width: 1280, height: 720 });
  assert.deepEqual(fitToHeight(1920, 1080, 1080), { width: 1920, height: 1080 });
  assert.deepEqual(fitToHeight(640, 480, 720), { width: 640, height: 480 });
  assert.deepEqual(fitToHeight(1280, 720, 540), { width: 960, height: 540 });
});

test("fitToHeight: output is always even and positive, garbage falls back", () => {
  const odd = fitToHeight(1281, 721, 720);
  assert.equal(odd.height % 2, 0);
  assert.equal(odd.width % 2, 0);
  assert.deepEqual(fitToHeight(0, 0, 720), { width: 1280, height: 720 });
  assert.deepEqual(fitToHeight("x", null, undefined), { width: 1280, height: 720 });
  const tiny = fitToHeight(40, 30, 720);
  assert.ok(tiny.width >= 2 && tiny.height >= 2);
});

test("nextQuality: drops bloom before resolution, then holds the floor", () => {
  let q = { scale: 1, bloom: true };
  q = nextQuality(q, 30);
  assert.deepEqual(q, { scale: 1, bloom: false });
  q = nextQuality(q, 30);
  assert.deepEqual(q, { scale: 0.8, bloom: false });
  for (let i = 0; i < 5; i += 1) q = nextQuality(q, 25);
  assert.deepEqual(q, { scale: 0.6, bloom: false });
});

test("nextQuality: climbs back up when there is headroom", () => {
  let q = { scale: 0.6, bloom: false };
  q = nextQuality(q, 60);
  assert.equal(q.scale, 0.8);
  q = nextQuality(q, 60);
  assert.deepEqual(q, { scale: 1, bloom: false });
  q = nextQuality(q, 60);
  assert.deepEqual(q, { scale: 1, bloom: true });
  assert.deepEqual(nextQuality(q, 60), q);
});

test("nextQuality: a healthy frame leaves the budget alone", () => {
  const q = { scale: 1, bloom: true };
  assert.deepEqual(nextQuality(q, 50), q);
  assert.deepEqual(nextQuality(q, 0), q);
  assert.deepEqual(nextQuality(q, Number.NaN), q);
  assert.deepEqual(nextQuality({}, 50), { scale: 1, bloom: true });
});

test("pickRecorderMime: first supported wins, nothing supported is empty", () => {
  assert.equal(pickRecorderMime(() => true), RECORDER_MIMES[0]);
  assert.equal(pickRecorderMime((m) => m.includes("vp8")), "video/webm;codecs=vp8");
  assert.equal(pickRecorderMime((m) => m === "video/webm"), "video/webm");
  assert.equal(pickRecorderMime(() => false), "");
  assert.equal(pickRecorderMime(() => { throw new Error("nope"); }), "");
});

test("formatDuration: minutes and padded seconds", () => {
  assert.equal(formatDuration(0), "0:00");
  assert.equal(formatDuration(9000), "0:09");
  assert.equal(formatDuration(65000), "1:05");
  assert.equal(formatDuration(-4), "0:00");
  assert.equal(formatDuration(Number.NaN), "0:00");
});

test("fileNameFor: stamped, stable, always webm", () => {
  const name = fileNameFor(new Date(2026, 11, 17, 9, 5, 3));
  assert.equal(name, "air3d-holo-20261217-090503.webm");
  assert.match(fileNameFor(), /^air3d-holo-\d{8}-\d{6}\.webm$/);
});
