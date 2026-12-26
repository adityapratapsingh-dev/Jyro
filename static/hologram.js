/* Volumetric hologram material: fresnel rim, crawling scanlines, a vertical
   scan-reveal, a rare slice glitch, a cross-section cut and hand-proximity
   displacement. Additive so overlapping shells read as light, not surface. */

import * as THREE from "three";
import { presetFor, glitchPulse } from "./holo-utils.js";

export const MAX_HAND_POINTS = 4;

const vertexShader = /* glsl */ `
#define MAX_HAND ${MAX_HAND_POINTS}
uniform float uTime;
uniform float uGlitch;
uniform float uReveal;
uniform float uStress;
uniform float uHandActive;
uniform float uHandRadius;
uniform vec3 uHandPoints[MAX_HAND];
uniform vec2 uYRange;

varying vec3 vNormalV;
varying vec3 vViewDir;
varying vec3 vWorld;
varying float vCut;
varying float vContact;

float hash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}

void main() {
  vNormalV = normalize(normalMatrix * normal);
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  vViewDir = normalize(-mv.xyz);

  vec4 world = modelMatrix * vec4(position, 1.0);
  vWorld = world.xyz;

  // scan-reveal: the sweep line climbs the model bounds bottom to top
  float edge = mix(uYRange.x, uYRange.y, uReveal);
  vCut = world.y - edge;

  vec3 displaced = position;
  float contact = 0.0;
  if (uHandActive > 0.5) {
    for (int i = 0; i < MAX_HAND; i++) {
      vec3 hp = uHandPoints[i];
      float push = smoothstep(uHandRadius, 0.0, distance(world.xyz, hp));
      if (push > 0.0) {
        vec3 away = normalize(world.xyz - hp + vec3(0.0001));
        displaced += normal * push * 0.09;
        displaced += away * push * 0.05;
        contact = max(contact, push);
      }
    }
  }
  vContact = contact;

  // A thin horizontal slice jumps sideways for a frame or two, then settles.
  float row = floor(world.y * 42.0);
  float slice = step(0.985, hash(vec2(row, floor(uTime * 6.0))));
  float shift = (hash(vec2(row, 7.0)) - 0.5) * 0.07 * slice * uGlitch;
  displaced += normal * slice * 0.014 * uGlitch;
  displaced.x += shift;

  gl_Position = projectionMatrix * modelViewMatrix * vec4(displaced, 1.0);
}
`;

const fragmentShader = /* glsl */ `
uniform vec3 uRim;
uniform vec3 uCore;
uniform vec3 uAccent;
uniform float uTime;
uniform float uOpacity;
uniform float uScanDensity;
uniform float uScanSpeed;
uniform float uFresnelPower;
uniform float uFresnelIntensity;
uniform float uFlicker;
uniform float uGlitch;
uniform float uSliceOn;
uniform float uSliceY;
uniform float uHover;
uniform float uFlash;
uniform float uFlashY;
uniform float uDiagMode;
uniform float uStress;
uniform float uEnergy;
uniform float uEnergySpeed;

varying vec3 vNormalV;
varying vec3 vViewDir;
varying vec3 vWorld;
varying float vCut;
varying float vContact;

void main() {
  if (vCut > 0.0) discard;
  if (uSliceOn > 0.5 && vWorld.y > uSliceY) discard;

  vec3 n = normalize(vNormalV);
  vec3 v = normalize(vViewDir);
  float fresnel = pow(1.0 - abs(dot(n, v)), uFresnelPower) * uFresnelIntensity;

  // two scanline sets at different rates so it never reads as a barber pole
  float scan = smoothstep(0.25, 1.0, 0.5 + 0.5 * sin(vWorld.y * uScanDensity - uTime * uScanSpeed));
  float fine = 0.5 + 0.5 * sin(vWorld.y * uScanDensity * 3.7 + uTime * uScanSpeed * 0.35);

  float flicker = 1.0 - uFlicker * 0.5 + uFlicker * 0.5 * sin(uTime * 37.0) * sin(uTime * 11.0);
  float band = step(0.988, fract(sin(floor(vWorld.y * 36.0) * 12.9898 + uTime * 1.7) * 43758.5453));
  float drop = 1.0 - band * 0.65 * uGlitch;

  float edgeGlow = smoothstep(0.22, 0.0, abs(vCut));
  float flashBand = smoothstep(0.16, 0.0, abs(vWorld.y - uFlashY)) * uFlash;
  float hoverGlow = uHover * (0.22 + fresnel * 0.7);
  float flow = 0.5 + 0.5 * sin(vWorld.y * 11.0 - uTime * uEnergySpeed * 4.0);
  float energy = uEnergy * (0.18 + flow * 0.82);
  float alpha = (0.07 + fresnel * 0.85 + scan * 0.10 + fine * 0.03
                 + edgeGlow * 0.55 + vContact * 0.9
                 + hoverGlow * 0.35 + flashBand * 0.8 + energy * 0.12) * uOpacity * flicker * drop;

  vec3 color = mix(uCore, uRim, clamp(fresnel + scan * 0.25 + hoverGlow, 0.0, 1.0));
  color += uRim * scan * 0.35;
  color += uAccent * edgeGlow * 0.8;
  color += uAccent * vContact * 1.2;
  color += uAccent * hoverGlow * 0.9;
  color += uAccent * flashBand * 1.6;
  color += uAccent * energy * (0.35 + scan * 0.65);

  // STRESS_TEST: thermal load ramps from cyan through amber to crimson.
  if (uDiagMode > 0.5 && uDiagMode < 1.5) {
    float thermal = clamp(uStress + 0.07 * sin(uTime * 7.0 + vWorld.y * 9.0), 0.0, 1.0);
    vec3 warning = mix(vec3(1.0, 0.62, 0.16), vec3(1.0, 0.10, 0.24), smoothstep(0.55, 1.0, thermal));
    color = mix(color, warning, 0.52 + thermal * 0.38);
    color += warning * thermal * 0.35;
    alpha = max(alpha, 0.10 + thermal * 0.22);
  }

  // WIREFRAME_CAD: crisp vector grid and construction lines, almost no fill.
  if (uDiagMode > 1.5) {
    vec3 cell = abs(fract(vWorld * 5.0) - 0.5);
    float line = smoothstep(0.455, 0.5, max(max(cell.x, cell.y), cell.z));
    float axis = smoothstep(0.485, 0.5, max(cell.x, max(cell.y, cell.z)));
    color = mix(vec3(0.01, 0.05, 0.07), uAccent, line * 0.8 + axis * 0.2);
    color += uAccent * fresnel * 0.55;
    alpha = (0.035 + line * 0.42 + axis * 0.22 + fresnel * 0.28) * uOpacity;
  }

  gl_FragColor = vec4(color, clamp(alpha, 0.0, 1.0));
}
`;

// shared so one update per frame drives every hologram material
const shared = {
  uTime: { value: 0 },
  uGlitch: { value: 0 },
  uReveal: { value: 1 },
  uYRange: { value: new THREE.Vector2(-2, 2) },
  uSliceOn: { value: 0 },
  uSliceY: { value: 999 },
  uHandActive: { value: 0 },
  uHandRadius: { value: 0.85 },
  uHandPoints: {
    value: Array.from({ length: MAX_HAND_POINTS }, () => new THREE.Vector3(9999, 9999, 9999)),
  },
};

export function createHologramMaterial({
  preset = "cyan",
  tint = null,
  tintMix = 0.35,
  opacity = 1,
  scan = 26,
  speed = 1.5,
  vfx = null,
} = {}) {
  const palette = presetFor(preset);
  const primary = vfx?.palette?.primary || palette.rim;
  const core = vfx?.palette?.secondary || palette.core;
  const accent = vfx?.palette?.accent || palette.accent;
  const rim = new THREE.Color(primary);
  if (tint) rim.lerp(new THREE.Color(tint), Math.min(1, Math.max(0, tintMix)));

  return new THREE.ShaderMaterial({
    uniforms: {
      uTime: shared.uTime,
      uGlitch: shared.uGlitch,
      uReveal: shared.uReveal,
      uYRange: shared.uYRange,
      uSliceOn: shared.uSliceOn,
      uSliceY: shared.uSliceY,
      uHandActive: shared.uHandActive,
      uHandRadius: shared.uHandRadius,
      uHandPoints: shared.uHandPoints,
      uRim: { value: rim },
      uCore: { value: new THREE.Color(core) },
      uAccent: { value: new THREE.Color(accent) },
      uOpacity: { value: opacity },
      uScanDensity: { value: vfx?.scanlineDensity ?? scan },
      uScanSpeed: { value: vfx?.scanlineSpeed ?? speed },
      uFresnelPower: { value: vfx?.fresnelPower ?? 2.4 },
      uFresnelIntensity: { value: vfx?.fresnelIntensity ?? 1 },
      uFlicker: { value: vfx?.flickerAmount ?? 0.12 },
      uHover: { value: 0 },
      uFlash: { value: 0 },
      uFlashY: { value: 0 },
      uDiagMode: { value: 0 },
      uStress: { value: 0 },
      uEnergy: { value: 0 },
      uEnergySpeed: { value: 1 },
    },
    vertexShader,
    fragmentShader,
    transparent: true,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
}

/* Push a validated vfx config onto an existing material without a rebuild. */
export function applyVfx(material, vfx, { preset = null } = {}) {
  if (!isHologramMaterial(material) || !vfx) return;
  const palette = preset ? presetFor(preset) : null;
  const u = material.uniforms;
  const primary = vfx.palette?.primary || palette?.rim;
  const core = vfx.palette?.secondary || palette?.core;
  const accent = vfx.palette?.accent || palette?.accent;
  if (primary) u.uRim.value.set(primary);
  if (core) u.uCore.value.set(core);
  if (accent) u.uAccent.value.set(accent);
  u.uFresnelPower.value = vfx.fresnelPower;
  u.uFresnelIntensity.value = vfx.fresnelIntensity;
  u.uScanDensity.value = vfx.scanlineDensity;
  u.uScanSpeed.value = vfx.scanlineSpeed;
  u.uFlicker.value = vfx.flickerAmount;
}

export function setReveal(progress) {
  shared.uReveal.value = Math.min(1, Math.max(0, Number(progress) || 0));
}

export function setRevealRange(minY, maxY) {
  const lo = Number.isFinite(minY) ? minY : -2;
  const hi = Number.isFinite(maxY) ? maxY : 2;
  shared.uYRange.value.set(lo - 0.25, hi + 0.25);
}

export function setSlice(enabled, y = 999) {
  shared.uSliceOn.value = enabled ? 1 : 0;
  shared.uSliceY.value = Number.isFinite(y) ? y : 999;
}

/* Live MediaPipe fingertips in world space. Extra points are ignored. */
export function setHandPoints(points) {
  const list = Array.isArray(points) ? points : [];
  let active = 0;
  for (let i = 0; i < MAX_HAND_POINTS; i += 1) {
    const point = list[i];
    const target = shared.uHandPoints.value[i];
    if (point && Number.isFinite(point.x) && Number.isFinite(point.y)) {
      target.set(point.x, point.y, point.z || 0);
      active += 1;
    } else {
      target.set(9999, 9999, 9999);
    }
  }
  shared.uHandActive.value = active ? 1 : 0;
}

export function clearHandPoints() {
  setHandPoints([]);
}

export function updateHologram(seconds) {
  shared.uTime.value = seconds;
  shared.uGlitch.value = glitchPulse(seconds);
}

export function setHologramHover(material, amount) {
  if (!isHologramMaterial(material)) return;
  material.uniforms.uHover.value = Math.min(1, Math.max(0, Number(amount) || 0));
}

export function setHologramFlash(material, amount, worldY = 0) {
  if (!isHologramMaterial(material)) return;
  material.uniforms.uFlash.value = Math.min(1, Math.max(0, Number(amount) || 0));
  material.uniforms.uFlashY.value = Number.isFinite(worldY) ? worldY : 0;
}

/* Per-material diagnostic state. Mode is 0 hologram, 1 stress, 2 wireframe. */
export function setHologramDiagnostics(material, mode = 0, stress = 0) {
  if (!isHologramMaterial(material)) return;
  material.uniforms.uDiagMode.value = clampNumber(mode, 0, 2);
  material.uniforms.uStress.value = clampNumber(stress, 0, 1);
}

export function setHologramEnergy(material, value, speed = 1) {
  if (!isHologramMaterial(material)) return;
  material.uniforms.uEnergy.value = clampNumber(value, 0, 3);
  material.uniforms.uEnergySpeed.value = clampNumber(speed, 0, 8);
}

export function setHologramTint(material, color, mix = 1) {
  if (!isHologramMaterial(material) || !color) return;
  material.uniforms.uRim.value.lerp(new THREE.Color(color), Math.min(1, Math.max(0, mix)));
}

const clampNumber = (value, lo, hi) => Math.min(hi, Math.max(lo, Number(value) || 0));

export function isHologramMaterial(material) {
  return !!material && material.isShaderMaterial && "uRim" in (material.uniforms || {});
}
