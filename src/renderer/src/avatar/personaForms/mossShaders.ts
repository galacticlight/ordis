// Ordis Moss Verdin persona: GLSL (WebGL2 via three ShaderMaterial). Values written are final display values
// (no tone mapping). Palette is restricted to ink + moss / celadon / sage-white: every colour keeps G >= R >= B*0.9-ish
// so hues stay in the ~80-140 deg green band (no gold, no red/orange, no violet).

const COMMON = /* glsl */ `
uniform float uTime;
uniform float uSway;
vec3 sway(vec3 p) {
  float h = clamp((p.y - 0.55) / 2.1, 0.0, 1.6);
  float k = h * h;
  float g = sin(uTime * 0.52 + p.x * 0.35) * 0.6 + sin(uTime * 0.23 + 1.7) * 0.4;
  return vec3(g * 0.05 + sin(uTime * 1.1 + p.z * 1.7 + p.x) * 0.007, 0.0, sin(uTime * 0.37 + p.x * 0.6 + 0.8) * 0.026) * k * uSway;
}
float hash12(vec2 p) { vec3 p3 = fract(vec3(p.xyx) * 0.1031); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.x + p3.y) * p3.z); }
float vnoise(vec2 p) {
  vec2 i = floor(p), f = fract(p); vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash12(i), hash12(i + vec2(1, 0)), u.x), mix(hash12(i + vec2(0, 1)), hash12(i + vec2(1, 1)), u.x), u.y);
}
float leafMask(vec2 uv) {   // uv 0..1, y along the blade: soft-tipped willow / sage leaf
  float y = uv.y; float w = 0.47 * pow(max(sin(3.14159 * y), 0.0), 0.72) * (1.0 - 0.3 * y);
  return step(abs(uv.x - 0.5), w);
}
`;

export const BARK_VERT = COMMON + /* glsl */ `
attribute vec3 aBark;   // x: along (world units), y: around (0..1), z: path length from the roots
varying vec3 vN; varying vec3 vW; varying vec3 vBark;
void main() {
  vec3 w = (modelMatrix * vec4(position, 1.0)).xyz;
  w += sway(w);
  vW = w; vN = normalize(mat3(modelMatrix) * normal); vBark = aBark;
  gl_Position = projectionMatrix * viewMatrix * vec4(w, 1.0);
}
`;

export const BARK_FRAG = COMMON + /* glsl */ `
uniform vec3 uCamPos; uniform float uMaxPath; uniform float uActW; uniform float uSap; uniform float uGlow; uniform float uQuality;
uniform float uSpeakAmt;
varying vec3 vN; varying vec3 vW; varying vec3 vBark;
void main() {
  vec3 N = normalize(vN); vec3 V = normalize(uCamPos - vW);
  float around = vBark.y, along = vBark.x;
  float warp = vnoise(vec2(around * 9.0, along * 2.2)) * 2.4;
  if (uQuality > 0.5) warp += vnoise(vec2(around * 23.0, along * 6.0)) * 0.9;
  float ridge = smoothstep(0.05, 0.75, abs(sin(around * 6.2831 * 7.0 + warp)));
  float grain = vnoise(vec2(around * 40.0, along * 14.0));
  float fissure = smoothstep(0.25, 0.0, abs(sin(around * 6.2831 * 7.0 + warp))) * 0.8;
  vec3 col = mix(vec3(0.040, 0.044, 0.036), vec3(0.150, 0.158, 0.125), ridge * 0.7 + grain * 0.3) * (1.0 - fissure * 0.7);
  // bump: tilt the normal across the ridges so the bark catches light in strands
  N = normalize(N + cross(N, vec3(0.0, 1.0, 0.0)) * (ridge - 0.5) * 0.35);
  // moss: upper-facing surfaces and the lower trunk / roots
  float mn = vnoise(vW.xz * 6.0 + vW.y * 2.5) * 0.6 + vnoise(vW.xy * 15.0) * 0.4;
  float upF = clamp(N.y * 0.75 + 0.35, 0.0, 1.0);
  float moss = smoothstep(0.55, 0.85, upF * 0.55 + mn * 0.6 + smoothstep(0.9, 0.0, vW.y) * 0.2);
  col = mix(col, vec3(0.19, 0.27, 0.15) * (0.75 + 0.5 * mn), moss * 0.75);
  vec3 L = normalize(vec3(-0.45, 0.85, 0.55));
  float dif = max(dot(N, L), 0.0);
  vec3 amb = mix(vec3(0.05, 0.055, 0.05), vec3(0.15, 0.18, 0.15), N.y * 0.5 + 0.5);
  float rim = pow(1.0 - max(dot(N, V), 0.0), 2.6);
  vec3 c = col * (amb * 2.0 + dif * 1.25) + vec3(0.40, 0.52, 0.42) * rim * (0.10 + 0.10 * uGlow + 0.12 * uSpeakAmt);
  // act: luminous sap pulse climbing from the roots to the tips (completed work flowing to the blossoms)
  float pn = vBark.z / uMaxPath;
  float sap = exp(-abs(pn - uSap) * 60.0) * uActW;
  c += vec3(0.50, 0.70, 0.54) * sap * (0.06 + 0.6 * ridge * ridge);
  c += vec3(0.30, 0.42, 0.32) * uActW * 0.05 * ridge;
  // roots fade into the ink floor
  c *= smoothstep(-0.05, 0.12, vW.y) * 0.85 + 0.15;
  gl_FragColor = vec4(c, 1.0);
}
`;

export const LEAF_VERT = COMMON + /* glsl */ `
attribute vec3 aCol; attribute vec3 aPadN; attribute vec4 aSeed;   // seed: phase, ao, rand, depth-in-pad
uniform float uLeafScale; uniform float uSpeakAmt; uniform float uWave; uniform float uActW;
varying vec2 vUv; varying vec3 vN; varying vec3 vW; varying vec3 vCol; varying float vAo; varying float vGlow; varying vec3 vPadN;
void main() {
  vec3 lp = position; lp.xy *= uLeafScale; lp.y += 0.5 * (uLeafScale - 1.0) * 0.0;
  lp.z += lp.x * lp.x * 1.4 - lp.y * 0.15;   // slight cup + droop
  vec3 anchor = (modelMatrix * instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0)).xyz;
  vec3 w = (modelMatrix * instanceMatrix * vec4(lp, 1.0)).xyz;
  w += sway(anchor);
  float fl = sin(uTime * (2.0 + aSeed.z) + aSeed.x * 6.2831);
  w += aPadN * fl * (0.004 + 0.01 * uSpeakAmt) * (position.y + 0.5);
  vW = w; vUv = uv; vCol = aCol; vAo = aSeed.y; vPadN = aPadN;
  vN = normalize(mat3(modelMatrix) * mat3(instanceMatrix) * vec3(0.0, 0.0, 1.0));
  // speak: harmonic rings radiate out through the canopy from the heart of the tree
  float d = length(anchor - vec3(0.0, 1.55, 0.0));
  float ring = pow(0.5 + 0.5 * sin(d * 5.5 - uWave), 6.0);
  vGlow = uSpeakAmt * (0.35 + 0.65 * ring) + uActW * 0.08;
  gl_Position = projectionMatrix * viewMatrix * vec4(w, 1.0);
}
`;

export const LEAF_FRAG = COMMON + /* glsl */ `
uniform vec3 uCamPos; uniform float uQuality; uniform float uBreath;
varying vec2 vUv; varying vec3 vN; varying vec3 vW; varying vec3 vCol; varying float vAo; varying float vGlow; varying vec3 vPadN;
void main() {
  if (leafMask(vUv) < 0.5) discard;
  vec3 N = normalize(vN) * (gl_FrontFacing ? 1.0 : -1.0);
  vec3 V = normalize(uCamPos - vW);
  vec3 L = normalize(vec3(-0.45, 0.85, 0.55));
  float dif = max(dot(N, L), 0.0) * 0.8 + 0.2 * abs(dot(N, L));
  float vein = 1.0 - 0.22 * exp(-abs(vUv.x - 0.5) * 70.0);
  vec3 amb = mix(vec3(0.05, 0.065, 0.05), vec3(0.16, 0.20, 0.16), N.y * 0.5 + 0.5);
  float ao = 0.35 + 0.65 * vAo;
  vec3 c = vCol * vein * (amb * 1.9 + dif * 1.15) * ao;
  // halo-lit silhouette: pad edges facing away from the viewer catch the bloom behind the tree
  float edge = pow(1.0 - abs(dot(normalize(vPadN), V)), 2.2);
  c += vec3(0.42, 0.55, 0.44) * edge * (0.16 + 0.04 * uBreath) * (0.5 + 0.5 * vAo);
  if (uQuality > 1.5) c += vCol * max(dot(-N, L), 0.0) * 0.35 * vAo;   // translucency (high)
  c += vec3(0.62, 0.78, 0.62) * vGlow * 0.42;
  gl_FragColor = vec4(c, 1.0);
}
`;

// falling leaves: the whole fall is a closed-form function of fall time (deterministic, GPU only)
export const FALL_VERT = COMMON + /* glsl */ `
attribute vec3 aSpawn; attribute vec4 aSeed; attribute vec3 aCol;
uniform float uFallT; uniform float uSwirl; uniform float uActive; uniform float uCount; uniform float uLeafScale;
varying vec2 vUv; varying vec3 vCol; varying float vA; varying vec3 vN;
vec3 rotAxis(vec3 v, vec3 k, float a) { float c = cos(a), s = sin(a); return v * c + cross(k, v) * s + k * dot(k, v) * (1.0 - c); }
void main() {
  float P = mix(7.0, 11.5, aSeed.x);
  float ph = fract(uFallT / P + aSeed.y);
  vec3 s = aSpawn + sway(aSpawn);
  float H = s.y - 0.02;
  float y = s.y - H * (ph * 0.7 + ph * ph * 0.3);
  float tt = ph * P;
  vec2 home = s.xz * mix(1.0, 0.55, ph);                       // drift in toward the roots
  float amp = 0.10 + 0.16 * ph;
  vec2 lat = vec2(sin(tt * 1.25 + aSeed.z * 6.2831), cos(tt * 0.9 + aSeed.w * 6.2831)) * amp;
  vec2 xz = home + lat + vec2(0.18, 0.05) * ph;
  float sw = uSwirl * ph * (0.8 + aSeed.z);                    // speak: a gentle spiral around the trunk
  xz = mat2(cos(sw), -sin(sw), sin(sw), cos(sw)) * xz;
  vec3 axis = normalize(vec3(aSeed.z - 0.5, 0.45, aSeed.w - 0.5));
  float ang = tt * (1.2 + aSeed.w * 1.8) + aSeed.x * 6.2831;
  vec3 lp = vec3(position.xy * 0.085 * uLeafScale * vec2(0.62, 1.0), 0.0);
  lp = rotAxis(lp, axis, ang);
  vN = rotAxis(vec3(0.0, 0.0, 1.0), axis, ang);
  vec3 w = vec3(xz.x, y, xz.y) + lp;
  float idx = float(gl_InstanceID);
  float on = clamp((uActive - idx) / max(3.0, uCount * 0.2), 0.0, 1.0);
  vA = smoothstep(0.0, 0.06, ph) * (1.0 - smoothstep(0.82, 1.0, ph)) * on;
  vUv = uv; vCol = aCol;
  gl_Position = projectionMatrix * viewMatrix * vec4(w, 1.0);
  if (vA <= 0.001) gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
}
`;

export const FALL_FRAG = COMMON + /* glsl */ `
varying vec2 vUv; varying vec3 vCol; varying float vA; varying vec3 vN;
void main() {
  if (leafMask(vUv) < 0.5) discard;
  vec3 L = normalize(vec3(-0.45, 0.85, 0.55));
  float d = abs(dot(normalize(vN), L));
  vec3 c = vCol * (0.45 + 0.8 * d) + vec3(0.30, 0.40, 0.32) * 0.12;
  gl_FragColor = vec4(c, vA);
}
`;

// blossoms: camera-facing five-petal blooms that open in a cascade from the roots outward (act)
// LDVE-7: each bloom is ivory-white (aB.w = 0) or deep blood-red (aB.w = 1); drawn with premultiplied alpha blending.
export const BLOOM_VERT = COMMON + /* glsl */ `
attribute vec4 aB;   // order (0..1 path), seed, size, kind (0 ivory-white, 1 blood-red)
uniform float uBloomP; uniform float uWaveP; uniform float uActW; uniform float uReduced;
varying vec2 vUv; varying float vGlow; varying float vSeed; varying float vOpen; varying float vKind;
void main() {
  vec3 a = (modelMatrix * instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0)).xyz;
  a += sway(a);
  float open = smoothstep(aB.x, aB.x + 0.12, uBloomP);
  float since = uBloomP - aB.x - 0.06;
  float flash = open * exp(-max(since, 0.0) * 7.0) * (1.0 - uReduced);
  float wave = exp(-abs(uWaveP - aB.x) * 12.0) * step(0.99, open) * (1.0 - uReduced);
  float tw = 0.88 + 0.12 * sin(uTime * 1.6 + aB.y * 6.2831);
  float sz = aB.z * open * (1.0 + 0.45 * flash + 0.25 * wave) * uActW;
  vec4 mv = viewMatrix * vec4(a, 1.0);
  mv.xy += position.xy * sz * 2.6;
  vUv = uv; vSeed = aB.y; vOpen = open; vKind = aB.w;
  vGlow = (0.7 * tw + 1.1 * flash + 0.7 * wave) * uActW;
  gl_Position = projectionMatrix * mv;
  if (sz <= 0.0005) gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
}
`;

export const BLOOM_FRAG = /* glsl */ `
varying vec2 vUv; varying float vGlow; varying float vSeed; varying float vOpen; varying float vKind;
void main() {
  vec2 p = vUv * 2.0 - 1.0;
  float r = length(p);
  float rf = r * 2.2;                              // flower occupies the inner ~38%; the rest is soft glow
  float a = atan(p.y, p.x) + vSeed * 6.2831;
  float pr = 0.62 + 0.3 * cos(5.0 * a);
  float petal = 1.0 - smoothstep(pr - 0.18, pr, rf);
  float core = exp(-rf * rf * 7.0);
  float glow = exp(-r * r * 6.5);
  float lit = clamp(vGlow, 0.0, 1.6);
  // ivory / pure white: neutral, faint grey depth, saturation near zero so it never drifts to gold
  vec3 ivory = vec3(0.910, 0.902, 0.878);          // #e8e6e0
  vec3 white = vec3(0.949, 0.941, 0.925);          // #f2f0ec
  vec3 depth = vec3(0.760, 0.752, 0.730);          // petal edges / notches
  float edge = petal * smoothstep(0.25, 0.95, rf / max(pr, 0.01));
  vec3 wc = mix(ivory, depth, edge * 0.55);
  wc = mix(wc, white, core * 0.8);
  wc *= 0.82 + 0.22 * lit;
  float wa = petal * 0.97 + glow * 0.30 * (1.0 - petal);
  // deep blood-red: ruby-crimson body, darker core, luminous crimson rim so it reads on the dark sage
  vec3 ruby  = vec3(0.431, 0.047, 0.086);          // #6e0c16 core
  vec3 blood = vec3(0.659, 0.082, 0.137);          // #a81523 petal
  vec3 ember = vec3(0.749, 0.114, 0.173);          // #bf1d2c glow
  float rim = petal * smoothstep(0.45, 1.0, rf / max(pr, 0.01));
  vec3 rc = mix(blood, ruby, core * 0.45);
  rc = mix(rc, ember, rim * 0.9);
  rc *= 0.85 + 0.25 * lit;
  float ra = petal * 0.98 + glow * 0.42 * (1.0 - petal);
  vec3 c = mix(wc, rc, vKind);
  float al = mix(wa, ra, vKind);
  // halos: ivory keeps its soft halo; blood-red gets no wide halo, only a narrow crimson rim just outside the petals,
  // because a faint red halo alpha-blended over sage leaves turns muddy olive/khaki (measured as gold-hue pixels)
  float rimA = (1.0 - smoothstep(pr / 2.2 + 0.02, pr / 2.2 + 0.14, r)) * 0.55;
  al = mix(al, petal * 0.98 + rimA * (1.0 - petal), vKind);
  vec3 halo = mix(white, ember, vKind);
  c = mix(halo, c, petal);                        // outside the petals the soft halo carries the bloom's own hue
  // ink keyline just outside the petals: antialiased petal edges then blend red/ivory -> ink, never red -> sage,
  // which produced muddy olive/khaki edge pixels (counted in the gold hue band)
  float outer = 1.0 - smoothstep(pr + 0.02, pr + 0.24, rf);
  c = mix(vec3(0.043, 0.039, 0.035), c, petal);    // #0b0a09 ink
  al = max(al, outer * mix(0.0, 0.92, vKind) * clamp(vGlow / 0.6, 0.0, 1.0));
  al *= clamp(vGlow / 0.6, 0.0, 1.0);              // fades with the act weight
  gl_FragColor = vec4(c * al, al);                // premultiplied
}
`;

// pollen / spore motes rising from opened blossoms (act)
export const MOTE_VERT = COMMON + /* glsl */ `
attribute vec3 aHome; attribute vec4 aM;   // order, seed, speed, size
uniform float uBloomP; uniform float uActW; uniform float uMoteT;
varying vec2 vUv; varying float vA;
void main() {
  float P = mix(3.0, 5.5, aM.y);
  float ph = fract(uMoteT / P + aM.y * 7.31);
  vec3 h = aHome + sway(aHome);
  vec3 w = h + vec3(sin(ph * 6.0 + aM.y * 40.0) * 0.07 * ph, ph * (0.45 + 0.5 * aM.z), cos(ph * 5.0 + aM.y * 23.0) * 0.07 * ph);
  float open = smoothstep(aM.x + 0.1, aM.x + 0.3, uBloomP);
  vA = sin(3.14159 * ph) * open * uActW;
  vec4 mv = viewMatrix * vec4(w, 1.0);
  mv.xy += position.xy * aM.w;
  vUv = uv;
  gl_Position = projectionMatrix * mv;
  if (vA <= 0.001) gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
}
`;
export const MOTE_FRAG = /* glsl */ `
varying vec2 vUv; varying float vA;
void main() { vec2 p = vUv * 2.0 - 1.0; float g = exp(-dot(p, p) * 5.0); gl_FragColor = vec4(vec3(0.66, 0.80, 0.68) * g * vA * 0.9, 1.0); }
`;

// halo bloom behind the tree: soft mist + faint thin ring (breathing), harmonic rings when speaking
export const HALO_VERT = /* glsl */ `
varying vec2 vUv;
void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }
`;
export const HALO_FRAG = /* glsl */ `
uniform float uBreath; uniform float uSpeakAmt; uniform float uSpeakW; uniform float uWave; uniform float uActW; uniform float uQuality; uniform float uSize;
varying vec2 vUv;
void main() {
  float r = length(vUv - 0.5) * uSize;              // world units from the halo centre
  float b = 0.5 + 0.5 * uBreath;
  float mist = exp(-r * r * 0.30) * (0.135 + 0.04 * b) + exp(-r * r * 1.4) * 0.05;
  float ring = exp(-pow((r - 2.15 - 0.05 * uBreath) / 0.30, 2.0)) * (0.045 + 0.022 * b);
  float h = 0.0;
  float n = uQuality > 1.5 ? 4.0 : (uQuality > 0.5 ? 3.0 : 2.0);
  for (int i = 0; i < 4; i++) {
    if (float(i) >= n) break;
    float f = fract(uWave * 0.16 + float(i) / n);
    float ri = 0.5 + f * 2.4;
    h += exp(-pow((r - ri) / (0.10 + 0.12 * f), 2.0)) * (1.0 - f) * (1.0 - f);
  }
  float speak = uSpeakAmt * (0.10 * h + 0.08 * exp(-r * r * 0.55)) + uSpeakW * 0.02 * exp(-r * r * 0.4);
  float act = uActW * 0.025 * exp(-r * r * 0.5);
  vec3 c = vec3(0.50, 0.62, 0.50) * (mist + ring) + vec3(0.74, 0.84, 0.70) * speak + vec3(0.55, 0.70, 0.56) * act;
  gl_FragColor = vec4(c, 1.0);
}
`;

// ground mist under the roots
export const GROUND_FRAG = /* glsl */ `
uniform float uBreath; varying vec2 vUv;
void main() { float r = length(vUv - 0.5) * 2.0; float g = exp(-r * r * 5.0) * (0.05 + 0.01 * uBreath); gl_FragColor = vec4(vec3(0.45, 0.56, 0.46) * g, 1.0); }
`;
