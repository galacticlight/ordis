/**
 * Ordis neural context scene (XDE-17, brief 05 §4). Japanese minimalism: ink-black field (>= 60% empty), one
 * restrained persona accent, organic motion. No labels, axes, counters or grids. No red (reserved for hibernation).
 *
 * - Neural highway: mycelial strands along a meandering spine; token / tool bursts send slow light pulses along them
 *   and brighten the nodes they reach (onset ~200 ms ease-out, decay tau ~1.5 s; brief 05 §4, A9).
 * - Memory constellation: a quiet field of seeds; a retrieval grows a root thread from a seed toward the active
 *   pathway, brightness by rank score.
 * - Citation rail: one fine brushstroke filament; each hashed file reference sends a bead of light to a knot on it.
 */
import {
  AdditiveBlending,
  BufferAttribute,
  BufferGeometry,
  ColorManagement,
  DynamicDrawUsage,
  Line,
  LineSegments,
  OrthographicCamera,
  Points,
  Scene,
  ShaderMaterial,
  Vector3,
  Vector4,
  WebGLRenderer
} from 'three'
import { mulberry32 } from './demo'
import { INK, PAGE_ACCENTS, rgb, type PagePersona } from './palette'
import { hash32, type PageEvent } from './protocol'

const MAX_PULSES = 24
const TAU_S = 1.5
const STRANDS = 3
const SEGMENTS = 20
const NODE_COUNT = 40
const SEED_COUNT = 34
const THREAD_POOL = 10
const THREAD_VERTS = 40
const RAIL_VERTS = 120
const KNOT_POOL = 12

const DRIFT_GLSL = `
uniform float uTime;
uniform float uDrift;
vec2 drift(vec2 p) {
  return uDrift * vec2(sin(uTime * 0.23 + p.y * 2.3 + p.x * 0.7), cos(uTime * 0.19 + p.x * 1.9 - p.y * 0.5));
}
`

const ADDITIVE = { transparent: true, depthWrite: false, depthTest: false, blending: AdditiveBlending } as const

type Uniforms = Record<string, { value: unknown }>
type V2 = [number, number]

interface Edge {
  a: number
  b: number
  ctrl: V2
}

interface Pulse {
  edge: number
  start: number
  dur: number
  amp: number
}

interface Thread {
  start: number
  strength: number
  line: Line
  mat: ShaderMaterial
  seed: number
}

interface Knot {
  t: number
  born: number
  /** Citation rail mark (OATE-11): grounded marks pulse in the accent; unverified ones stay dim. Absent = file ref. */
  dim?: boolean
}

function quad(p0: V2, c: V2, p1: V2, t: number): V2 {
  const u = 1 - t
  return [u * u * p0[0] + 2 * u * t * c[0] + t * t * p1[0], u * u * p0[1] + 2 * u * t * c[1] + t * t * p1[1]]
}

function catmull(points: V2[], t: number): V2 {
  const n = points.length - 1
  const f = Math.min(Math.max(t, 0), 1) * n
  const i = Math.min(Math.floor(f), n - 1)
  const u = f - i
  const p0 = points[Math.max(i - 1, 0)]!
  const p1 = points[i]!
  const p2 = points[i + 1]!
  const p3 = points[Math.min(i + 2, n)]!
  const c = (a: number, b: number, cc: number, d: number): number =>
    0.5 * (2 * b + (-a + cc) * u + (2 * a - 5 * b + 4 * cc - d) * u * u + (-a + 3 * b - 3 * cc + d) * u * u * u)
  return [c(p0[0], p1[0], p2[0], p3[0]), c(p0[1], p1[1], p2[1], p3[1])]
}

export const easeOut = (x: number): number => 1 - Math.pow(1 - Math.min(Math.max(x, 0), 1), 3)

export interface SceneOptions {
  canvas: HTMLCanvasElement
  persona: PagePersona
  reducedMotion: boolean
}

export class ContextScene {
  readonly renderer: WebGLRenderer
  private readonly scene = new Scene()
  private readonly camera = new OrthographicCamera(-1, 1, 1, -1, -10, 10)
  private readonly uniforms: Uniforms
  private aspect = 0
  private nodes: V2[] = []
  private readonly nodeAct = new Float32Array(NODE_COUNT)
  private edges: Edge[] = []
  private adjacency: number[][] = []
  private seeds: V2[] = []
  private readonly seedAct = new Float32Array(SEED_COUNT)
  private pulses: Pulse[] = []
  private threads: Thread[] = []
  private knots: Knot[] = []
  private rail: V2[] = []
  private bead: { start: number; to: number } | null = null
  private cursor = 0
  private lastEventAt = -1e9
  private awakeTarget = 0
  private readonly accentFrom = new Vector3()
  private readonly accentTo = new Vector3()
  private readonly secondaryFrom = new Vector3()
  private readonly secondaryTo = new Vector3()
  private accentT = 1
  private density = 1
  private time = 0
  private readonly rand = mulberry32(4242)
  private edgeMesh: LineSegments | null = null
  private nodePoints: Points | null = null
  private seedPoints: Points | null = null
  private railMat: ShaderMaterial | null = null
  private knotPoints: Points | null = null
  private headPoints: Points | null = null
  private readonly headAct = new Float32Array(MAX_PULSES)
  private readonly pulseUniform: Vector4[] = Array.from({ length: MAX_PULSES }, () => new Vector4(0, 0, 0, 0))
  persona: PagePersona

  constructor(opts: SceneOptions) {
    ColorManagement.enabled = false
    this.persona = opts.persona
    this.uniforms = {
      uTime: { value: 0 },
      uDrift: { value: opts.reducedMotion ? 0 : 0.014 },
      uBreath: { value: 0.5 },
      uAwake: { value: 0 },
      uAccent: { value: new Vector3() },
      uSecondary: { value: new Vector3() },
      uPixelRatio: { value: 1 }
    }
    this.renderer = new WebGLRenderer({ canvas: opts.canvas, antialias: true, alpha: false, powerPreference: 'low-power' })
    this.renderer.setClearColor(INK, 1)
    this.setPersona(opts.persona, true)
  }

  /** Shared uniform objects (same references, so one update reaches every material). */
  private shared(extra: Uniforms = {}): Uniforms {
    return { ...this.uniforms, ...extra }
  }

  // ---------- build ----------

  private build(): void {
    for (const child of [...this.scene.children]) {
      this.scene.remove(child)
      const obj = child as unknown as { geometry?: BufferGeometry; material?: ShaderMaterial }
      obj.geometry?.dispose()
      obj.material?.dispose()
    }
    const r = mulberry32(9173)
    const A = this.aspect
    const gauss = (): number => (r() + r() + r() - 1.5) / 1.5
    // Spine of the neural highway: a slow S from lower left to upper right, leaving wide margins of ink.
    const spine: V2[] = (
      [
        [-0.62, -0.86],
        [-0.2, -0.5],
        [0.22, -0.2],
        [-0.02, 0.18],
        [0.34, 0.48],
        [0.58, 0.82]
      ] as V2[]
    ).map(([x, y]) => [x * A, y])
    this.nodes = []
    for (let i = 0; i < NODE_COUNT; i++) {
      const t = i / (NODE_COUNT - 1)
      const p = catmull(spine, t)
      const q = catmull(spine, Math.min(t + 0.01, 1))
      const len = Math.hypot(q[0] - p[0], q[1] - p[1]) || 1
      const nx = -(q[1] - p[1]) / len
      const ny = (q[0] - p[0]) / len
      const off = gauss() * 0.13
      this.nodes.push([p[0] + nx * off, p[1] + ny * off])
    }
    const edges: Edge[] = []
    const seen = new Set<string>()
    const add = (a: number, b: number): void => {
      const k = a + ':' + b
      if (a === b || seen.has(k)) return
      seen.add(k)
      const pa = this.nodes[a]!
      const pb = this.nodes[b]!
      const bend = (r() < 0.5 ? -1 : 1) * (0.18 + r() * 0.32)
      edges.push({ a, b, ctrl: [(pa[0] + pb[0]) / 2 - (pb[1] - pa[1]) * bend, (pa[1] + pb[1]) / 2 + (pb[0] - pa[0]) * bend] })
    }
    for (let i = 0; i < NODE_COUNT - 1; i++) add(i, i + 1)
    for (let i = 0; i < NODE_COUNT; i++) {
      const here = this.nodes[i]!
      const near = this.nodes
        .map((p, j) => ({ j, d: Math.hypot(p[0] - here[0], p[1] - here[1]) }))
        .filter((x) => x.j > i + 1 && x.d < 0.26)
        .sort((x, y) => x.d - y.d)
        .slice(0, r() < 0.6 ? 1 : 0)
      for (const n of near) add(i, n.j)
    }
    this.edges = edges
    this.adjacency = Array.from({ length: NODE_COUNT }, () => [] as number[])
    edges.forEach((e, idx) => this.adjacency[e.a]!.push(idx))

    // Edge strands, strand-major so lower density draws fewer strands.
    const verts: number[] = []
    const ts: number[] = []
    const ids: number[] = []
    const shade: number[] = []
    for (let s = 0; s < STRANDS; s++) {
      edges.forEach((e, idx) => {
        const pa = this.nodes[e.a]!
        const pb = this.nodes[e.b]!
        const lateral = s === 0 ? 0 : (s === 1 ? 1 : -1) * (0.008 + r() * 0.01)
        const c: V2 = [e.ctrl[0] + lateral * 2.2, e.ctrl[1] - lateral * 1.6]
        for (let k = 0; k < SEGMENTS; k++) {
          for (const tt of [k / SEGMENTS, (k + 1) / SEGMENTS]) {
            const p = quad(pa, c, pb, tt)
            verts.push(p[0], p[1], 0)
            ts.push(tt)
            ids.push(idx)
            shade.push(s === 0 ? 1 : 0.45)
          }
        }
      })
    }
    const eg = new BufferGeometry()
    eg.setAttribute('position', new BufferAttribute(new Float32Array(verts), 3))
    eg.setAttribute('aT', new BufferAttribute(new Float32Array(ts), 1))
    eg.setAttribute('aEdge', new BufferAttribute(new Float32Array(ids), 1))
    eg.setAttribute('aShade', new BufferAttribute(new Float32Array(shade), 1))
    const edgeMat = new ShaderMaterial({
      uniforms: this.shared({ uPulses: { value: this.pulseUniform }, uBaseAlpha: { value: 0.085 } }),
      vertexShader:
        DRIFT_GLSL +
        `
        attribute float aT;
        attribute float aEdge;
        attribute float aShade;
        uniform vec4 uPulses[${MAX_PULSES}];
        varying float vI;
        varying float vShade;
        void main() {
          vec3 p = position;
          p.xy += drift(p.xy);
          float I = 0.0;
          for (int i = 0; i < ${MAX_PULSES}; i++) {
            vec4 q = uPulses[i];
            if (q.z > 0.0 && abs(q.x - aEdge) < 0.5) {
              float d = aT - q.y;
              I += q.z * exp(-d * d / 0.010) * step(d, 0.02) + q.z * 0.18 * step(d, 0.0) * exp(d * 3.0);
            }
          }
          vI = I;
          vShade = aShade;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
        }`,
      fragmentShader: `
        uniform vec3 uAccent;
        uniform vec3 uSecondary;
        uniform float uBaseAlpha;
        uniform float uBreath;
        uniform float uAwake;
        varying float vI;
        varying float vShade;
        void main() {
          float base = uBaseAlpha * vShade * (0.72 + 0.28 * uBreath) * (0.55 + 0.45 * uAwake);
          vec3 c = uSecondary * base + uAccent * min(vI, 1.4) * 0.85 * (0.5 + 0.5 * vShade);
          gl_FragColor = vec4(c, 1.0);
        }`,
      ...ADDITIVE
    })
    this.edgeMesh = new LineSegments(eg, edgeMat)
    this.edgeMesh.frustumCulled = false
    this.scene.add(this.edgeMesh)

    this.nodePoints = this.pointCloud(this.nodes, this.nodeAct, (i) => (i % 7 === 0 ? 9 : 6), 0.2)
    this.scene.add(this.nodePoints)

    // Memory constellation: a quiet field in the lower right.
    this.seeds = []
    for (let i = 0; i < SEED_COUNT; i++) {
      const x = 0.5 * A + gauss() * 0.32 * A
      const y = -0.58 + gauss() * 0.28
      this.seeds.push([Math.min(Math.max(x, -0.92 * A), 0.92 * A), Math.min(Math.max(y, -0.95), 0.1)])
    }
    this.seedPoints = this.pointCloud(this.seeds, this.seedAct, (i) => 4 + (i % 3), 0.15)
    this.scene.add(this.seedPoints)

    this.threads = []
    for (let i = 0; i < THREAD_POOL; i++) this.threads.push(this.makeThread())

    // Citation rail: a single brushstroke down the left margin.
    this.rail = []
    for (let i = 0; i < RAIL_VERTS; i++) {
      const t = i / (RAIL_VERTS - 1)
      this.rail.push([(-0.82 + 0.07 * Math.sin(t * Math.PI * 1.3) + 0.03 * Math.sin(t * 9.0)) * A, 0.88 - t * 1.25])
    }
    const rg = new BufferGeometry()
    rg.setAttribute('position', new BufferAttribute(new Float32Array(this.rail.flatMap((p) => [p[0], p[1], 0])), 3))
    rg.setAttribute('aT', new BufferAttribute(new Float32Array(this.rail.map((_, i) => i / (RAIL_VERTS - 1))), 1))
    this.railMat = new ShaderMaterial({
      uniforms: this.shared({ uBeadT: { value: -1 }, uBeadAmp: { value: 0 }, uGlow: { value: 0 } }),
      vertexShader:
        DRIFT_GLSL +
        `
        attribute float aT;
        varying float vT;
        void main() {
          vec3 p = position;
          p.xy += drift(p.xy) * 0.5;
          vT = aT;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
        }`,
      fragmentShader: `
        uniform vec3 uAccent;
        uniform vec3 uSecondary;
        uniform float uBeadT;
        uniform float uBeadAmp;
        uniform float uGlow;
        uniform float uBreath;
        varying float vT;
        void main() {
          float stroke = smoothstep(0.0, 0.12, vT) * smoothstep(1.0, 0.7, vT);
          float d = vT - uBeadT;
          float bead = uBeadAmp * exp(-d * d / 0.0006);
          vec3 c = uSecondary * stroke * (0.035 + 0.02 * uBreath + 0.08 * uGlow) + uAccent * bead;
          gl_FragColor = vec4(c, 1.0);
        }`,
      ...ADDITIVE
    })
    const railLine = new Line(rg, this.railMat)
    railLine.frustumCulled = false
    this.scene.add(railLine)
    this.knotPoints = this.pointCloud(
      Array.from({ length: KNOT_POOL }, () => [10, 10] as V2),
      new Float32Array(KNOT_POOL),
      () => 7,
      0
    )
    this.scene.add(this.knotPoints)
    // Pulse heads: a soft bead of light riding each pulse.
    this.headPoints = this.pointCloud(
      Array.from({ length: MAX_PULSES }, () => [10, 10] as V2),
      this.headAct,
      () => 8,
      0
    )
    this.scene.add(this.headPoints)
    this.applyDensity()
  }

  private pointCloud(points: V2[], act: Float32Array, size: (i: number) => number, base: number): Points {
    const g = new BufferGeometry()
    g.setAttribute('position', new BufferAttribute(new Float32Array(points.flatMap((p) => [p[0], p[1], 0])), 3))
    const a = new BufferAttribute(act, 1)
    a.setUsage(DynamicDrawUsage)
    g.setAttribute('aAct', a)
    g.setAttribute('aSize', new BufferAttribute(new Float32Array(points.map((_, i) => size(i))), 1))
    const m = new ShaderMaterial({
      uniforms: this.shared({ uBase: { value: base } }),
      vertexShader:
        DRIFT_GLSL +
        `
        attribute float aAct;
        attribute float aSize;
        uniform float uPixelRatio;
        varying float vA;
        void main() {
          vec3 p = position;
          p.xy += drift(p.xy);
          vA = aAct;
          gl_PointSize = aSize * (1.0 + min(aAct, 1.5) * 1.4) * uPixelRatio;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
        }`,
      fragmentShader: `
        uniform vec3 uAccent;
        uniform vec3 uSecondary;
        uniform float uBase;
        uniform float uBreath;
        varying float vA;
        void main() {
          float r = length(gl_PointCoord - 0.5) * 2.0;
          float g = pow(max(1.0 - r, 0.0), 2.2);
          vec3 c = uSecondary * uBase * g * (0.7 + 0.3 * uBreath) + uAccent * min(vA, 1.5) * g * 0.95;
          gl_FragColor = vec4(c, 1.0);
        }`,
      ...ADDITIVE
    })
    const pts = new Points(g, m)
    pts.frustumCulled = false
    return pts
  }

  private makeThread(): Thread {
    const g = new BufferGeometry()
    g.setAttribute('position', new BufferAttribute(new Float32Array(THREAD_VERTS * 3), 3))
    g.setAttribute('aT', new BufferAttribute(new Float32Array(Array.from({ length: THREAD_VERTS }, (_, i) => i / (THREAD_VERTS - 1))), 1))
    const mat = new ShaderMaterial({
      uniforms: this.shared({ uGrow: { value: 0 }, uFade: { value: 0 }, uStrength: { value: 0 } }),
      vertexShader:
        DRIFT_GLSL +
        `
        attribute float aT;
        varying float vT;
        void main() {
          vec3 p = position;
          p.xy += drift(p.xy);
          vT = aT;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
        }`,
      fragmentShader: `
        uniform vec3 uAccent;
        uniform vec3 uSecondary;
        uniform float uGrow;
        uniform float uFade;
        uniform float uStrength;
        varying float vT;
        void main() {
          if (vT > uGrow) discard;
          float tip = smoothstep(uGrow - 0.18, uGrow, vT);
          float k = uStrength * uFade;
          vec3 c = uSecondary * k * 0.12 + uAccent * k * (0.22 + 0.7 * tip);
          gl_FragColor = vec4(c, 1.0);
        }`,
      ...ADDITIVE
    })
    const line = new Line(g, mat)
    line.frustumCulled = false
    line.visible = false
    this.scene.add(line)
    return { start: -1e9, strength: 0, line, mat, seed: 0 }
  }

  // ---------- sizing / quality ----------

  resize(width: number, height: number, dprCap: number): void {
    const dpr = Math.min(window.devicePixelRatio || 1, dprCap)
    this.renderer.setPixelRatio(dpr)
    this.renderer.setSize(width, height, false)
    this.uniforms.uPixelRatio!.value = dpr
    const aspect = Math.max(width, 1) / Math.max(height, 1)
    this.camera.left = -aspect
    this.camera.right = aspect
    this.camera.updateProjectionMatrix()
    if (Math.abs(aspect - this.aspect) > 0.01) {
      this.aspect = aspect
      this.build()
    }
  }

  setDensity(density: number): void {
    this.density = density
    this.applyDensity()
  }

  private applyDensity(): void {
    if (this.edgeMesh) {
      const perStrand = this.edges.length * SEGMENTS * 2
      const strands = this.density >= 0.95 ? STRANDS : this.density >= 0.6 ? 2 : 1
      this.edgeMesh.geometry.setDrawRange(0, perStrand * strands)
    }
    if (this.seedPoints) this.seedPoints.geometry.setDrawRange(0, this.visibleSeeds())
  }

  private visibleSeeds(): number {
    return Math.max(8, Math.round(SEED_COUNT * this.density))
  }

  // ---------- persona ----------

  setPersona(p: PagePersona, immediate = false): void {
    this.persona = p
    const acc = PAGE_ACCENTS[p]
    const accent = this.uniforms.uAccent!.value as Vector3
    const secondary = this.uniforms.uSecondary!.value as Vector3
    this.accentFrom.copy(accent)
    this.secondaryFrom.copy(secondary)
    this.accentTo.set(...rgb(acc.accent))
    this.secondaryTo.set(...rgb(acc.secondary))
    this.accentT = immediate ? 1 : 0
    if (immediate) {
      accent.copy(this.accentTo)
      secondary.copy(this.secondaryTo)
    }
  }

  // ---------- events ----------

  /** True while something is animating (drives the active vs idle frame rate). */
  isActive(): boolean {
    return this.time - this.lastEventAt < 3.5 || this.pulses.length > 0 || this.accentT < 1
  }

  apply(ev: PageEvent): void {
    this.lastEventAt = this.time
    switch (ev.k) {
      case 'persona':
        if (ev.p !== this.persona) this.setPersona(ev.p)
        break
      case 'tier':
        this.awakeTarget = ev.tier === 'offline' ? 0.35 : 1
        this.cursor = 0
        this.nodeAct[0] = Math.max(this.nodeAct[0]!, 0.6)
        break
      case 'ft':
        this.walk(3, 1.0, 0.7)
        break
      case 'tok':
        this.walk(Math.min(3, Math.max(1, Math.round(Math.log2(ev.n + 1)))), 0.75, 0.85)
        break
      case 'tool': {
        const denied = ev.d.startsWith('denied')
        // Denials still show, dimmer and slower (never red).
        this.walk(denied ? 1 : 2, denied ? 0.35 : 1.1, denied ? 1.6 : 0.9)
        break
      }
      case 'mem':
        ev.items.forEach((it, rank) => this.growThread(it.id, Math.max(0.25, it.s) * (rank === 0 ? 1 : 0.8), rank * 0.12))
        break
      case 'ref':
        this.addKnot(ev.id)
        break
      case 'cite':
        // Citation rails hook (OATE-11): grounded (verified) marks send the bead and a bright knot; unverified
        // marks (explicit source markers, ungrounded claims) leave a softly dim knot and no bead.
        this.addKnot(ev.id, !ev.ok)
        break
    }
  }

  private walk(steps: number, amp: number, dur: number): void {
    for (let s = 0; s < steps; s++) {
      const outs = this.adjacency[this.cursor] ?? []
      if (outs.length === 0) {
        this.cursor = Math.floor(this.rand() * 4)
        continue
      }
      const edgeIdx = outs[Math.floor(this.rand() * outs.length)]!
      this.pulses.push({ edge: edgeIdx, start: this.time + s * dur * 0.55, dur: dur * (0.85 + this.rand() * 0.3), amp })
      this.cursor = this.edges[edgeIdx]!.b
      if (this.cursor >= NODE_COUNT - 2) this.cursor = Math.floor(this.rand() * 3)
    }
    while (this.pulses.length > MAX_PULSES) this.pulses.shift()
  }

  private growThread(id: string, strength: number, delay: number): void {
    if (this.seeds.length === 0 || this.threads.length === 0) return
    const si = hash32(id) % this.visibleSeeds()
    const pool = this.threads.slice(0, Math.max(3, Math.round(THREAD_POOL * this.density)))
    const th = pool.reduce((old, t) => (t.start < old.start ? t : old), pool[0]!)
    const from = this.seeds[si]!
    const to = this.nodes[Math.min(this.cursor + 1, NODE_COUNT - 1)]!
    const r = mulberry32(hash32(id) ^ 0x5bd1e995)
    const c1: V2 = [from[0] + (to[0] - from[0]) * 0.3 + (r() - 0.5) * 0.25, from[1] + (to[1] - from[1]) * 0.15 + 0.12]
    const c2: V2 = [from[0] + (to[0] - from[0]) * 0.75 + (r() - 0.5) * 0.2, from[1] + (to[1] - from[1]) * 0.8 - 0.05]
    const pos = th.line.geometry.getAttribute('position') as BufferAttribute
    const phase = r() * 6.28
    for (let i = 0; i < THREAD_VERTS; i++) {
      const t = i / (THREAD_VERTS - 1)
      const u = 1 - t
      const x = u * u * u * from[0] + 3 * u * u * t * c1[0] + 3 * u * t * t * c2[0] + t * t * t * to[0]
      const y = u * u * u * from[1] + 3 * u * u * t * c1[1] + 3 * u * t * t * c2[1] + t * t * t * to[1]
      const wv = Math.sin(t * 14 + phase) * 0.008 * Math.sin(t * Math.PI)
      pos.setXYZ(i, x + wv, y - wv * 0.6, 0)
    }
    pos.needsUpdate = true
    th.start = this.time + delay
    th.strength = Math.min(1, strength)
    th.seed = si
    th.line.visible = true
  }

  private addKnot(id: string, dim = false): void {
    const t = 0.15 + ((hash32(id) % 1000) / 1000) * 0.55
    this.knots.push({ t, born: this.time + (dim ? 0.2 : 1.1), dim })
    while (this.knots.length > KNOT_POOL) this.knots.shift()
    if (!dim) this.bead = { start: this.time, to: t }
  }

  // ---------- frame ----------

  update(dt: number, reducedMotion: boolean): void {
    this.time += dt
    const t = this.time
    const u = this.uniforms
    u.uTime!.value = reducedMotion ? 0 : t
    u.uBreath!.value = reducedMotion ? 0.5 : 0.5 + 0.5 * Math.sin((t * 2 * Math.PI) / 8)
    if (t - this.lastEventAt > 6) this.awakeTarget = 0
    const aw = u.uAwake!.value as number
    u.uAwake!.value = aw + (this.awakeTarget - aw) * Math.min(1, dt / 1.2)
    if (this.accentT < 1) {
      this.accentT = Math.min(1, this.accentT + dt / 1.2)
      const k = easeOut(this.accentT)
      ;(u.uAccent!.value as Vector3).lerpVectors(this.accentFrom, this.accentTo, k)
      ;(u.uSecondary!.value as Vector3).lerpVectors(this.secondaryFrom, this.secondaryTo, k)
    }
    const decay = Math.exp(-dt / TAU_S)
    const live: Pulse[] = []
    for (const p of this.pulses) {
      const x = (t - p.start) / p.dur
      if (x > 1.6) continue
      live.push(p)
      if (x >= 1 && x - dt / p.dur < 1) {
        const e = this.edges[p.edge]
        if (e) this.nodeAct[e.b] = Math.min(1.5, this.nodeAct[e.b]! + 0.55 * p.amp)
      }
    }
    this.pulses = live
    for (let i = 0; i < MAX_PULSES; i++) {
      const p = this.pulses[i]
      const v = this.pulseUniform[i]!
      if (!p || t < p.start) {
        v.set(0, 0, 0, 0)
        continue
      }
      const x = (t - p.start) / p.dur
      const onset = easeOut((t - p.start) / 0.2)
      const tail = x > 1 ? Math.exp(-((x - 1) * p.dur) / 0.35) : 1
      v.set(p.edge, Math.min(easeOut(x), 1.02), p.amp * onset * tail, 0)
    }
    if (this.headPoints) {
      const hp = this.headPoints.geometry.getAttribute('position') as BufferAttribute
      for (let i = 0; i < MAX_PULSES; i++) {
        const v = this.pulseUniform[i]!
        const e = v.z > 0 ? this.edges[v.x] : undefined
        if (!e) {
          hp.setXYZ(i, 10, 10, 0)
          this.headAct[i] = 0
          continue
        }
        const p = quad(this.nodes[e.a]!, e.ctrl, this.nodes[e.b]!, Math.min(v.y, 1))
        hp.setXYZ(i, p[0], p[1], 0)
        this.headAct[i] = v.z * 0.75
      }
      hp.needsUpdate = true
      this.headPoints.geometry.getAttribute('aAct').needsUpdate = true
    }
    for (let i = 0; i < NODE_COUNT; i++) this.nodeAct[i] = this.nodeAct[i]! * decay
    for (let i = 0; i < SEED_COUNT; i++) this.seedAct[i] = this.seedAct[i]! * decay
    for (const th of this.threads) {
      if (!th.line.visible) continue
      const age = t - th.start
      if (age < 0) {
        th.mat.uniforms.uGrow!.value = 0
        continue
      }
      const fade = age < 1.4 ? 1 : Math.exp(-(age - 1.4) / (TAU_S * 1.6))
      th.mat.uniforms.uGrow!.value = easeOut(age / 0.8)
      th.mat.uniforms.uFade!.value = fade
      th.mat.uniforms.uStrength!.value = th.strength
      if (age < 0.25) this.seedAct[th.seed] = Math.max(this.seedAct[th.seed]!, th.strength * 0.9)
      if (fade < 0.01) th.line.visible = false
    }
    if (this.railMat) {
      const ru = this.railMat.uniforms
      if (this.bead) {
        const x = (t - this.bead.start) / 1.1
        ru.uBeadT!.value = easeOut(x) * this.bead.to
        ru.uBeadAmp!.value = x < 1 ? 0.9 : Math.exp(-(x - 1) * 3) * 0.9
        if (x > 3) this.bead = null
      } else {
        ru.uBeadAmp!.value = 0
      }
      const glow = ru.uGlow!.value as number
      ru.uGlow!.value = this.bead ? Math.min(1, glow + dt * 2) : glow * decay
    }
    if (this.knotPoints) {
      const pos = this.knotPoints.geometry.getAttribute('position') as BufferAttribute
      const act = this.knotPoints.geometry.getAttribute('aAct') as BufferAttribute
      for (let i = 0; i < KNOT_POOL; i++) {
        const k = this.knots[i]
        if (!k) {
          pos.setXYZ(i, 10, 10, 0)
          act.setX(i, 0)
          continue
        }
        const p = this.rail[Math.min(RAIL_VERTS - 1, Math.round(k.t * (RAIL_VERTS - 1)))]!
        pos.setXYZ(i, p[0], p[1], 0)
        const age = t - k.born
        const peak = k.dim ? 0.22 : 0.8
        act.setX(i, age < 0 ? 0 : easeOut(age / (k.dim ? 0.6 : 0.25)) * Math.exp(-age / (TAU_S * 3)) * peak)
      }
      pos.needsUpdate = true
      act.needsUpdate = true
    }
    if (this.nodePoints) this.nodePoints.geometry.getAttribute('aAct').needsUpdate = true
    if (this.seedPoints) this.seedPoints.geometry.getAttribute('aAct').needsUpdate = true
  }

  render(): void {
    this.renderer.render(this.scene, this.camera)
  }
}
