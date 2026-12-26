/* Three hand-authored hero assemblies for the Stark lab. Pure data: the
   compiler validates every geometry and clamps every number, so this module is
   safe to import from Node tests and from JARVIS load_blueprint actions. */

const TAU = Math.PI * 2;
const HALF = Math.PI / 2;

function part(id, name, role, geometry, position = [0, 0, 0], extra = {}) {
  return {
    id,
    name,
    role,
    geometry,
    position,
    rotation: extra.rotation || [0, 0, 0],
    scale: extra.scale || [1, 1, 1],
    explodeVector: extra.explodeVector || position.map((v) => Math.sign(v) * Math.max(0.4, Math.abs(v) * 0.55)),
    animation: extra.animation || null,
    telemetry: extra.telemetry || null,
    material: extra.material || null,
  };
}

const torus = (radius, tube, radialSegments = 12, tubularSegments = 72) => ({
  type: "torus", params: { radius, tube, radialSegments, tubularSegments },
});
const cylinder = (radiusTop, radiusBottom, height, radialSegments = 20) => ({
  type: "cylinder", params: { radiusTop, radiusBottom, height, radialSegments },
});
const sphere = (radius, widthSegments = 28, heightSegments = 18) => ({
  type: "sphere", params: { radius, widthSegments, heightSegments },
});
const box = (width, height, depth) => ({ type: "box", params: { width, height, depth } });
const cone = (radius, height, radialSegments = 20) => ({
  type: "cone", params: { radius, height, radialSegments },
});
const gearRing = (radius, tube, teeth = 24) => ({
  type: "gear_ring", params: { radius, tube, teeth: Math.max(6, Math.round(teeth)), radialSegments: 8, tubularSegments: 72 },
});
const holoRing = (radius, tube = 0.022) => ({
  type: "holo_ring", params: { radius, tube, radialSegments: 8, tubularSegments: 72 },
});
const segmentedArc = (innerRadius, outerRadius, thetaLength = Math.PI * 1.5, thetaStart = 0.2) => ({
  type: "segmented_arc", params: { innerRadius, outerRadius, thetaSegments: 48, thetaStart, thetaLength },
});
const pistonRod = (radius, height, radialSegments = 12) => ({
  type: "piston_rod", params: { radius, height, radialSegments },
});
const gyroGimbal = (radius, tube) => ({
  type: "gyro_gimbal", params: { radius, tube, radialSegments: 10, tubularSegments: 72 },
});
const octaCore = (radius, detail = 1) => ({ type: "octa_core", params: { radius, detail } });
const capsule = (radius, length) => ({
  type: "capsule", params: { radius, length, capSegments: 8, radialSegments: 16 },
});

function mk85ArcReactor() {
  const parts = [
    part("plasma-core", "Palladium Plasma Core", "core",
      { type: "icosahedron", params: { radius: 0.62, detail: 1 } },
      [0, 0.1, 0],
      { animation: { type: "pulse", axis: "y", speed: 1.8 }, telemetry: "core · 42 MW", material: "ice" }),
    part("plasma-inner", "Inner Plasma Globe", "core", sphere(0.92, 24, 16), [0, 0.1, 0],
      { explodeVector: [0, 0.3, 0], telemetry: "plasma · stable", material: "cyan" }),
    part("plasma-lens", "Plasma Lens", "emitter", cylinder(0.38, 0.5, 0.16, 28), [0, 0.1, 0.62],
      { rotation: [HALF, 0, 0], explodeVector: [0, 0, 1.2], telemetry: "lens · focus", material: "white" }),
    part("containment-a", "Containment Ring A", "ring", torus(1.18, 0.055, 14, 80), [0, 0.1, 0],
      { rotation: [HALF, 0, 0], animation: { type: "spin", axis: "y", speed: 0.8 },
        explodeVector: [0, 0.7, 0], telemetry: "ring a · +0.8", material: "cyan" }),
    part("containment-b", "Containment Ring B", "ring", torus(1.42, 0.045, 14, 80), [0, 0.1, 0],
      { rotation: [0, 0, HALF], animation: { type: "spin", axis: "y", speed: -0.62 },
        explodeVector: [0, -0.7, 0], telemetry: "ring b · −0.62", material: "ice" }),
    part("containment-c", "Containment Ring C", "ring", torus(1.68, 0.035, 12, 80), [0, 0.1, 0],
      { rotation: [Math.PI / 2.6, 0.3, 0.2], animation: { type: "spin", axis: "z", speed: 0.45 },
        explodeVector: [0.75, 0, 0.75], telemetry: "ring c · +0.45", material: "emerald" }),
    part("housing-ring", "Housing Bezel", "hud",
      { type: "ring", params: { innerRadius: 1.82, outerRadius: 2.02, thetaSegments: 64 } },
      [0, 0.1, 0], { rotation: [HALF, 0, 0], explodeVector: [0, 1.1, 0], telemetry: "bezel · locked", material: "white" }),
    part("housing-back", "Housing Backplate", "shell", cylinder(1.82, 1.95, 0.22, 40), [0, -0.12, -0.28],
      { rotation: [HALF, 0, 0], explodeVector: [0, 0, -1.2], telemetry: "housing · 98%", material: "amber" }),
  ];
  for (let i = 0; i < 4; i += 1) {
    const angle = (i / 4) * TAU + Math.PI / 4;
    parts.push(part(`bracket-${i + 1}`, `Housing Bracket ${i + 1}`, "strut",
      box(0.18, 0.62, 0.18),
      [Math.cos(angle) * 1.86, 0.1, Math.sin(angle) * 1.86],
      { rotation: [0, -angle, 0], explodeVector: [Math.cos(angle) * 1.4, 0, Math.sin(angle) * 1.4],
        telemetry: "bracket · torqued", material: "ice" }));
  }
  for (let i = 0; i < 12; i += 1) {
    const angle = (i / 12) * TAU;
    parts.push(part(`coil-${i + 1}`, `Palladium Coil ${String(i + 1).padStart(2, "0")}`, "conduit",
      cylinder(0.075, 0.1, 0.64, 14),
      [Math.cos(angle) * 1.35, 0.1, Math.sin(angle) * 1.35],
      { rotation: [0, -angle, 0], animation: { type: "bob", axis: "y", speed: 0.55 },
        explodeVector: [Math.cos(angle) * 1.8, 0.25, Math.sin(angle) * 1.8],
        telemetry: `coil ${i + 1} · 12 kV`, material: i % 3 === 0 ? "white" : "amber" }));
  }
  return {
    title: "Mk-85 Arc Reactor",
    scale: 1,
    summary: "Counter-rotating containment rings, twelve copper-cyan palladium coils and a pulsing plasma core in a machined bezel.",
    voiceLine: "Mk-85 Arc Reactor online. Palladium core stable.",
    parts,
  };
}

function axialTurbofan() {
  const parts = [
    part("fan-spinner", "Fan Spinner", "core", cone(0.42, 0.8, 24), [0, 0, 1.55],
      { rotation: [HALF, 0, 0], animation: { type: "spin", axis: "z", speed: 0.9 },
        explodeVector: [0, 0, 1.3], telemetry: "spinner · 9,200 rpm", material: "ice" }),
    part("drive-shaft", "Drive Shaft", "conduit", cylinder(0.1, 0.1, 3.4, 12), [0, 0, 0],
      { rotation: [HALF, 0, 0], animation: { type: "spin", axis: "y", speed: 0.9 },
        explodeVector: [0, 0, 0.2], telemetry: "shaft · nominal", material: "amber" }),
    part("combustion-core", "Combustion Chamber", "core", sphere(0.56, 24, 16), [0, 0, -0.82],
      { animation: { type: "pulse", axis: "y", speed: 1.4 }, explodeVector: [0, 0, -1.5],
        telemetry: "chamber · 1,840 K", material: "amber" }),
    part("nozzle", "Exhaust Nozzle", "emitter",
      { type: "lathe", params: { points: [[0.26, 0], [0.52, 0.28], [0.7, 0.7], [0.52, 0.92]], segments: 36 } },
      [0, 0, -1.68], { rotation: [HALF, 0, 0], explodeVector: [0, 0, -1.7],
        telemetry: "nozzle · 104%", material: "white" }),
  ];
  for (let i = 0; i < 12; i += 1) {
    const angle = (i / 12) * TAU;
    parts.push(part(`fan-blade-${i + 1}`, `Fan Blade ${String(i + 1).padStart(2, "0")}`, "shell",
      box(0.82, 0.075, 0.26),
      [Math.cos(angle) * 0.95, Math.sin(angle) * 0.95, 1.15],
      { rotation: [0.12, 0, angle + 0.35], animation: { type: "spin", axis: "z", speed: 0.9 },
        explodeVector: [Math.cos(angle) * 1.5, Math.sin(angle) * 1.5, 0.8],
        telemetry: `blade ${i + 1} · pitch 34°`, material: i % 2 ? "cyan" : "ice" }));
  }
  for (let i = 0; i < 3; i += 1) {
    parts.push(part(`compressor-${i + 1}`, `Compressor Stage ${i + 1}`, "ring", torus(0.96 - i * 0.06, 0.06, 12, 64),
      [0, 0, 0.52 - i * 0.5], { rotation: [HALF, 0, 0], animation: { type: "spin", axis: "z", speed: i % 2 ? -0.35 : 0.35 },
        explodeVector: [0, 0, 0.7 - i * 0.35], telemetry: `stage ${i + 1} · ok`, material: "emerald" }));
  }
  for (let i = 0; i < 3; i += 1) {
    parts.push(part(`casing-band-${i + 1}`, `Titanium Casing Band ${i + 1}`, "shell", torus(1.42, 0.075, 10, 72),
      [0, 0, 0.9 - i * 0.66], { rotation: [HALF, 0, 0], explodeVector: [1.2, 0, 0.4 - i * 0.2],
        telemetry: "casing · 98%", material: "amber" }));
  }
  for (let i = 0; i < 2; i += 1) {
    const sign = i ? -1 : 1;
    parts.push(part(`mount-strut-${i + 1}`, `Mount Strut ${i + 1}`, "strut", box(0.16, 1.5, 0.16),
      [sign * 1.55, -0.2, -0.35], { rotation: [0.15, 0, sign * 0.28], explodeVector: [sign * 1.2, -0.5, 0],
        telemetry: "mount · rigid", material: "ice" }));
  }
  return {
    title: "Axial Jet Turbine",
    scale: 1,
    summary: "A twelve-blade turbofan with a glowing combustion chamber, staged compressor rings and a cutaway titanium casing.",
    voiceLine: "Axial jet turbine online. Compressor stages nominal.",
    parts,
  };
}

function tacticalGauntlet() {
  const parts = [
    part("palm-plate", "Palm Armor Plate", "shell", box(1.35, 1.55, 0.22), [0, 0, 0.1],
      { explodeVector: [0, 0, -0.8], telemetry: "palm · sealed", material: "ice" }),
    part("back-plate", "Dorsal Armor Plate", "shell", box(1.28, 1.42, 0.2), [0, 0.04, -0.24],
      { explodeVector: [0, 0, -1.1], telemetry: "dorsal · 97%", material: "amber" }),
    part("wrist-core", "Wrist Telemetry Core", "core",
      { type: "icosahedron", params: { radius: 0.28, detail: 1 } }, [0, -0.98, -0.02],
      { animation: { type: "pulse", axis: "y", speed: 1.3 }, explodeVector: [0, -1.0, -0.4],
        telemetry: "wrist · linked", material: "emerald" }),
    part("wrist-band", "Wrist Clamp Band", "ring", torus(0.48, 0.06, 12, 56), [0, -0.95, 0],
      { rotation: [HALF, 0, 0], animation: { type: "spin", axis: "y", speed: 0.35 },
        explodeVector: [0, -0.9, 0], telemetry: "clamp · 42 Nm", material: "white" }),
    part("repulsor-ring", "Palm Repulsor Ring", "ring", torus(0.36, 0.055, 12, 56), [0, 0.1, 0.3],
      { animation: { type: "spin", axis: "z", speed: 0.75 },
        explodeVector: [0, 0.1, 1.0], telemetry: "repulsor · armed", material: "cyan" }),
    part("repulsor-core", "Repulsor Emitter", "emitter", cylinder(0.2, 0.27, 0.14, 28), [0, 0.1, 0.36],
      { rotation: [HALF, 0, 0], animation: { type: "pulse", axis: "y", speed: 2.0 },
        explodeVector: [0, 0.1, 1.2], telemetry: "emitter · 82%", material: "white" }),
    part("thumb-guard", "Thumb Guard", "shell", box(0.34, 0.62, 0.2), [0.8, -0.22, 0.12],
      { rotation: [0, 0, -0.18], explodeVector: [1.1, -0.3, 0.3], telemetry: "thumb · free", material: "ice" }),
  ];
  for (let i = 0; i < 6; i += 1) {
    const side = i % 2 ? 1 : -1;
    const y = 0.52 - Math.floor(i / 2) * 0.52;
    parts.push(part(`armor-${i + 1}`, `Articulated Armor Plate ${i + 1}`, "shell", box(0.34, 0.34, 0.16),
      [side * 0.64, y, 0.08],
      { rotation: [0, 0, side * 0.16], explodeVector: [side * 0.9, y * 0.3, 0.5],
        animation: { type: "oscillate", axis: "x", speed: 0.38 + i * 0.03, amplitude: 0.055 },
        telemetry: `plate ${i + 1} · 96%`, material: i % 2 ? "amber" : "ice" }));
  }
  for (let i = 0; i < 5; i += 1) {
    parts.push(part(`finger-${i + 1}`, `Finger Segment ${i + 1}`, "strut", box(0.17, 0.5 + i * 0.06, 0.13),
      [-0.48 + i * 0.24, 1.22, 0.02],
      { rotation: [0, 0, (-0.48 + i * 0.24) * -0.08], explodeVector: [-0.48 + i * 0.24, 1.4, 0.25],
        animation: { type: "oscillate", axis: "z", speed: 0.5 + i * 0.05, amplitude: 0.035 },
        telemetry: `digit ${i + 1} · ok`, material: "cyan" }));
  }
  for (let i = 0; i < 4; i += 1) {
    const sign = i < 2 ? -1 : 1;
    const y = i % 2 ? 0.82 : -0.46;
    parts.push(part(`actuator-${i + 1}`, `Micro Actuator Strut ${i + 1}`, "conduit", cylinder(0.035, 0.05, 0.7, 10),
      [sign * 0.5, y, -0.14], { rotation: [0, 0, sign * 0.1], explodeVector: [sign * 0.5, y, -0.7],
        animation: { type: "energyFlow", axis: "y", speed: 0.9 + i * 0.15 },
        telemetry: "actuator · 1.2 kN", material: "emerald" }));
  }
  for (let i = 0; i < 2; i += 1) {
    const sign = i ? -1 : 1;
    parts.push(part(`knuckle-${i + 1}`, `Knuckle Servo ${i + 1}`, "emitter", sphere(0.14, 16, 12),
      [sign * 0.46, 0.92, 0.04], { animation: { type: "pulse", axis: "y", speed: 1.1 },
        explodeVector: [sign * 0.7, 1.0, 0.35], telemetry: "servo · 100%", material: "white" }));
  }
  return {
    title: "Stark Repulsor Gauntlet",
    scale: 1,
    summary: "Articulated armor plates, a palm repulsor emitter, micro-actuator struts and a wrist telemetry core.",
    voiceLine: "Tactical gauntlet online. Repulsor armed.",
    parts,
  };
}

function quantumGyroEngine() {
  const parts = [
    part("singularity-core", "Singularity Core", "core", octaCore(0.52, 1), [0, 0.05, 0],
      { animation: { type: "pulse", axis: "y", speed: 2.1, minEmissive: 0.2, maxEmissive: 1.25 },
        explodeVector: [0, 0.5, 0], telemetry: "singularity · 9.4 TW", material: "ice" }),
    part("gimbal-x", "Gimbal Ring X", "ring", gyroGimbal(1.18, 0.045), [0, 0.05, 0],
      { rotation: [0, 0, 0], animation: { type: "spin", axis: "x", speed: 0.72 },
        explodeVector: [0.9, 0, 0], telemetry: "gimbal x · +0.72", material: "cyan" }),
    part("gimbal-y", "Gimbal Ring Y", "ring", gyroGimbal(1.42, 0.04), [0, 0.05, 0],
      { rotation: [HALF, 0, 0], animation: { type: "spin", axis: "y", speed: -0.58 },
        explodeVector: [0, 0.9, 0], telemetry: "gimbal y · −0.58", material: "amber" }),
    part("gimbal-z", "Gimbal Ring Z", "ring", gyroGimbal(1.66, 0.032), [0, 0.05, 0],
      { rotation: [0, HALF, 0], animation: { type: "spin", axis: "z", speed: 0.44 },
        explodeVector: [0, 0, 0.9], telemetry: "gimbal z · +0.44", material: "emerald" }),
    part("containment-gear", "Containment Gear", "ring", gearRing(1.9, 0.055, 30), [0, 0.05, 0],
      { rotation: [HALF, 0, 0], animation: { type: "spin", axis: "z", speed: -0.26 },
        explodeVector: [0, 1.2, 0], telemetry: "gear · locked", material: "ice" }),
    part("containment-arc", "Segmented Field Arc", "ring", segmentedArc(2.0, 2.18, 4.8, 0.4),
      [0, 0.05, 0], { rotation: [-HALF, 0, 0], animation: { type: "spin", axis: "z", speed: 0.2 },
        explodeVector: [0, -1.2, 0], telemetry: "field · 97%", material: "white" }),
    part("housing-ring", "Magnetic Housing Ring", "hud", holoRing(2.28, 0.018), [0, 0.05, 0],
      { rotation: [HALF, 0, 0], explodeVector: [0, 0.7, 0], telemetry: "housing · rigid", material: "cyan" }),
    part("axial-piston-1", "Magnetic Piston 1", "strut", pistonRod(0.07, 1.1), [0.85, -0.4, 0],
      { rotation: [0, 0, 0.3], animation: { type: "oscillate", axis: "y", speed: 0.8, amplitude: 0.12 },
        explodeVector: [1.1, -0.5, 0], telemetry: "piston 1 · 4.2 kN", material: "amber" }),
    part("axial-piston-2", "Magnetic Piston 2", "strut", pistonRod(0.07, 1.1), [-0.85, -0.4, 0],
      { rotation: [0, 0, -0.3], animation: { type: "oscillate", axis: "y", speed: 0.8, amplitude: 0.12, phase: Math.PI },
        explodeVector: [-1.1, -0.5, 0], telemetry: "piston 2 · 4.2 kN", material: "amber" }),
    part("axial-piston-3", "Magnetic Piston 3", "strut", pistonRod(0.07, 1.1), [0, -0.4, 0.85],
      { rotation: [0.3, 0, 0], animation: { type: "oscillate", axis: "y", speed: 0.8, amplitude: 0.12, phase: HALF },
        explodeVector: [0, -0.5, 1.1], telemetry: "piston 3 · 4.2 kN", material: "ice" }),
    part("axial-piston-4", "Magnetic Piston 4", "strut", pistonRod(0.07, 1.1), [0, -0.4, -0.85],
      { rotation: [-0.3, 0, 0], animation: { type: "oscillate", axis: "y", speed: 0.8, amplitude: 0.12, phase: -HALF },
        explodeVector: [0, -0.5, -1.1], telemetry: "piston 4 · 4.2 kN", material: "ice" }),
  ];
  for (let i = 0; i < 4; i += 1) {
    const angle = (i / 4) * TAU;
    parts.push(part(`conduit-${i + 1}`, `Flux Conduit ${i + 1}`, "conduit",
      { type: "conduit_tube", params: { points: [[0, -0.6, 0], [0.25, 0, 0.18], [0, 0.55, 0.3]], radius: 0.035, tubularSegments: 32 } },
      [Math.cos(angle) * 1.25, 0.05, Math.sin(angle) * 1.25],
      { rotation: [0, -angle, 0], animation: { type: "energyFlow", axis: "y", speed: 0.9 + i * 0.2 },
        explodeVector: [Math.cos(angle) * 1.45, 0.2, Math.sin(angle) * 1.45],
        telemetry: "flux · 12 kV", material: "emerald" }));
  }
  for (let i = 0; i < 4; i += 1) {
    const angle = (i / 4) * TAU + Math.PI / 4;
    parts.push(part(`orbit-node-${i + 1}`, `Orbiting Energy Node ${i + 1}`, "emitter", capsule(0.09, 0.26),
      [Math.cos(angle) * 1.5, 0.05, Math.sin(angle) * 1.5],
      { rotation: [HALF, 0, -angle], animation: { type: "orbit", axis: "y", radius: 0.2, speed: 0.55 + i * 0.08, phase: angle },
        explodeVector: [Math.cos(angle) * 1.8, 0.3, Math.sin(angle) * 1.8],
        telemetry: "node · linked", material: i % 2 ? "amber" : "cyan" }));
  }
  for (let i = 0; i < 4; i += 1) {
    const angle = (i / 4) * TAU;
    parts.push(part(`armor-${i + 1}`, `Floating Armor Panel ${i + 1}`, "shell", box(0.38, 0.5, 0.12),
      [Math.cos(angle) * 2.05, 0.05, Math.sin(angle) * 2.05],
      { rotation: [0, -angle, 0], animation: { type: "oscillate", axis: "y", speed: 0.4 + i * 0.04, amplitude: 0.07, phase: angle },
        explodeVector: [Math.cos(angle) * 1.4, 0.5, Math.sin(angle) * 1.4],
        telemetry: `panel ${i + 1} · 95%`, material: i % 2 ? "ice" : "white" }));
  }
  return {
    title: "Quantum Gyro Engine",
    scale: 1,
    summary: "A three-axis counter-rotating gimbal around a pulsing singularity core, with magnetic pistons, orbiting energy nodes and floating armor panels.",
    voiceLine: "Quantum gyro engine online. Three-axis containment stable.",
    parts,
  };
}

export const HERO_BLUEPRINTS = Object.freeze({
  reactor: mk85ArcReactor(),
  turbofan: axialTurbofan(),
  gauntlet: tacticalGauntlet(),
  gyro: quantumGyroEngine(),
});

export const HERO_BLUEPRINT_LIST = Object.freeze([
  { id: "reactor", label: "Mk-85 Arc Reactor" },
  { id: "turbofan", label: "Axial Turbofan" },
  { id: "gauntlet", label: "Stark Repulsor Gauntlet" },
  { id: "gyro", label: "Quantum Gyro Engine" },
]);

export function getHeroBlueprint(name) {
  const key = String(name || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
  if (key.includes("reactor") || key.includes("arc")) return HERO_BLUEPRINTS.reactor;
  if (key.includes("turbofan") || key.includes("turbine") || key.includes("engine")) return HERO_BLUEPRINTS.turbofan;
  if (key.includes("gauntlet") || key.includes("exosuit") || key.includes("armor")) return HERO_BLUEPRINTS.gauntlet;
  if (key.includes("gyro") || key.includes("quantum") || key.includes("singularity")) return HERO_BLUEPRINTS.gyro;
  return HERO_BLUEPRINTS[String(name || "").toLowerCase()] || null;
}

export const blueprintNames = () => Object.keys(HERO_BLUEPRINTS);
