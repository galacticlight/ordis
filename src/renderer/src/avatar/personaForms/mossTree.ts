// Ordis Moss Verdin persona: deterministic procedural mother-tree. Ported to TypeScript from
// the Moss Verdin persona prototype's src/tree.mjs (current LDVE-7 source, not in this repo; logic unchanged).
// deterministic procedural mother-tree (pure JS + three math, no GL calls).
// Trunk, boughs and roots are custom tapered tubes swept along centripetal Catmull-Rom curves (parallel-transport
// frames), merged into one BufferGeometry. Foliage is grown as flattened cloud pads (niwaki / bonsai pruning)
// at bough tips; blossoms sit on the boughs and pad crowns, ordered by path length from the roots for the act cascade.
import { CatmullRomCurve3, Vector3, Quaternion, Matrix4 } from 'three';

export type Vec3Tuple = [number, number, number]
export type Vec4Tuple = [number, number, number, number]

interface Branch {
  curve: CatmullRomCurve3
  len: number
  r0: number
  r1: number
  depth: number
  path0: number
  flare: number
  root?: boolean
}
interface Pad {
  c: Vector3
  rx: number
  ry: number
  rz: number
  path: number
}
export interface TreeLeaf {
  m: number[]
  col: number[]
  padN: number[]
  seed: number[]
}
export interface TreeSpawn {
  s: Vec3Tuple
  seed: Vec4Tuple
  col: number[]
}
/** kind: 0 = ivory-white, 1 = blood-red (LDVE-7). */
export interface TreeBloom {
  p: Vec3Tuple
  order: number
  size: number
  kind: 0 | 1
}
export interface TreeBounds {
  minX: number
  maxX: number
  minY: number
  maxY: number
  minZ: number
  maxZ: number
}
export interface MossTree {
  bark: { pos: number[]; nor: number[]; bark: number[]; idx: number[] }
  leaves: TreeLeaf[]
  spawns: TreeSpawn[]
  blooms: TreeBloom[]
  pads: Pad[]
  maxPath: number
  bounds: TreeBounds
  counts: { branches: number; pads: number; leaves: number; blooms: number }
}

export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const V = (x: number, y: number, z: number): Vector3 => new Vector3(x, y, z);
const dirAz = (az: number, el: number): Vector3 => V(Math.cos(az) * Math.cos(el), Math.sin(el), Math.sin(az) * Math.cos(el));

// grow a smooth bough: steer the heading toward 'steer' a little each step (rise, then level out, tip relaxes)
function grow(R: () => number, start: Vector3, dir: Vector3, len: number, n: number, steer: Vector3, k: number, wob: number): CatmullRomCurve3 {
  const pts = [start.clone()];
  const p = start.clone(), d = dir.clone().normalize();
  for (let i = 0; i < n; i++) {
    d.lerp(steer, k).normalize();
    d.x += (R() - 0.5) * wob; d.z += (R() - 0.5) * wob; d.y += (R() - 0.5) * wob * 0.5; d.normalize();
    p.addScaledVector(d, len / n);
    pts.push(p.clone());
  }
  return new CatmullRomCurve3(pts, false, 'centripetal');
}

export const BLOOD_FRAC = 0.45;   // share of act blossoms that are blood-red
export function buildTree(seed = 11): MossTree {
  const R = rng(seed);
  const branches: Branch[] = [];   // { curve, len, r0, r1, depth, path0, flare }
  const pads: Pad[] = [];       // { c, rx, ry, rz, path }
  const add = (curve: CatmullRomCurve3, r0: number, r1: number, depth: number, path0: number, flare = 0): Branch => { const b = { curve, len: curve.getLength(), r0, r1, depth, path0, flare }; branches.push(b); return b; };
  const radiusAt = (b: Branch, s: number): number => b.root ? b.r0 * (0.04 + 0.96 * Math.pow(Math.min(1, s / 0.32), 0.6)) * Math.pow(1 - s, 0.9) + b.r1 : (b.r0 + (b.r1 - b.r0) * Math.pow(s, 0.85)) * (1 + b.flare * Math.exp(-s * 6)) * (1 + 0.05 * Math.sin(s * 11 + b.path0 * 3) * (b.depth < 2 ? 1 : 0));

  // trunk: a gentle S rising from a flared base
  const trunk = add(new CatmullRomCurve3([V(0, -0.06, 0), V(0.03, 0.4, 0.01), V(0.11, 0.85, 0.03), V(0.05, 1.25, 0), V(-0.07, 1.6, -0.02), V(-0.05, 1.95, 0), V(0.02, 2.22, 0.02)], false, 'centripetal'), 0.16, 0.05, 0, 0, 0.85);
  pads.push({ c: V(0.0, 2.36, 0.0), rx: 0.42, ry: 0.19, rz: 0.38, path: trunk.len + 0.12 });

  // primary boughs: [trunk s, azimuth deg, elevation deg, length, pad radius]
  const prim = [[0.47, 196, 22, 1.55, 0.6], [0.57, 12, 26, 1.45, 0.56], [0.69, 128, 36, 1.05, 0.46], [0.76, 300, 40, 1.0, 0.44], [0.86, 62, 52, 0.78, 0.4], [0.9, 236, 50, 0.75, 0.38]];
  for (const [ts, azd, eld, L, padR] of prim) {
    const az = (azd * Math.PI) / 180, el = (eld * Math.PI) / 180;
    const start = trunk.curve.getPointAt(ts);
    const steer = V(Math.cos(az), -0.06, Math.sin(az)).normalize();   // rise, arc over, relax at the tip
    const d0 = dirAz(az, el + 0.24);
    const pb = add(grow(R, start.clone(), d0, L, 12, steer, 0.15, 0.1), radiusAt(trunk, ts) * 0.58, 0.02, 1, ts * trunk.len, 0.22);
    const tip = pb.curve.getPointAt(1);
    pads.push({ c: tip.clone().add(V(0, 0.07, 0)), rx: padR, ry: padR * 0.4, rz: padR * 0.82, path: pb.path0 + pb.len });
    // secondary boughs rise off the upper side of each primary toward their own pads
    const nSec = L > 1.2 ? 2 : 1;
    for (let j = 0; j < nSec; j++) {
      const s = nSec === 2 ? [0.42, 0.7][j] : 0.55;
      const side = (j % 2 ? 1 : -1) * (0.75 + R() * 0.35);
      const az2 = az + side;
      const p0 = pb.curve.getPointAt(s);
      const L2 = L * (0.36 + R() * 0.1);
      const d2 = dirAz(az2, 0.75);
      const sb = add(grow(R, p0.clone(), d2, L2, 6, V(Math.cos(az2), 0.55, Math.sin(az2)).normalize(), 0.25, 0.1), radiusAt(pb, s) * 0.62, 0.011, 2, pb.path0 + s * pb.len, 0.2);
      const tip2 = sb.curve.getPointAt(1);
      const pr = padR * (0.55 + R() * 0.15);
      pads.push({ c: tip2.clone().add(V(0, 0.05, 0)), rx: pr, ry: pr * 0.42, rz: pr * 0.85, path: sb.path0 + sb.len });
    }
  }
  // roots: spread over the ground from the flare, sinking softly
  const nRoots = 7;
  for (let i = 0; i < nRoots; i++) {
    const a = (i / nRoots) * Math.PI * 2 + 0.3 + (R() - 0.5) * 0.4;
    const L = 0.55 + R() * 0.45, a2 = a + (R() - 0.5) * 0.5;
    const c = Math.cos(a), s = Math.sin(a);
    // buttress roots: emerge from the trunk surface, run down its flare and out across the ground
    const h0 = 0.4 + R() * 0.2, tr = 0.115;
    const pts = [V(tr * c, h0, tr * s), V(0.2 * c, 0.14, 0.2 * s), V(0.36 * c, 0.03, 0.36 * s), V(0.62 * L * Math.cos(a2), -0.005, 0.62 * L * Math.sin(a2)), V(L * Math.cos(a2), -0.04, L * Math.sin(a2))];
    add(new CatmullRomCurve3(pts, false, 'centripetal'), 0.075 + R() * 0.02, 0.004, 1, 0.0).root = true;
  }

  // ---- bark geometry (tapered tubes, merged) ----
  const pos = [], nor = [], bark = [], idx = [];
  let maxPath = 0;
  for (const b of branches) {
    const segs = b.depth === 0 ? 40 : b.depth === 1 ? 22 : 12, radial = b.depth === 0 ? 16 : b.depth === 1 ? 10 : 7;
    const fr = b.curve.computeFrenetFrames(segs, false);
    const base = pos.length / 3;
    for (let i = 0; i <= segs; i++) {
      const s = i / segs, P = b.curve.getPointAt(s), N = fr.normals[i], B = fr.binormals[i];
      const r = radiusAt(b, s);
      maxPath = Math.max(maxPath, b.path0 + s * b.len);
      for (let j = 0; j <= radial; j++) {
        const v = (j / radial) * Math.PI * 2, cv = Math.cos(v), sv = Math.sin(v);
        // gentle lobes on the trunk base (buttress flare)
        const lobe = 1;
        const nx = cv * N.x + sv * B.x, ny = cv * N.y + sv * B.y, nz = cv * N.z + sv * B.z;
        pos.push(P.x + nx * r * lobe, P.y + ny * r * lobe, P.z + nz * r * lobe);
        nor.push(nx, ny, nz);
        bark.push(s * b.len, j / radial, b.path0 + s * b.len);
      }
    }
    for (let i = 0; i < segs; i++) for (let j = 0; j < radial; j++) {
      const a = base + i * (radial + 1) + j, c = a + radial + 1;
      idx.push(a, c, a + 1, a + 1, c, c + 1);
    }
  }
  for (const p of pads) maxPath = Math.max(maxPath, p.path);

  // ---- canopy leaves (CAPS: generated at the max cap, shuffled so any prefix is an even subset) ----
  const leaves: TreeLeaf[] = [];
  const areaSum = pads.reduce((a, p) => a + p.rx * p.rz, 0);
  const NLEAF = 4200;
  const q = new Quaternion(), q2 = new Quaternion(), m = new Matrix4(), Z = V(0, 0, 1), up = V(0, 1, 0);
  for (const p0 of pads) {
    // each pad is a soft cloud of 3-5 overlapping lumps (organic, not a single ellipsoid)
    const nl = 3 + Math.floor(R() * 3), lumps = [];
    for (let k = 0; k < nl; k++) {
      const a = (k / nl) * Math.PI * 2 + R(), d = k === 0 ? 0 : 0.42 + R() * 0.2, f = k === 0 ? 0.72 : 0.5 + R() * 0.15;
      lumps.push({ c: V(p0.c.x + Math.cos(a) * d * p0.rx, p0.c.y + (k === 0 ? 0.25 : -0.1 + R() * 0.25) * p0.ry, p0.c.z + Math.sin(a) * d * p0.rz), rx: p0.rx * f, ry: p0.ry * (f + 0.2), rz: p0.rz * f });
    }
    const la = lumps.reduce((s, l) => s + l.rx * l.rz, 0);
    const nPad = Math.ceil((NLEAF * p0.rx * p0.rz) / areaSum);
    for (const p of lumps) {
    const n = Math.ceil((nPad * p.rx * p.rz) / la);
    for (let i = 0; i < n; i++) {
      // sample a flattened dome: upper surface dense, underside sparse
      let x: number, y: number, z: number;
      do { x = R() * 2 - 1; y = R() * 1.45 - 0.45; z = R() * 2 - 1; } while (x * x + y * y + z * z > 1);
      const rr = Math.sqrt(x * x + y * y + z * z) || 1, push = 0.8 + 0.2 * R();
      x = (x / rr) * Math.pow(rr, 0.35) * push; y = (y / rr) * Math.pow(rr, 0.35) * push; z = (z / rr) * Math.pow(rr, 0.35) * push;
      const local = V(x, y, z);
      const c = V(p.c.x + x * p.rx, p.c.y + y * p.ry, p.c.z + z * p.rz);
      const padN = V(c.x - p0.c.x, (c.y - p0.c.y) * 1.6, c.z - p0.c.z).normalize();
      const nrm = padN.clone().multiplyScalar(0.55).add(up.clone().multiplyScalar(0.6)).add(V(R() - 0.5, R() - 0.5, R() - 0.5).multiplyScalar(0.7)).normalize();
      q.setFromUnitVectors(Z, nrm);
      q2.setFromAxisAngle(Z, R() * Math.PI * 2);
      q.multiply(q2);
      const sc = 0.062 * (0.75 + R() * 0.5);
      m.compose(c, q, V(sc * 0.62, sc, sc));
      const ao = Math.min(1, Math.max(0, (y + 0.45) / 1.45));
      // layered palette: deep moss underside -> moss -> celadon sage on the crown (no gold, no red, no violet)
      const t = Math.min(1, Math.max(0, ao * 0.85 + (R() - 0.5) * 0.45));
      const col = t < 0.5 ? lerp3([0.13, 0.19, 0.13], [0.27, 0.37, 0.25], t * 2) : lerp3([0.27, 0.37, 0.25], [0.47, 0.6, 0.48], (t - 0.5) * 2);
      leaves.push({ m: m.toArray(), col, padN: [padN.x, padN.y, padN.z], seed: [R(), ao, R(), local.length()] });
    }
    }
  }
  shuffle(R, leaves);
  leaves.length = Math.min(leaves.length, NLEAF);   // ceil-rounded per lump, trimmed after the shuffle: exactly NLEAF

  // ---- falling-leaf spawn points: on pad surfaces ----
  const spawns: TreeSpawn[] = [];
  for (let i = 0; i < 140; i++) {
    const p = pads[Math.floor(R() * pads.length)];
    const a = R() * Math.PI * 2, rr = 0.5 + R() * 0.5;
    spawns.push({ s: [p.c.x + Math.cos(a) * p.rx * rr, p.c.y - p.ry * (0.1 + R() * 0.4), p.c.z + Math.sin(a) * p.rz * rr], seed: [R(), R(), R(), R()], col: lerp3([0.24, 0.34, 0.23], [0.5, 0.63, 0.5], R()) });
  }

  // ---- blossoms: on bough upper sides (secondary + outer primary) and peeking from pad crowns ----
  const blooms: Array<Omit<TreeBloom, 'kind'> & { kind?: 0 | 1 }> = [];
  const boughs = branches.filter((b) => b.depth >= 1 && b.path0 > 0);
  for (let i = 0; i < 60; i++) {
    const b = boughs[i % boughs.length];
    const s = b.depth === 1 ? 0.45 + R() * 0.45 : 0.25 + R() * 0.65;
    const P = b.curve.getPointAt(s), T = b.curve.getTangentAt(s);
    const side = V(0, 1, 0).addScaledVector(T, -T.y).normalize();
    const r = radiusAt(b, s);
    P.addScaledVector(side, r + 0.012);
    blooms.push({ p: [P.x, P.y, P.z], order: (b.path0 + s * b.len) / maxPath, size: 0.055 + R() * 0.03 });
  }
  for (let i = 0; i < 36; i++) {
    const p = pads[i % pads.length];
    const a = R() * Math.PI * 2, rr = 0.35 + R() * 0.55;
    const x = Math.cos(a) * rr, z = Math.sin(a) * rr, y = Math.sqrt(Math.max(0, 1 - rr * rr)) * 0.95;
    blooms.push({ p: [p.c.x + x * p.rx, p.c.y + y * p.ry + 0.01, p.c.z + z * p.rz], order: Math.min(1, (p.path + rr * 0.2) / maxPath), size: 0.06 + R() * 0.035 });
  }
  shuffle(R, blooms);
  // LDVE-7 (owner override, Dec 16 2026): act blossoms are ivory-white or deep blood-red.
  // Assigned on the shuffled order with a 45% Bresenham interleave, so every prefix (tier caps 24/40/64/96
  // all draw blooms[0..cap)) holds ~55% white / ~45% blood-red, scattered across the boughs. Uses no RNG,
  // so positions, sizes and cascade order are unchanged from LDVE-6.
  blooms.forEach((b, i) => { b.kind = Math.floor((i + 1) * BLOOD_FRAC) > Math.floor(i * BLOOD_FRAC) ? 1 : 0; });

  // bounds for camera framing
  let minX = 0, maxX = 0, maxY = 0, minZ = 0, maxZ = 0;
  for (const p of pads) { minX = Math.min(minX, p.c.x - p.rx); maxX = Math.max(maxX, p.c.x + p.rx); maxY = Math.max(maxY, p.c.y + p.ry); minZ = Math.min(minZ, p.c.z - p.rz); maxZ = Math.max(maxZ, p.c.z + p.rz); }
  return { bark: { pos, nor, bark, idx }, leaves, spawns, blooms: blooms as TreeBloom[], pads, maxPath, bounds: { minX, maxX, minY: -0.05, maxY, minZ, maxZ }, counts: { branches: branches.length, pads: pads.length, leaves: leaves.length, blooms: blooms.length } };
}
function lerp3(a: readonly number[], b: readonly number[], t: number): number[] { return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]; }
function shuffle<T>(R: () => number, a: T[]): void { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(R() * (i + 1)); const t = a[i]; a[i] = a[j]; a[j] = t; } }
