/* Pure kinetic-schema constants and the client-side mechanical safety pass.
   No three.js: the compiler imports this module and node tests exercise it. */

const slug = (value, fallback) => {
  const text = String(value || "").toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
  return text.slice(0, 32) || fallback;
};

export const KINETIC_GEOMETRY = Object.freeze([
  "box", "sphere", "cylinder", "cone", "torus", "octahedron", "icosahedron",
  "ring", "tube", "lathe", "gear_ring", "segmented_arc", "turbine_blade_array",
  "piston_rod", "conduit_tube", "beveled_plate", "gyro_gimbal", "octa_core",
  "holo_ring", "capsule",
]);

export const KINETIC_ANIMATIONS = Object.freeze([
  "spin", "orbit", "pulse", "bob", "oscillate", "energyFlow",
]);

/* Safety pass for sparse or static API responses. It never invents JavaScript
   and it never changes a valid part's geometry; it only adds validated
   mechanical micro-structure, separation vectors and kinetic tracks. */
export function mechanicalEnricher(raw) {
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.parts) || !raw.parts.length) return raw;
  const parts = raw.parts.map((part) => ({ ...part }));
  const used = new Set(parts.map((part, index) => slug(part?.id, `part-${index + 1}`)));
  for (const part of parts) {
    if (!part || typeof part !== "object") continue;
    const position = Array.isArray(part.position) ? part.position : [0, 0, 0];
    const explode = Array.isArray(part.explodeVector) ? part.explodeVector : [0, 0, 0];
    if (!explode.some((value) => Number.isFinite(value) && Math.abs(value) > 0.001)) {
      part.explodeVector = position.some((value) => Number.isFinite(value) && Math.abs(value) > 0.001)
        ? position.map((value) => Math.round((Number(value) || 0) * 0.9 * 1000) / 1000)
        : [0, 0.25, 0];
    }
    part.detachable = part.detachable !== false;
  }
  const animated = () => parts.filter((part) => part && part.animation).length;
  const wants = Math.max(animated(), Math.ceil(parts.length * 0.5));
  for (let i = 0; parts[i] && animated() < wants; i += 1) {
    const part = parts[i];
    if (part.animation) continue;
    const role = String(part.role || "shell");
    if (role === "core") part.animation = { type: "pulse", axis: "y", speed: 1.1, minEmissive: 0.15, maxEmissive: 0.85 };
    else if (role === "ring") part.animation = { type: "spin", axis: "z", speed: i % 2 ? -0.45 : 0.45 };
    else if (role === "conduit") part.animation = { type: "energyFlow", axis: "y", speed: 0.8 };
    else part.animation = { type: i % 2 ? "oscillate" : "spin", axis: i % 2 ? "x" : "y", speed: 0.35, amplitude: 0.1 };
  }
  let serial = 1;
  const add = (factory) => {
    let part = factory(serial);
    while (used.has(part.id)) { serial += 1; part = factory(serial); }
    used.add(part.id);
    parts.push(part);
    serial += 1;
  };
  while (parts.length < 14) {
    const phase = parts.length;
    if (phase % 3 === 0) {
      add((n) => ({
        id: `enriched-ring-${n}`, name: `Micro Containment Ring ${n}`, role: "ring",
        geometry: { type: "holo_ring", params: { radius: 0.78 + (n % 4) * 0.2, tube: 0.018, tubularSegments: 64 } },
        position: [0, 0.02, 0], rotation: [Math.PI / 2, 0, 0], explodeVector: [0, 0.3, 0],
        animation: { type: "spin", axis: "z", speed: n % 2 ? -0.5 : 0.5 },
        telemetry: "containment · sync", material: "cyan", detachable: true,
      }));
    } else if (phase % 3 === 1) {
      const angle = phase * 1.7;
      add((n) => ({
        id: `enriched-conduit-${n}`, name: `Energy Conduit ${n}`, role: "conduit",
        geometry: { type: "conduit_tube", params: { radius: 0.035, points: [[0, -0.45, 0], [0.35, 0, 0.12], [0.1, 0.5, 0.28]] } },
        position: [Math.cos(angle) * 0.9, 0, Math.sin(angle) * 0.9],
        explodeVector: [Math.cos(angle) * 1.24, 0.24, Math.sin(angle) * 1.24],
        animation: { type: "energyFlow", axis: "y", speed: 0.9 + (n % 3) * 0.2 },
        telemetry: "flow · 12 kV", material: "emerald", detachable: true,
      }));
    } else {
      add((n) => ({
        id: `enriched-plate-${n}`, name: `Armor Micro Plate ${n}`, role: "shell",
        geometry: { type: "beveled_plate", params: { width: 0.28, height: 0.18, depth: 0.06 } },
        position: [0.8 - (n % 3) * 0.22, 0.55 - (n % 2) * 0.9, 0.42],
        rotation: [0, (n % 4) * 0.4, 0], explodeVector: [0.35, 0.2, 0.6],
        animation: { type: "oscillate", axis: "x", speed: 0.4, amplitude: 0.06 },
        telemetry: "plate · 96%", material: "amber", detachable: true,
      }));
    }
  }
  return {
    ...raw,
    parts,
  };
}
