/**
 * Moss Verdin persona replacement form (XDE-18): the procedural mother tree from the standalone prototype
 * Moss Verdin persona prototype (src/scene.mjs, current LDVE-7 source, not in this repo), ported to a class the overlay
 * can drive on a sibling transparent canvas. Act blossoms are ivory-white (#e8e6e0) and deep blood-red
 * (#a81523), drawn with premultiplied normal alpha blending and depthTest false (LDVE-7).
 *
 * Surface: setStatus / setState / getState / setVoiceAmp / pushVoice / resize / pause / resume / dispose.
 * No URL parsing, no HUD, no window hooks (the standalone preview adds those itself).
 */
import {
  WebGLRenderer,
  Scene,
  PerspectiveCamera,
  Mesh,
  BufferGeometry,
  Float32BufferAttribute,
  PlaneGeometry,
  InstancedMesh,
  InstancedBufferAttribute,
  ShaderMaterial,
  Vector3,
  Matrix4,
  NoToneMapping,
  DoubleSide,
  AdditiveBlending,
  NormalBlending
} from 'three'
import type { CompanionStatus } from '../../../shared/types'
import * as S from './personaForms/mossShaders'
import {
  MOSS_TIERS,
  MOSS_CAPS_MAX,
  REDUCED_MOTION,
  createGovernor,
  pixelRatioFor,
  type Governor,
  type TierName
} from './personaForms/formGovernor'
import { TAU, speechEnv, bloomProgress, completionWave, sapFront } from './personaForms/mossMotion'
import { buildTree, type MossTree } from './personaForms/mossTree'
import {
  FormVoiceDrive,
  batteryCeiling,
  formStateForStatus,
  isFormState,
  type BatteryLike,
  type BatteryNavigator,
  type FormState,
  type PersonaForm,
  type PersonaFormOptions
} from './personaForms/formCommon'

const STATES: readonly FormState[] = ['idle', 'speak', 'act']

type Uniforms = Record<string, { value: unknown }>

/**
 * Aspect-aware camera fit from the prototype's frame() (scene.mjs): width-limited with horizontal margin
 * 1.1 when aspect < 0.8 (portrait 420x640 overlay), else 1.3.
 */
export function mossCameraDistance(
  bounds: { minX: number; maxX: number; minY: number; maxY: number },
  aspect: number,
  fovDeg: number
): number {
  const halfH = ((bounds.maxY - bounds.minY) / 2) * 1.36
  const halfW = Math.max(-bounds.minX, bounds.maxX) * (aspect < 0.8 ? 1.1 : 1.3)
  const tv = Math.tan((fovDeg * Math.PI) / 360)
  return Math.max(halfH / tv, halfW / (tv * aspect)) + 0.6
}

export class MossVerdinForm implements PersonaForm {
  private readonly canvas: HTMLCanvasElement
  private readonly alpha: boolean
  private readonly freeze: number | null
  private readonly syntheticSpeech: boolean
  private readonly autoResize: boolean
  private readonly ceiling: TierName
  private readonly now = (): number => performance.now()

  private renderer: WebGLRenderer | null = null
  private scene3: Scene | null = null
  private camera: PerspectiveCamera | null = null
  private U: Uniforms | null = null
  private canopy: InstancedMesh | null = null
  private falling: InstancedMesh | null = null
  private blooms: InstancedMesh | null = null
  private motes: InstancedMesh | null = null
  private halo: Mesh | null = null
  private tree: MossTree | null = null
  private glOK = false
  private contextLost = false
  private disposed = false
  private pausedByUser = false

  private target: FormState
  private readonly W: Record<FormState, number>
  private actEnteredAt = 0
  private speakEnteredAt = 0
  private readonly voice = new FormVoiceDrive()

  private readonly gov: Governor
  private mqReduce: MediaQueryList | null = null
  private reduced = false
  private raf = 0
  private timerId = 0
  private watchdogId = 0
  private useTimer = false
  private running = false
  private nextFrameAt = 0
  private lastRender = 0
  private lastCb = 0
  private simT: number
  private fallT = 0
  private moteT = 0
  private appliedKey = ''
  private cssW: number
  private cssH: number
  private frames = 0
  private battery: BatteryLike | null = null
  private batteryHandlers: Array<[string, () => void]> = []
  private readonly cleanups: Array<() => void> = []
  private readonly camTarget = new Vector3()
  private readonly camDir = new Vector3()
  private camDist = 10
  private aspect = 1

  constructor(canvas: HTMLCanvasElement, opts: PersonaFormOptions = {}) {
    this.canvas = canvas
    this.alpha = opts.alpha ?? true
    this.freeze = opts.freeze ?? null
    this.syntheticSpeech = opts.syntheticSpeech ?? true
    this.autoResize = opts.autoResize ?? true
    this.target = isFormState(opts.state) ? opts.state : 'idle'
    this.W = { idle: this.target === 'idle' ? 1 : 0, speak: this.target === 'speak' ? 1 : 0, act: this.target === 'act' ? 1 : 0 }
    this.simT = this.freeze != null ? this.freeze : 0
    this.cssW = Math.max(1, opts.width ?? (canvas.clientWidth || 420))
    this.cssH = Math.max(1, opts.height ?? (canvas.clientHeight || 640))
    this.ceiling = opts.tier ?? 'low'
    this.gov = createGovernor({ ceiling: this.ceiling, locked: opts.locked ?? false, now: this.now() }, MOSS_TIERS)
    this.preserve = opts.preserveDrawingBuffer ?? false
    this.initGL()
    this.bindEvents()
    if (this.glOK) {
      this.applyTier(true)
      this.advance(0)
      this.render()
      if (!this.isHidden()) this.start()
    }
  }

  private readonly preserve: boolean

  // ---------- public surface ----------
  setStatus(status: CompanionStatus): void {
    this.voice.onStatus(status)
    this.setState(formStateForStatus(status))
  }

  setState(state: FormState): FormState {
    if (!isFormState(state)) return this.target
    if (state === this.target) return this.target
    this.target = state
    if (state === 'act') this.actEnteredAt = this.simT
    if (state === 'speak') this.speakEnteredAt = this.simT
    if (this.glOK && !this.running) this.drawStill()
    return this.target
  }

  getState(): FormState {
    return this.target
  }

  setVoiceAmp(rms: number): void {
    this.voice.setVoiceAmp(rms)
  }

  pushVoice(samples: Float32Array, sampleRate: number): void {
    this.voice.pushVoice(samples, sampleRate)
  }

  resize(width: number, height: number): void {
    this.cssW = Math.max(1, Math.round(width))
    this.cssH = Math.max(1, Math.round(height))
    if (!this.glOK) return
    this.applyTier(false)
    if (!this.running) this.drawStill()
  }

  /** XDE-19: false when WebGL2 was unavailable at construction or the form is disposed (persona host falls back to the cube). */
  isRendering(): boolean {
    return this.glOK && !this.disposed
  }

  pause(): void {
    this.pausedByUser = true
    this.stop()
  }

  resume(): void {
    this.pausedByUser = false
    if (!this.isHidden()) this.start()
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.stop()
    if (this.watchdogId) clearInterval(this.watchdogId)
    this.watchdogId = 0
    for (const off of this.cleanups.splice(0)) off()
    for (const [type, fn] of this.batteryHandlers) this.battery?.removeEventListener?.(type, fn)
    this.batteryHandlers = []
    if (this.scene3) {
      this.scene3.traverse((obj) => {
        const mesh = obj as Mesh
        if (!mesh.isMesh) return
        mesh.geometry.dispose()
        const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material]
        for (const m of mats) m.dispose()
        const inst = obj as InstancedMesh
        if (inst.isInstancedMesh) inst.dispose()
      })
    }
    if (this.renderer) {
      this.renderer.dispose()
      try {
        this.renderer.forceContextLoss()
      } catch {
        /* context already lost */
      }
    }
    this.glOK = false
  }

  /** Read-only diagnostics (used by the standalone preview hook and tests). */
  getMetrics(): Record<string, unknown> {
    const s = this.gov.state
    const t = MOSS_TIERS[this.gov.tier]
    return {
      form: 'moss-verdin',
      state: this.target,
      weights: { idle: +this.W.idle.toFixed(3), speak: +this.W.speak.toFixed(3), act: +this.W.act.toFixed(3) },
      tier: this.gov.tier,
      ceiling: s.userCeiling,
      locked: s.locked,
      governor: s.state,
      changes: s.changes.slice(),
      frames: this.frames,
      running: this.running,
      reducedMotion: this.reduced,
      hidden: this.isHidden(),
      simT: +this.simT.toFixed(3),
      counts: this.canopy && this.blooms ? { canopy: this.canopy.count, blooms: this.blooms.count } : null,
      bloomCap: t.blooms,
      aspect: +this.aspect.toFixed(3),
      camDist: +this.camDist.toFixed(3),
      gl: this.glOK,
      disposed: this.disposed
    }
  }

  // ---------- setup ----------
  private initGL(): void {
    // Prototype: MSAA only for std/high ceilings.
    const attrs = {
      antialias: this.ceiling !== 'low' && this.ceiling !== 'floor',
      alpha: this.alpha,
      premultipliedAlpha: true,
      depth: true,
      stencil: false,
      powerPreference: 'low-power' as const,
      preserveDrawingBuffer: this.preserve
    }
    try {
      const gl = this.canvas.getContext('webgl2', attrs)
      if (!gl) throw new Error('no WebGL2 context')
      const renderer = new WebGLRenderer({ canvas: this.canvas, context: gl as WebGL2RenderingContext, ...attrs })
      renderer.toneMapping = NoToneMapping
      renderer.setClearColor(this.alpha ? 0x000000 : 0x0b0a09, this.alpha ? 0 : 1)
      this.renderer = renderer
    } catch (error) {
      console.warn('Ordis Moss Verdin form: WebGL2 unavailable, persona form not drawn.', error instanceof Error ? error.message : error)
      return
    }
    this.buildScene()
    this.glOK = true
  }

  private buildScene(): void {
    const tree = buildTree(11)
    this.tree = tree
    const scene3 = new Scene()
    this.scene3 = scene3
    this.camera = new PerspectiveCamera(26, 1, 0.1, 60)
    const uni = <T>(v: T): { value: T } => ({ value: v })
    const U: Uniforms = {
      uTime: uni(0),
      uSway: uni(1),
      uCamPos: uni(new Vector3()),
      uMaxPath: uni(tree.maxPath),
      uActW: uni(0),
      uSap: uni(-1),
      uGlow: uni(0),
      uQuality: uni(0),
      uSpeakAmt: uni(0),
      uSpeakW: uni(0),
      uWave: uni(0),
      uLeafScale: uni(1),
      uBreath: uni(0),
      uFallT: uni(0),
      uSwirl: uni(0),
      uActive: uni(0),
      uCount: uni(1),
      uBloomP: uni(0),
      uWaveP: uni(-1),
      uReduced: uni(0),
      uMoteT: uni(0),
      uSize: uni(6.4)
    }
    this.U = U
    // bark
    const bg = new BufferGeometry()
    bg.setAttribute('position', new Float32BufferAttribute(tree.bark.pos, 3))
    bg.setAttribute('normal', new Float32BufferAttribute(tree.bark.nor, 3))
    bg.setAttribute('aBark', new Float32BufferAttribute(tree.bark.bark, 3))
    bg.setIndex(tree.bark.idx)
    const barkMesh = new Mesh(bg, new ShaderMaterial({ vertexShader: S.BARK_VERT, fragmentShader: S.BARK_FRAG, uniforms: U }))
    barkMesh.frustumCulled = false
    scene3.add(barkMesh)

    // canopy leaves (InstancedMesh; count = tier cap)
    const lg = new PlaneGeometry(1, 1, 1, 2)
    const NL = tree.leaves.length
    const col = new Float32Array(NL * 3)
    const padN = new Float32Array(NL * 3)
    const seed = new Float32Array(NL * 4)
    const leafMat = new ShaderMaterial({ vertexShader: S.LEAF_VERT, fragmentShader: S.LEAF_FRAG, uniforms: U, side: DoubleSide })
    const canopy = new InstancedMesh(lg, leafMat, NL)
    const m = new Matrix4()
    tree.leaves.forEach((l, i) => {
      m.fromArray(l.m)
      canopy.setMatrixAt(i, m)
      col.set(l.col, i * 3)
      padN.set(l.padN, i * 3)
      seed.set(l.seed, i * 4)
    })
    lg.setAttribute('aCol', new InstancedBufferAttribute(col, 3))
    lg.setAttribute('aPadN', new InstancedBufferAttribute(padN, 3))
    lg.setAttribute('aSeed', new InstancedBufferAttribute(seed, 4))
    canopy.frustumCulled = false
    scene3.add(canopy)
    this.canopy = canopy

    // falling leaves
    const fg = new PlaneGeometry(1, 1)
    const NF = MOSS_CAPS_MAX.falling
    const sp = new Float32Array(NF * 3)
    const fs = new Float32Array(NF * 4)
    const fc = new Float32Array(NF * 3)
    tree.spawns.slice(0, NF).forEach((s, i) => {
      sp.set(s.s, i * 3)
      fs.set(s.seed, i * 4)
      fc.set(s.col, i * 3)
    })
    fg.setAttribute('aSpawn', new InstancedBufferAttribute(sp, 3))
    fg.setAttribute('aSeed', new InstancedBufferAttribute(fs, 4))
    fg.setAttribute('aCol', new InstancedBufferAttribute(fc, 3))
    const falling = new InstancedMesh(
      fg,
      new ShaderMaterial({ vertexShader: S.FALL_VERT, fragmentShader: S.FALL_FRAG, uniforms: U, side: DoubleSide, transparent: true, depthWrite: false }),
      NF
    )
    falling.frustumCulled = false
    falling.renderOrder = 2
    scene3.add(falling)
    this.falling = falling

    // blossoms (LDVE-7: ivory-white / blood-red, premultiplied normal blending, no depth test)
    const bgm = new PlaneGeometry(1, 1)
    const NB = Math.min(MOSS_CAPS_MAX.blooms, tree.blooms.length)
    const ab = new Float32Array(NB * 4)
    const blooms = new InstancedMesh(
      bgm,
      new ShaderMaterial({
        vertexShader: S.BLOOM_VERT,
        fragmentShader: S.BLOOM_FRAG,
        uniforms: U,
        transparent: true,
        depthWrite: false,
        depthTest: false,
        blending: NormalBlending,
        premultipliedAlpha: true
      }),
      NB
    )
    tree.blooms.slice(0, NB).forEach((b, i) => {
      m.makeTranslation(b.p[0], b.p[1], b.p[2])
      blooms.setMatrixAt(i, m)
      ab.set([b.order, (i * 0.618) % 1, b.size, b.kind], i * 4) // aB.w: 0 ivory-white, 1 blood-red (LDVE-7)
    })
    bgm.setAttribute('aB', new InstancedBufferAttribute(ab, 4))
    blooms.frustumCulled = false
    blooms.renderOrder = 3
    scene3.add(blooms)
    this.blooms = blooms

    // motes: each rises from one blossom
    const mg = new PlaneGeometry(1, 1)
    const NM = MOSS_CAPS_MAX.motes
    const home = new Float32Array(NM * 3)
    const am = new Float32Array(NM * 4)
    for (let i = 0; i < NM; i++) {
      const b = tree.blooms[i % NB]
      if (!b) continue
      home.set(b.p, i * 3)
      am.set([b.order, (i * 0.7548) % 1, (i * 0.5698) % 1, 0.01 + ((i * 0.381) % 1) * 0.012], i * 4)
    }
    mg.setAttribute('aHome', new InstancedBufferAttribute(home, 3))
    mg.setAttribute('aM', new InstancedBufferAttribute(am, 4))
    const motes = new InstancedMesh(
      mg,
      new ShaderMaterial({ vertexShader: S.MOTE_VERT, fragmentShader: S.MOTE_FRAG, uniforms: U, transparent: true, depthWrite: false, blending: AdditiveBlending }),
      NM
    )
    motes.frustumCulled = false
    motes.renderOrder = 4
    scene3.add(motes)
    this.motes = motes

    // halo bloom (camera-facing, behind the tree)
    const size = U.uSize.value as number
    const halo = new Mesh(
      new PlaneGeometry(size, size),
      new ShaderMaterial({ vertexShader: S.HALO_VERT, fragmentShader: S.HALO_FRAG, uniforms: U, depthTest: false, depthWrite: false, transparent: true, blending: AdditiveBlending })
    )
    halo.renderOrder = -1
    halo.frustumCulled = false
    scene3.add(halo)
    this.halo = halo
    // ground mist
    const ground = new Mesh(
      new PlaneGeometry(4.2, 4.2),
      new ShaderMaterial({ vertexShader: S.HALO_VERT, fragmentShader: S.GROUND_FRAG, uniforms: U, depthWrite: false, transparent: true, blending: AdditiveBlending })
    )
    ground.rotation.x = -Math.PI / 2
    ground.position.y = 0.0
    ground.renderOrder = 0
    scene3.add(ground)
  }

  private listen(target: EventTarget, type: string, fn: (e: Event) => void): void {
    const listener = fn as EventListener
    target.addEventListener(type, listener)
    this.cleanups.push(() => target.removeEventListener(type, listener))
  }

  private bindEvents(): void {
    const c = this.canvas
    this.listen(c, 'webglcontextlost', (e) => {
      e.preventDefault()
      this.contextLost = true
      this.stop()
    })
    this.listen(c, 'webglcontextrestored', () => {
      if (this.disposed) return
      this.contextLost = false
      this.appliedKey = ''
      this.applyTier(true)
      if (!this.pausedByUser && !this.isHidden()) this.start()
    })
    this.listen(document, 'visibilitychange', () => {
      if (this.disposed) return
      if (document.hidden) this.stop()
      else if (!this.pausedByUser) this.start()
    })
    if (this.autoResize) {
      this.listen(window, 'resize', () => {
        if (this.disposed) return
        this.cssW = Math.max(1, this.canvas.clientWidth || window.innerWidth)
        this.cssH = Math.max(1, this.canvas.clientHeight || window.innerHeight)
        if (this.glOK && !this.running) {
          this.applyTier(false)
          this.drawStill()
        }
      })
    }
    if (typeof window.matchMedia === 'function') {
      this.mqReduce = window.matchMedia('(prefers-reduced-motion: reduce)')
      this.reduced = !!this.mqReduce.matches
      const mq = this.mqReduce
      this.listen(mq, 'change', () => {
        this.reduced = mq.matches
        this.nextFrameAt = this.now()
        this.gov.resume(this.now())
      })
    }
    this.watchdogId = window.setInterval(() => {
      if (this.running && !this.useTimer && this.now() - this.lastCb > 1500) {
        this.useTimer = true
        this.schedule()
      }
    }, 1000)
    const nav = navigator as Navigator & BatteryNavigator
    if (typeof nav.getBattery === 'function') {
      nav
        .getBattery()
        .then((b) => {
          if (this.disposed) return
          this.battery = b
          const onBattery = (): void => {
            if (this.disposed) return
            if (this.gov.setBatteryCeiling(batteryCeiling(b), this.now())) this.applyTier(true)
          }
          onBattery()
          for (const type of ['chargingchange', 'levelchange']) {
            b.addEventListener(type, onBattery)
            this.batteryHandlers.push([type, onBattery])
          }
        })
        .catch(() => undefined)
    }
  }

  private isHidden(): boolean {
    return typeof document !== 'undefined' && document.hidden
  }

  // ---------- sizing / tiers ----------
  private frame(): void {
    const tree = this.tree
    const camera = this.camera
    if (!tree || !camera) return
    const b = tree.bounds
    this.camDist = mossCameraDistance(b, this.aspect, camera.fov)
    this.camTarget.set(0, (b.maxY + b.minY) / 2 + 0.02, 0)
  }

  private applyTier(force: boolean): void {
    const { renderer, camera, canopy, falling, blooms, motes, tree, U } = this
    if (!this.glOK || !renderer || !camera || !canopy || !falling || !blooms || !motes || !tree || !U) return
    const dpr = window.devicePixelRatio || 1
    const pr = pixelRatioFor(this.gov.tier, dpr, MOSS_TIERS)
    const w = this.cssW
    const h = this.cssH
    const key = this.gov.tier + ':' + pr + ':' + w + 'x' + h
    if (key === this.appliedKey && !force) return
    this.appliedKey = key
    renderer.setPixelRatio(pr)
    renderer.setSize(w, h, false)
    this.aspect = w / h
    camera.aspect = this.aspect
    camera.updateProjectionMatrix()
    this.frame()
    const t = MOSS_TIERS[this.gov.tier]
    canopy.count = Math.min(t.canopy, tree.leaves.length)
    falling.count = t.falling
    blooms.count = Math.min(t.blooms, blooms.instanceMatrix.count)
    motes.count = t.motes
    U.uLeafScale.value = Math.pow(MOSS_CAPS_MAX.canopy / canopy.count, 0.33)
    U.uQuality.value = t.quality
    U.uCount.value = t.falling
  }

  // ---------- motion ----------
  private mix3(a: number, b: number, c: number): number {
    return this.W.idle * a + this.W.speak * b + this.W.act * c
  }

  private advance(dtSec: number): void {
    const u = this.U
    const camera = this.camera
    const halo = this.halo
    const motes = this.motes
    if (!u || !camera || !halo || !motes) return
    const W = this.W
    const target = this.target
    const reduced = this.reduced
    const frozen = this.freeze != null
    const d = frozen ? 0 : Math.min(dtSec, 0.1) * (reduced ? REDUCED_MOTION.timeScale : 1)
    this.simT += d
    const k = frozen ? 1 : 1 - Math.exp(-Math.min(dtSec, 0.1) / 0.35)
    for (const s of STATES) W[s] += ((target === s ? 1 : 0) - W[s]) * k
    const t = this.simT
    const ta = frozen ? t : t - this.actEnteredAt
    const ext = this.voice.current()
    let env = ext != null ? ext : this.syntheticSpeech ? speechEnv(frozen ? t : t - this.speakEnteredAt) : 0
    if (reduced) env = 0.45
    const breath = Math.sin((t * TAU) / 7.5)
    const rate = this.mix3(1, 1.9, 0.75)
    this.fallT += d * rate
    this.moteT += d
    if (frozen) {
      this.fallT = t * rate
      this.moteT = t
    }
    const activeFrac = reduced ? 0.2 : this.mix3(0.55, 1.0, 0.35)
    const fcap = MOSS_TIERS[this.gov.tier].falling
    const bp = reduced ? 1.25 * (target === 'act' ? 1 : 0) : target === 'act' ? bloomProgress(ta) : 1.25
    u.uTime.value = t
    u.uBreath.value = breath
    u.uSway.value = reduced ? 0.4 : this.mix3(1, 1.35, 0.8)
    u.uFallT.value = this.fallT
    u.uMoteT.value = this.moteT
    u.uSwirl.value = reduced ? 0 : W.speak * 1.2
    u.uActive.value = activeFrac * fcap
    u.uSpeakAmt.value = W.speak * env
    u.uSpeakW.value = W.speak
    u.uWave.value = reduced ? 1.6 : t * TAU * 0.55
    u.uActW.value = W.act
    u.uGlow.value = W.act
    u.uSap.value = reduced ? -1 : target === 'act' ? sapFront(ta) : -1
    u.uBloomP.value = bp
    u.uWaveP.value = reduced ? -1 : target === 'act' ? completionWave(ta) : -1
    u.uReduced.value = reduced ? 1 : 0
    motes.visible = !reduced
    const yaw = this.mix3(0.22 * Math.sin((t * TAU) / 46), 0.06 * Math.sin((t * TAU) / 20), 0.0) - 0.08
    const elev = 0.06
    this.camDir.set(Math.sin(yaw) * Math.cos(elev), Math.sin(elev), Math.cos(yaw) * Math.cos(elev))
    camera.position.copy(this.camTarget).addScaledVector(this.camDir, this.camDist)
    camera.lookAt(this.camTarget)
    ;(u.uCamPos.value as Vector3).copy(camera.position)
    halo.position.set(0, 1.85, 0).addScaledVector(this.camDir, -1.4)
    halo.quaternion.copy(camera.quaternion)
  }

  private render(): void {
    if (this.renderer && this.scene3 && this.camera) this.renderer.render(this.scene3, this.camera)
  }

  private drawStill(): void {
    if (!this.glOK || this.contextLost) return
    this.advance(0)
    this.render()
  }

  // ---------- loop ----------
  private fpsCap(): number {
    const f = MOSS_TIERS[this.gov.tier].fps
    return this.reduced ? Math.min(f, REDUCED_MOTION.fpsCap) : f
  }

  private schedule(): void {
    if (this.useTimer) this.timerId = window.setTimeout(() => this.tick(this.now()), Math.max(4, 1000 / this.fpsCap() - 2))
    else this.raf = requestAnimationFrame((t) => this.tick(t))
  }

  private tick(t: number): void {
    this.lastCb = this.now()
    if (!this.running || this.contextLost || this.disposed) return
    this.schedule()
    const interval = 1000 / this.fpsCap()
    if (t < this.nextFrameAt - 1.0) return
    this.nextFrameAt = Math.max(this.nextFrameAt + interval, t - interval * 0.5)
    const dt = this.lastRender ? t - this.lastRender : interval
    this.lastRender = t
    this.applyTier(false)
    this.advance(dt / 1000)
    const w0 = this.now()
    this.render()
    const work = this.now() - w0
    this.frames++
    if (this.gov.onFrame(dt, work, this.now(), interval)) this.applyTier(true)
  }

  private start(): void {
    if (this.running || !this.glOK || this.contextLost || this.disposed) return
    this.running = true
    const t = this.now()
    this.lastRender = 0
    this.nextFrameAt = t
    this.gov.resume(t)
    this.lastCb = t
    this.schedule()
  }

  private stop(): void {
    this.running = false
    if (this.raf) cancelAnimationFrame(this.raf)
    this.raf = 0
    if (this.timerId) clearTimeout(this.timerId)
    this.timerId = 0
  }
}
