/* Volumetric hologram material: fresnel rim, crawling scanlines, a projected
   flicker and a rare slice glitch. Additive so overlapping shells read as
   light rather than as a surface. */

import * as THREE from "three";
import { presetFor, glitchPulse } from "./holo-utils.js";

const vertexShader = /* glsl */ `
uniform float uTime;
uniform float uGlitch;

varying vec3 vNormalV;
varying vec3 vViewDir;
varying vec3 vWorld;

float hash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}

void main() {
  vNormalV = normalize(normalMatrix * normal);
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  vViewDir = normalize(-mv.xyz);

  vec4 world = modelMatrix * vec4(position, 1.0);
  vWorld = world.xyz;

  // A thin horizontal slice jumps sideways for a frame or two, then settles.
  float row = floor(world.y * 42.0);
  float slice = step(0.985, hash(vec2(row, floor(uTime * 6.0))));
  float shift = (hash(vec2(row, 7.0)) - 0.5) * 0.07 * slice * uGlitch;

  vec3 displaced = position + normal * slice * 0.014 * uGlitch;
  displaced.x += shift;

  gl_Position = projectionMatrix * modelViewMatrix * vec4(displaced, 1.0);
}
`;

const fragmentShader = /* glsl */ `
uniform vec3 uRim;
uniform vec3 uCore;
uniform float uTime;
uniform float uOpacity;
uniform float uScan;
uniform float uSpeed;
uniform float uGlitch;

varying vec3 vNormalV;
varying vec3 vViewDir;
varying vec3 vWorld;

void main() {
  vec3 n = normalize(vNormalV);
  vec3 v = normalize(vViewDir);
  float facing = abs(dot(n, v));
  float fresnel = pow(1.0 - facing, 2.4);

  // two scanline sets at different rates so it never reads as a barber pole
  float scan = smoothstep(0.25, 1.0, 0.5 + 0.5 * sin(vWorld.y * uScan - uTime * uSpeed));
  float fine = 0.5 + 0.5 * sin(vWorld.y * uScan * 3.7 + uTime * uSpeed * 0.35);

  float flicker = 0.9 + 0.1 * sin(uTime * 37.0) * sin(uTime * 11.0);
  float band = step(0.988, fract(sin(floor(vWorld.y * 36.0) * 12.9898 + uTime * 1.7) * 43758.5453));
  float drop = 1.0 - band * 0.65 * uGlitch;

  float alpha = (0.09 + fresnel * 0.85 + scan * 0.10 + fine * 0.03) * uOpacity * flicker * drop;

  vec3 color = mix(uCore, uRim, clamp(fresnel + scan * 0.25, 0.0, 1.0));
  color += uRim * scan * 0.35;

  gl_FragColor = vec4(color, clamp(alpha, 0.0, 1.0));
}
`;

// shared so one update per frame drives every hologram material
const shared = {
  uTime: { value: 0 },
  uGlitch: { value: 0 },
};

export function createHologramMaterial({
  preset = "cyan",
  tint = null,
  opacity = 1,
  scan = 26,
  speed = 1.5,
} = {}) {
  const palette = presetFor(preset);
  const rim = new THREE.Color(palette.rim);
  if (tint) rim.lerp(new THREE.Color(tint), 0.35);

  return new THREE.ShaderMaterial({
    uniforms: {
      uTime: shared.uTime,
      uGlitch: shared.uGlitch,
      uRim: { value: rim },
      uCore: { value: new THREE.Color(palette.core) },
      uOpacity: { value: opacity },
      uScan: { value: scan },
      uSpeed: { value: speed },
    },
    vertexShader,
    fragmentShader,
    transparent: true,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
}

export function updateHologram(seconds) {
  shared.uTime.value = seconds;
  shared.uGlitch.value = glitchPulse(seconds);
}

export function isHologramMaterial(material) {
  return !!material && material.isShaderMaterial && "uRim" in (material.uniforms || {});
}
