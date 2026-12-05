/**
 * Raymarched implicit mercury volume: the default mercury core. The mesh sphere in
 * OrdisAvatar is only a runtime fallback (no WebGL2, or this program fails to compile/link;
 * see mercuryRenderPath.ts). The surface always carries a slow liquid flux (uFlux/uFluxTime);
 * speech deepens it (uSpeak) and adds RMS-driven ripples (uRipples).
 *
 * Perf budget (see docs/mercury-perf.md): at most MERCURY_MAX_STEPS march steps per pixel,
 * 36 at idle and 56 while speaking; the flux term is only evaluated within 0.06 of the surface.
 */
import * as THREE from 'three'
import { MERCURY_RIPPLE_DISPLACE_DEFAULT, MERCURY_SMOOTH_K_DEFAULT } from './mercuryField'

export const MERCURY_VOLUME_SIZE = 0.88
export const MERCURY_MAX_STEPS = 72

const VERT = /* glsl */ `
varying vec3 vLocalPos;
void main() {
  vLocalPos = position;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`

const FRAG = /* glsl */ `
uniform vec3 uLocalCam;
uniform vec3 uBalls[5];
uniform float uRadii[5];
uniform vec4 uRipples[3];
uniform float uTime;
uniform float uPulse;
uniform float uIdleMul;
uniform float uNoiseAmt;
uniform float uRippleDisplace;
uniform float uSmoothK;
uniform float uFlux;
uniform float uFluxTime;
uniform float uSpeak;
uniform int uSteps;
uniform sampler2D envMap;
uniform float uEnvIntensity;
uniform mat4 modelMatrix;
varying vec3 vLocalPos;

#include <cube_uv_reflection_fragment>

float D_GGX(float NoH, float roughness) {
  float a = roughness * roughness;
  float a2 = a * a;
  float d = (NoH * a2 - NoH) * NoH + 1.0;
  return a2 / max(3.14159265 * d * d, 1e-7);
}

float G_SmithGGX(float NoV, float NoL, float roughness) {
  float r = roughness + 1.0;
  float k = (r * r) / 8.0;
  return (NoV / max(NoV * (1.0 - k) + k, 1e-5)) * (NoL / max(NoL * (1.0 - k) + k, 1e-5));
}

vec3 F_Schlick(float cosTheta, vec3 F0) {
  return F0 + (1.0 - F0) * pow(clamp(1.0 - cosTheta, 0.0, 1.0), 5.0);
}

float hash(vec3 p) {
  p = fract(p * 0.3183099 + vec3(0.11, 0.17, 0.23));
  p *= 17.0;
  return fract(p.x * p.y * p.z * (p.x + p.y + p.z));
}

float valueNoise(vec3 x) {
  vec3 i = floor(x);
  vec3 f = fract(x);
  f = f * f * (3.0 - 2.0 * f);
  float n000 = hash(i);
  float n100 = hash(i + vec3(1.0, 0.0, 0.0));
  float n010 = hash(i + vec3(0.0, 1.0, 0.0));
  float n110 = hash(i + vec3(1.0, 1.0, 0.0));
  float n001 = hash(i + vec3(0.0, 0.0, 1.0));
  float n101 = hash(i + vec3(1.0, 0.0, 1.0));
  float n011 = hash(i + vec3(0.0, 1.0, 1.0));
  float n111 = hash(i + vec3(1.0, 1.0, 1.0));
  float nx00 = mix(n000, n100, f.x);
  float nx10 = mix(n010, n110, f.x);
  float nx01 = mix(n001, n101, f.x);
  float nx11 = mix(n011, n111, f.x);
  return mix(mix(nx00, nx10, f.y), mix(nx01, nx11, f.y), f.z);
}

float smin(float a, float b, float k) {
  float h = max(k - abs(a - b), 0.0) / max(k, 1e-5);
  return min(a, b) - h * h * k * 0.25;
}

float rippleDisp(float rad, float life, float amp, float speed) {
  float expand = life * life * (3.0 - 2.0 * life);
  float ringR = expand * 0.42 * max(0.01, speed);
  float bandW = 0.035 + 0.028 * amp;
  float ring = abs(rad - ringR);
  float band = exp(-(ring * ring) / (bandW * bandW * 0.55));
  float attack = smoothstep(0.0, 0.12, life);
  float release = 1.0 - smoothstep(0.18, 1.0, life);
  return band * attack * release * amp * uRippleDisplace;
}

// Always-on liquid flux: a few incommensurate travelling waves, amplitude uFlux.
float fluxDisp(vec3 p) {
  float t = uFluxTime;
  float w = sin(p.x * 21.0 + t * 1.3) * sin(p.y * 19.0 - t * 1.1)
          + 0.6 * sin(p.z * 23.0 + p.x * 7.0 + t * 0.9)
          + 0.5 * sin((p.x + p.y - p.z) * 15.0 - t * 1.7);
  return w * uFlux * 0.476;
}

// Smooth-union of sphere SDFs, plus the flux near the surface. The flux gradient is bounded
// (|grad| <= ~30 * uFlux), and march() under-steps by 0.8 to stay conservative.
float fieldSdf(vec3 p) {
  float d = length(p - uBalls[0]) - uRadii[0];
  for (int i = 1; i < 5; i++) {
    d = smin(d, length(p - uBalls[i]) - uRadii[i], uSmoothK);
  }
  if (d < 0.06) d -= fluxDisp(p);
  return d;
}

float speechRipple(vec3 p) {
  float rad = length(p);
  float ripple = 0.0;
  for (int i = 0; i < 3; i++) {
    float life = uRipples[i].x;
    float amp = uRipples[i].y;
    float speed = uRipples[i].z;
    if (life < 0.999 && amp > 0.001) {
      ripple += rippleDisp(rad, life, amp, speed);
    }
  }
  return ripple;
}

vec3 fieldNormal(vec3 p) {
  const float e = 0.0024;
  vec2 k = vec2(1.0, -1.0);
  return normalize(
    k.xyy * fieldSdf(p + k.xyy * e) +
    k.yyx * fieldSdf(p + k.yyx * e) +
    k.yxy * fieldSdf(p + k.yxy * e) +
    k.xxx * fieldSdf(p + k.xxx * e)
  );
}

bool march(vec3 ro, vec3 rd, out vec3 hitP, out float tHit) {
  float start = length(vLocalPos - ro);
  float t = max(0.0, start - 0.002);
  float maxT = t + 1.6;
  for (int i = 0; i < ${MERCURY_MAX_STEPS}; i++) {
    if (i >= uSteps) break;
    vec3 p = ro + rd * t;
    float d = fieldSdf(p);
    if (d < 0.0015) {
      hitP = p;
      tHit = t;
      return true;
    }
    t += max(d * 0.8, 0.0015);
    if (t > maxT) break;
  }
  return false;
}

void main() {
  vec3 ro = uLocalCam;
  vec3 rd = normalize(vLocalPos - ro);
  vec3 p;
  float tHit;
  if (!march(ro, rd, p, tHit)) discard;

  vec3 Nlocal = fieldNormal(p);
  float ripple = speechRipple(p);
  float n = valueNoise(p * 3.4 + vec3(uFluxTime * 0.31, uFluxTime * 0.2, -uFluxTime * 0.17));
  vec3 radial = length(p) > 1e-4 ? normalize(p) : Nlocal;
  Nlocal = normalize(Nlocal + radial * ripple * 10.0 + vec3(n - 0.5) * uNoiseAmt * 0.35);

  vec3 N = normalize(mat3(modelMatrix) * Nlocal);
  vec3 worldP = (modelMatrix * vec4(p, 1.0)).xyz;
  vec3 V = normalize(cameraPosition - worldP);
  vec3 L = normalize(vec3(-2.4, 3.4, 3.2));
  vec3 H = normalize(V + L);
  vec3 R = reflect(-V, N);

  float roughness = 0.05;
  vec3 F0 = vec3(0.604, 0.643, 0.659);
  float NdotL = max(dot(N, L), 0.0);
  float NdotV = max(dot(N, V), 1e-4);
  float NdotH = max(dot(N, H), 0.0);
  float VdotH = max(dot(V, H), 0.0);
  vec3 spec = (D_GGX(NdotH, roughness) * G_SmithGGX(NdotV, NdotL, roughness) * F_Schlick(VdotH, F0))
    / max(4.0 * NdotV * NdotL, 1e-4);
  vec3 Lo = spec * vec3(1.0, 0.965, 0.910) * 0.85 * NdotL;
  vec3 Fr = F0 + (max(vec3(1.0 - roughness), F0) - F0) * pow(clamp(1.0 - NdotV, 0.0, 1.0), 5.0);
  vec3 fill = F0 * (0.10 + 0.22 * NdotL);
#ifdef ENVMAP_TYPE_CUBE_UV
  vec3 radiance = textureCubeUV(envMap, R, roughness).rgb;
#else
  vec3 radiance = vec3(0.18, 0.17, 0.15);
#endif
  vec3 col = fill + Lo + radiance * Fr * uEnvIntensity;
  vec3 cyan = vec3(0.494, 0.722, 0.706);
  col += cyan * uPulse * 0.42 * uIdleMul;
  col += cyan * ripple * 0.55;
  col += cyan * uSpeak * 0.16;
  gl_FragColor = vec4(col, 1.0);
#include <tonemapping_fragment>
#include <colorspace_fragment>
}
`

export function createMercuryVolume(envMap: THREE.Texture | null = null): THREE.Mesh {
  const balls = [
    new THREE.Vector3(0, 0, 0),
    new THREE.Vector3(0.048, 0.048, 0.048),
    new THREE.Vector3(0.048, -0.048, -0.048),
    new THREE.Vector3(-0.048, 0.048, -0.048),
    new THREE.Vector3(-0.048, -0.048, 0.048)
  ]
  const mat = new THREE.ShaderMaterial({
    uniforms: {
      uLocalCam: { value: new THREE.Vector3(0, 0, 3) },
      uBalls: { value: balls },
      uRadii: { value: [0.155, 0.095, 0.095, 0.095, 0.095] },
      uRipples: {
        value: [new THREE.Vector4(1, 0, 1, 0), new THREE.Vector4(1, 0, 1, 0), new THREE.Vector4(1, 0, 1, 0)]
      },
      uTime: { value: 0 },
      uPulse: { value: 1 },
      uIdleMul: { value: 1 },
      uNoiseAmt: { value: 0.04 },
      uRippleDisplace: { value: MERCURY_RIPPLE_DISPLACE_DEFAULT },
      uSmoothK: { value: MERCURY_SMOOTH_K_DEFAULT },
      uFlux: { value: 0.0045 },
      uFluxTime: { value: 0 },
      uSpeak: { value: 0 },
      uSteps: { value: 36 },
      envMap: { value: envMap },
      uEnvIntensity: { value: 1.35 }
    },
    vertexShader: VERT,
    fragmentShader: FRAG,
    transparent: false,
    depthWrite: true,
    depthTest: true
  })
  ;(mat as THREE.ShaderMaterial & { envMap: THREE.Texture | null }).envMap = envMap
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(MERCURY_VOLUME_SIZE, MERCURY_VOLUME_SIZE, MERCURY_VOLUME_SIZE), mat)
  mesh.name = 'mercury-volume'
  mesh.visible = false
  mesh.frustumCulled = false
  return mesh
}

export function mercuryVolumeMaterial(mesh: THREE.Mesh): THREE.ShaderMaterial {
  return mesh.material as THREE.ShaderMaterial
}
