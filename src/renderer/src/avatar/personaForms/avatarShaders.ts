// Ordis Avatar persona shaders: a full-screen SDF raymarch of an original form.
//   crown: a faceted trihedral shell (triangular pyramid, chamfered edges, engraved inner-triangle groove)
//   skirt: the lower band of the same pyramid, split from the crown by a horizontal seam
//   heart: a liquid-mercury core inside the shell, seen through the seam
//   bar:   a split horizontal fulcrum below (the AVATAR badge's triangle-over-bar, rendered as sculpture)
//   shards: three small orbiting octahedra (std/high only)
// Accent colours are the Avatar palette in src/shared/personality/profiles.ts (CHARACTER_PROFILE_PALETTES.avatar).
export const VERT = /* glsl */ `
void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }
`;

export const FRAG = /* glsl */ `
precision highp float;
uniform vec2 uRes;
uniform float uYaw;       // whole-form yaw (rad)
uniform float uSkirtYaw;  // extra skirt yaw (act lock-in detents)
uniform float uLift;      // crown / skirt / heart vertical offset
uniform float uBarLift;   // fulcrum bar vertical offset
uniform float uSep;       // crown-skirt separation (seam opening)
uniform float uSeam;      // seam + groove energy 0..1
uniform float uRim;       // violet grazing rim 0..1
uniform float uSpeak;     // speech envelope x speak weight
uniform float uActW;      // act weight
uniform vec3 uPulse[3];   // act scan pulses: x radius, y intensity
uniform float uWave;      // standing-wave temporal phase (speak)
uniform float uFlux;      // heart flux phase
uniform vec2 uShard;      // orbit radius, orbit angle
uniform float uAlphaOut;  // 1 = transparent background (integration preview)
uniform float uFocal;

#ifndef STEPS
#define STEPS 56
#endif
#ifndef QUALITY
#define QUALITY 0
#endif

// Avatar palette (profiles.ts:197 gold 0x8c6fd6, :199 cyan 0x6b3fc9, :200 cyanHi 0xb39cf0), sRGB -> linear.
const vec3 VIOLET      = vec3(0.147, 0.050, 0.578);  // #6b3fc9
const vec3 VIOLET_SOFT = vec3(0.262, 0.159, 0.672);  // #8c6fd6
const vec3 VIOLET_HI   = vec3(0.451, 0.333, 0.871);  // #b39cf0
// Ink base (portfolio): #0f0e0d centre, #0b0a09 edge, linear.
const vec3 INK_C = vec3(0.0048, 0.0044, 0.0040);
const vec3 INK_E = vec3(0.0033, 0.0030, 0.0027);

const float APEX = 1.05;   // crown apex height
const float BASE = -0.55;  // skirt base height
const float H = 1.6;       // APEX - BASE
const float RI = 0.57;     // base-triangle inradius (front silhouette width:height ~ the badge's 16:13)
const float TH = 0.06;     // shell thickness
const float YS = -0.12;    // seam height
const float SEAMW = 0.014; // seam half-gap at rest
const float CH = 0.028;    // edge chamfer depth
const float BARY = -1.08;  // fulcrum bar height
const vec3 CAM = vec3(0.0, -0.2, 5.4);
const vec3 TARGET = vec3(0.0, -0.06, 0.0);
const float BOUND_R = 1.62;
const vec3 BOUND_C = vec3(0.0, -0.06, 0.0);
float gPix = 0.002;   // world size of one pixel at the shaded point (set in main): thin emissive lines are filtered by it
const vec3 LDIR = vec3(-0.5345, 0.7016, 0.4714);

// rotate around y; azimuth = atan(x, z)
vec3 rotY(vec3 p, float a) { float c = cos(a), s = sin(a); return vec3(p.x * c + p.z * s, p.y, p.z * c - p.x * s); }
// fold into the canonical 120-degree sector (face centred on +z)
vec3 fold3(vec3 p) {
  float a = atan(p.x, p.z);
  float k = floor((a + 1.0471976) / 2.0943951);
  return rotY(p, -k * 2.0943951);
}
float pyramid(vec3 q) {
  float face = (q.z * H + (q.y - APEX) * RI) / 1.66167;           // sqrt(H^2 + RI^2)
  float h = dot(vec2(abs(q.x), q.z), vec2(0.8660254, 0.5));
  float edge = (h * H + (q.y - APEX) * 2.0 * RI) / 1.96155 + CH;   // sqrt(H^2 + (2RI)^2)
  float top = q.y - (APEX - 0.035);
  return max(max(face, edge), top);
}
const vec3 FN = vec3(0.0, 0.343028, 0.962889);   // canonical face normal (0, RI, H) / |.|
const float VSEAM = 0.016;                         // half-gap of the vertical (edge) seams

// local frames
vec3 formP(vec3 p) { return rotY(p - vec3(0.0, uLift, 0.0), -uYaw); }
// plates explode along their own face normal; the crown also rises, the skirt settles
vec3 crownQ(vec3 f) { return fold3(f - vec3(0.0, uSep * 0.6, 0.0)) - FN * (uSep * 0.7); }
vec3 skirtQ(vec3 f) { return fold3(rotY(f + vec3(0.0, uSep * 0.35, 0.0), -uSkirtYaw)) - FN * (uSep * 0.5); }
vec3 barP(vec3 p) { return rotY(p - vec3(0.0, BARY + uBarLift, 0.0), -uYaw * 0.8); }

float smin(float a, float b, float k) { float h = clamp(0.5 + 0.5 * (b - a) / k, 0.0, 1.0); return mix(b, a, h) - k * h * (1.0 - h); }
float smax(float a, float b, float k) { return -smin(-a, -b, k); }
// signed distance to the sector boundary (edge plane through the axis): ~0 at the edge, negative at face centre
float edgeS(vec3 q) { return dot(vec2(abs(q.x), q.z), vec2(0.5, -0.8660254)); }
float plate(vec3 q) {
  float o = pyramid(q);
  float d = max(o, -(o + TH));
  d = smax(d, BASE - q.y, 0.012);          // softened lip: no aliasing sparkle on the open rim
  return smax(d, edgeS(q) + VSEAM, 0.008);
}
// two short engraved rank lines low on each crown plate (tactical marking, faint violet)
float rankLines(vec3 q) {
  float y1 = abs(q.y - (YS + 0.085)), y2 = abs(q.y - (YS + 0.125));
  return max(min(y1, y2), abs(q.x) - 0.15);
}
float crownD(vec3 q) {
  return smax(plate(q), (YS + SEAMW) - q.y, 0.008);
}
float skirtD(vec3 q) { return smax(plate(q), q.y - (YS - SEAMW), 0.008); }
float heartD(vec3 f) {
  vec3 c = f - vec3(0.0, YS + 0.07, 0.0);
  float r = length(c);
  vec3 n = c / max(r, 1e-4);
  float lower = r - (0.29 + 0.012 * uSpeak);
  float upper = length(f - vec3(0.0, 0.36, 0.0)) - 0.15;
  float d = smin(lower, upper, 0.2);
  float flux = 0.006 * sin(9.0 * n.x + uFlux) * sin(8.0 * n.y - uFlux * 0.7) * sin(7.0 * n.z + uFlux * 1.3);
  float sw = 0.028 * uSpeak * sin(11.0 * n.x) * sin(11.0 * n.y) * sin(11.0 * n.z) * cos(uWave);
  return (d - flux - sw) * 0.8;
}
// fulcrum: a tapered blade with a hexagonal (keeled) section, split at the centre around a mercury node
float barD(vec3 b) {
  float ax = abs(b.x);
  float taper = 1.0 - 0.5 * pow(min(ax / 1.06, 1.0), 2.0);
  vec2 s = vec2(abs(b.y) / taper, abs(b.z));
  float d = max(s.x - 0.034, s.y + s.x * 0.9 - 0.1) * taper;
  d = max(d, ax + abs(b.y) * 2.5 + abs(b.z) * 0.4 - 1.08);        // chiselled tips
  d = max(d, 0.05 - ax);                                           // split at the fulcrum
  float g = max(max(abs(b.y) - 0.0045, ax - 0.98), -(b.z - (0.1 - 0.01)));  // keel groove
  return smax(d, -g, 0.004);
}
float nodeD(vec3 b) { return length(b) - 0.03; }
float shardsD(vec3 p) {
  float d = 1e9;
  for (int k = 0; k < 3; k++) {
    float a = uShard.y + float(k) * 2.0943951;
    vec3 c = vec3(sin(a) * uShard.x, -0.12 + 0.04 * sin(a * 2.0 + 1.0), cos(a) * uShard.x);
    vec3 q = abs(rotY(p - c, a * 1.5));
    d = min(d, (q.x + q.y * 0.42 + q.z - 0.042) * 0.57735);
  }
  return d;
}

// returns (distance, material): 1 crown, 2 skirt, 3 heart / node, 4 bar, 5 shard
vec2 map(vec3 p) {
  vec3 f = formP(p);
  vec2 r = vec2(crownD(crownQ(f)), 1.0);
  float s = skirtD(skirtQ(f)); if (s < r.x) r = vec2(s, 2.0);
  float h = heartD(f); if (h < r.x) r = vec2(h, 3.0);
  vec3 bp = barP(p);
  float b = barD(bp); if (b < r.x) r = vec2(b, 4.0);
  float nd = nodeD(bp); if (nd < r.x) r = vec2(nd, 3.0);
#if QUALITY >= 1
  float k = shardsD(p); if (k < r.x) r = vec2(k, 5.0);
#endif
  return r;
}
float mapD(vec3 p) { return map(p).x; }

vec3 calcNormal(vec3 p) {
  const vec2 e = vec2(0.0012, -0.0012);
  return normalize(e.xyy * mapD(p + e.xyy) + e.yyx * mapD(p + e.yyx) + e.yxy * mapD(p + e.yxy) + e.xxx * mapD(p + e.xxx));
}

// procedural studio: neutral softboxes, ink void, one sparse violet strip behind (grazing rim only)
vec3 env(vec3 r) {
  float az = atan(r.x, r.z);
  vec3 c = vec3(0.003);
  c += vec3(0.86, 0.88, 0.92) * 1.25 * smoothstep(0.62, 0.82, r.y) * smoothstep(0.6, 0.35, abs(r.x));
  c += vec3(1.0, 0.985, 0.96) * 2.4 * smoothstep(0.11, 0.035, abs(az + 1.0)) * smoothstep(-0.35, 0.0, r.y) * smoothstep(0.85, 0.55, r.y);
  c += vec3(0.80, 0.84, 0.90) * 0.9 * smoothstep(0.2, 0.06, abs(az - 1.42)) * smoothstep(-0.25, 0.1, r.y) * smoothstep(0.75, 0.45, r.y);
  c += vec3(0.75, 0.78, 0.84) * 0.6 * smoothstep(0.12, 0.03, abs(abs(az) - 2.05)) * smoothstep(0.0, 0.25, r.y) * smoothstep(0.7, 0.4, r.y);  // kickers
  c += vec3(0.05, 0.05, 0.055) * smoothstep(0.2, 0.9, r.y);  // soft ceiling
  c += VIOLET_SOFT * (0.3 + 1.2 * uRim) * smoothstep(0.3, 0.06, abs(abs(az) - 2.55)) * smoothstep(-0.45, -0.2, r.y) * smoothstep(0.1, -0.1, r.y);
  c += vec3(0.018) * exp(-abs(r.y) * 9.0);
  c += vec3(1.0, 0.99, 0.97) * 3.2 * smoothstep(0.03, 0.01, abs(az - 1.18)) * smoothstep(0.25, 0.4, r.y) * smoothstep(0.85, 0.72, r.y);  // blade light: crisp facet streak
#if QUALITY >= 2
  c += vec3(0.9, 0.92, 0.95) * 0.9 * smoothstep(0.03, 0.008, abs(az - 0.42)) * smoothstep(0.1, 0.3, r.y) * smoothstep(0.6, 0.4, r.y);
#endif
  return c;
}

// act: stepped scan lines travelling away from the seam (up the crown, down the skirt);
// speak: stationary harmonic bands parallel to the seam that swell with the voice. Both horizontal, never radial.
float pulseField(vec3 pf) {
  float d = abs(pf.y - YS) * 1.15;
  float e = 0.0;
  for (int i = 0; i < 3; i++) {
    float R = floor(uPulse[i].x * 12.0) / 12.0;     // stepped wavefront (crisp, tactical)
    float lw = max(0.004, gPix * 0.75);
    e += uPulse[i].y * (1.0 - smoothstep(lw, lw + max(0.009, gPix), abs(d - R))) * (0.004 / lw);
  }
  return e * uActW;
}
float standField(vec3 pf) {
  float d = abs(pf.y - YS);
  float w = pow(abs(cos(d * 3.14159 * 5.0)), 48.0) * (0.6 + 0.4 * cos(uWave)) * smoothstep(0.75, 0.2, d);
  return w * uSpeak;
}

vec3 shade(vec3 p, vec3 rd, float mat) {
  vec3 n = calcNormal(p);
  vec3 v = -rd;
  float fv = dot(n, v);
  if (fv < 0.02) n = normalize(n + v * (0.02 - fv));   // silhouette / near-miss: keep the normal front-facing
  float ndv = clamp(dot(n, v), 0.0, 1.0);
  vec3 r = reflect(rd, n);
  vec3 f = formP(p);
  float ys = YS + uLift;
  float ao = 1.0;
#if QUALITY >= 1
  float occ = 0.0, sca = 1.0;
  for (int i = 1; i <= (QUALITY >= 2 ? 5 : 3); i++) {
    float hh = 0.02 * float(i);
    occ += (hh - mapD(p + n * hh)) * sca; sca *= 0.75;
  }
  ao = clamp(1.0 - 3.5 * occ, 0.25, 1.0);
#endif
  float seamProx = exp(-abs(f.y - YS) * 34.0);
  vec3 col;
  if (mat > 2.5 && mat < 3.5) {
    // liquid-mercury heart: bright, nearly perfect mirror, lit from within the seam
    vec3 F0 = vec3(0.80, 0.81, 0.84);
    vec3 F = F0 + (1.0 - F0) * pow(1.0 - ndv, 5.0);
    col = env(r) * F * 0.6;
    col += VIOLET_HI * (0.10 + 0.9 * uSeam) * (0.35 + 0.65 * pow(1.0 - ndv, 2.0));
    col += vec3(1.0) * pow(max(dot(r, LDIR), 0.0), 220.0) * 2.5;
  } else {
    // dark liquid-titanium / obsidian plates
    vec3 F0 = mat > 4.5 ? vec3(0.42, 0.42, 0.45) : (mat > 3.5 ? vec3(0.15, 0.15, 0.16) : vec3(0.17, 0.17, 0.185));
    vec3 F = F0 + (1.0 - F0) * pow(1.0 - ndv, 5.0);
    col = vec3(0.006, 0.006, 0.0068) * (0.25 + 0.75 * max(dot(n, LDIR), 0.0));
    col += env(r) * F;
    col += vec3(1.0, 0.98, 0.95) * pow(max(dot(n, normalize(LDIR + v)), 0.0), 260.0) * 1.6 * F;
    col += VIOLET_SOFT * uRim * 0.55 * pow(1.0 - ndv, 4.0);                  // grazing violet rim
    vec3 em = vec3(0.0);
    if (mat < 2.5) {
      vec3 q = mat < 1.5 ? crownQ(f) : skirtQ(f);
      // seam walls and plate lips pick up the heart's violet light (horizontal + vertical seams)
      float vProx = exp(-abs(edgeS(q) + VSEAM) * 55.0) * smoothstep(0.02, -0.03, pyramid(q) + TH * 0.5 - 0.03);
      em += VIOLET * (seamProx + vProx * 0.8) * (0.12 + 1.5 * uSeam);
      em += VIOLET_HI * pulseField(f) * 2.2 + VIOLET_SOFT * standField(f) * 0.75;
    } else if (mat > 3.5 && mat < 4.5) {
      vec3 b = barP(p);
      float lw = max(0.0035, gPix * 0.75);
      float gm = (1.0 - smoothstep(lw, lw + gPix, abs(b.y))) * (0.0035 / lw) * step(abs(b.x), 0.98) * smoothstep(0.084, 0.09, b.z);
      // speak: harmonic standing wave along the bar; act: pulses ride outward from the fulcrum
      float harm = pow(abs(cos(b.x * 7.0 * 3.14159 / 2.0)), 6.0) * (0.55 + 0.45 * cos(uWave)) * uSpeak;
      float trav = 0.0;
      for (int i = 0; i < 3; i++) {
        float R = floor(uPulse[i].x * 12.0) / 12.0;
        trav += uPulse[i].y * (1.0 - smoothstep(0.02, 0.07, abs(abs(b.x) - R)));
      }
      em += VIOLET * gm * (0.3 + 1.6 * uSeam + 2.2 * harm + 3.0 * trav * uActW);
      em += VIOLET_HI * gm * trav * uActW * 1.2;
    }
    col += em;
  }
  return col * ao;
}

// emitter distance for the in-air glow (std/high): the heart's light leaking through the seams, and the keel line
float glowD(vec3 p) {
  float h = heartD(formP(p)) / 0.8;
  vec3 b = barP(p);
  float line = length(vec2(b.y, b.z - 0.092)) + max(abs(b.x) - 0.98, 0.0);
  return min(max(h, 0.0) * 1.6, line);
}

vec3 aces(vec3 x) { return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0.0, 1.0); }
float hash12(vec2 p) { vec3 p3 = fract(vec3(p.xyx) * 0.1031); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.x + p3.y) * p3.z); }

void main() {
  vec2 uv = (gl_FragCoord.xy - 0.5 * uRes) / uRes.y;
  vec3 bg = mix(INK_C, INK_E, smoothstep(0.15, 0.95, length(uv * vec2(0.8, 1.0))));
  // camera
  vec3 ww = normalize(TARGET - CAM), uu = normalize(cross(ww, vec3(0.0, 1.0, 0.0))), vv = cross(uu, ww);
  vec3 rd = normalize(uv.x * uu + uv.y * vv + uFocal * ww);
  vec3 ro = CAM;
  vec3 col = bg; float alpha = 0.0; vec3 glow = vec3(0.0);
  vec3 oc = ro - BOUND_C;
  float bb = dot(oc, rd), cc = dot(oc, oc) - BOUND_R * BOUND_R, hh = bb * bb - cc;
  if (hh > 0.0) {
    float t = max(0.0, -bb - sqrt(hh)), tMax = -bb + sqrt(hh);
    float pix = 1.5 / (uRes.y * uFocal);
    float minD = 1e9, tMin = t; bool hit = false;
    for (int i = 0; i < STEPS; i++) {
      vec3 p = ro + rd * t;
      float d = mapD(p);
      float rel = d / t;
      if (rel < minD) { minD = rel; tMin = t; }
      if (d < 0.0006 * t) { hit = true; break; }
#if QUALITY >= 1
      float gd = glowD(p);
      glow += exp(-gd * 55.0) * min(d, 0.08);
#endif
      t += d * 0.82;
      if (t > tMax) break;
    }
    float cover = hit ? 1.0 : 1.0 - smoothstep(0.0, pix, minD);
    if (cover > 0.0) {
      vec3 p = ro + rd * (hit ? t : tMin);
      if (!hit) { for (int j = 0; j < 2; j++) { vec3 nn = calcNormal(p); p -= nn * mapD(p); } }  // near miss: project onto the surface
      gPix = pix * length(p - ro);
      vec3 m = shade(p, rd, map(p).y);
      if (!hit) m = min(m, vec3(0.06));   // near-miss AA fringe: never brighter than a dark edge
      col = mix(col, m, cover); alpha = cover;
    }
  }
  vec3 gcol = VIOLET * glow * (0.6 + 4.0 * uSeam);
  col += gcol;
  col = pow(aces(col * 1.1), vec3(1.0 / 2.2));
  col += (hash12(gl_FragCoord.xy) - 0.5) / 255.0;
  if (uAlphaOut > 0.5) {
    float a = clamp(max(alpha, dot(pow(aces(gcol * 1.1), vec3(1.0 / 2.2)), vec3(0.6))), 0.0, 1.0);
    gl_FragColor = vec4(col * a, a);
  } else {
    gl_FragColor = vec4(col, 1.0);
  }
}
`;
