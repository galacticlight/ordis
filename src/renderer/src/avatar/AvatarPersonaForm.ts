/**
 * Avatar persona replacement form (XDE-18): the 3D "triangle over bar" sculpture from the standalone
 * Avatar persona prototype (src/scene.mjs, not in this repo), ported to a class the overlay can drive on a
 * sibling transparent canvas. Zero edits to the sealed OrdisAvatar.ts / overlay.css.
 *
 * Surface: setStatus / setState / getState / setVoiceAmp / pushVoice / resize / pause / resume / dispose.
 * No URL parsing, no HUD, no window hooks (the standalone preview adds those itself).
 */
import {
  WebGLRenderer,
  Scene,
  OrthographicCamera,
  Mesh,
  PlaneGeometry,
  ShaderMaterial,
  Vector2,
  Vector3,
  NoToneMapping
} from 'three'
import type { CompanionStatus } from '../../../shared/types'
import { VERT, FRAG } from './personaForms/avatarShaders'
import {
  AVATAR_TIERS,
  REDUCED_MOTION,
  createGovernor,
  pixelRatioFor,
  type Governor,
  type TierName
} from './personaForms/formGovernor'
import { TAU, speechEnv, actPulses, lockIn, actBeat } from './personaForms/avatarMotion'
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

/**
 * Portrait framing (overlay frustum 420x640, OrdisAvatar.ts OVERLAY_FRUSTUM). The prototype's focal length is
 * 1.4 for landscape. uv is normalised by the canvas height, so a portrait canvas crops horizontally; the focal
 * length is scaled by min(1, aspect / PORTRAIT_FIT_ASPECT) so the form (incl. orbiting shards) fits the width.
 */
export const AVATAR_BASE_FOCAL = 1.4
export const AVATAR_PORTRAIT_FIT_ASPECT = 0.8

export function avatarFocalFor(width: number, height: number): number {
  const aspect = Math.max(1, width) / Math.max(1, height)
  return AVATAR_BASE_FOCAL * Math.min(1, aspect / AVATAR_PORTRAIT_FIT_ASPECT)
}

interface AvatarUniforms {
  uRes: { value: Vector2 }
  uYaw: { value: number }
  uSkirtYaw: { value: number }
  uLift: { value: number }
  uBarLift: { value: number }
  uSep: { value: number }
  uSeam: { value: number }
  uRim: { value: number }
  uSpeak: { value: number }
  uActW: { value: number }
  uPulse: { value: Vector3[] }
  uWave: { value: number }
  uFlux: { value: number }
  uShard: { value: Vector2 }
  uAlphaOut: { value: number }
  uFocal: { value: number }
  [key: string]: { value: unknown }
}

export class AvatarPersonaForm implements PersonaForm {
  private readonly canvas: HTMLCanvasElement
  private readonly alpha: boolean
  private readonly freeze: number | null
  private readonly syntheticSpeech: boolean
  private readonly preserve: boolean
  private readonly autoResize: boolean
  private readonly now = (): number => performance.now()

  private renderer: WebGLRenderer | null = null
  private mesh: Mesh | null = null
  private scene3: Scene | null = null
  private camera: OrthographicCamera | null = null
  private uniforms: AvatarUniforms | null = null
  private materials = new Map<string, ShaderMaterial>()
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
  private shardA = 0
  private fluxT = 0
  private appliedKey = ''
  private cssW: number
  private cssH: number
  private frames = 0
  private battery: BatteryLike | null = null
  private batteryHandlers: Array<[string, () => void]> = []
  private readonly cleanups: Array<() => void> = []

  constructor(canvas: HTMLCanvasElement, opts: PersonaFormOptions = {}) {
    this.canvas = canvas
    this.alpha = opts.alpha ?? true
    this.freeze = opts.freeze ?? null
    this.syntheticSpeech = opts.syntheticSpeech ?? true
    this.preserve = opts.preserveDrawingBuffer ?? false
    this.autoResize = opts.autoResize ?? true
    this.target = isFormState(opts.state) ? opts.state : 'idle'
    this.W = { idle: this.target === 'idle' ? 1 : 0, speak: this.target === 'speak' ? 1 : 0, act: this.target === 'act' ? 1 : 0 }
    this.simT = this.freeze != null ? this.freeze : 0
    this.cssW = Math.max(1, opts.width ?? (canvas.clientWidth || 420))
    this.cssH = Math.max(1, opts.height ?? (canvas.clientHeight || 640))
    const tier: TierName = opts.tier ?? 'low'
    this.gov = createGovernor({ ceiling: tier, locked: opts.locked ?? false, now: this.now() }, AVATAR_TIERS)
    this.initGL()
    this.bindEvents()
    if (this.glOK) {
      this.applyTier(true)
      this.advance(0)
      this.render()
      if (!this.isHidden()) this.start()
    }
  }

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
    if (this.renderer) {
      this.mesh?.geometry.dispose()
      for (const m of this.materials.values()) m.dispose()
      this.materials.clear()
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
    const t = AVATAR_TIERS[this.gov.tier]
    return {
      form: 'avatar',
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
      focal: this.uniforms?.uFocal.value ?? null,
      buffer: this.uniforms ? this.uniforms.uRes.value.x + 'x' + this.uniforms.uRes.value.y : null,
      steps: t.steps,
      gl: this.glOK,
      disposed: this.disposed
    }
  }

  // ---------- setup ----------
  private initGL(): void {
    const attrs = {
      antialias: false,
      alpha: this.alpha,
      premultipliedAlpha: true,
      depth: false,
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
      console.warn('Ordis Avatar form: WebGL2 unavailable, persona form not drawn.', error instanceof Error ? error.message : error)
      return
    }
    this.uniforms = {
      uRes: { value: new Vector2(1, 1) },
      uYaw: { value: 0.3 },
      uSkirtYaw: { value: 0 },
      uLift: { value: 0 },
      uBarLift: { value: 0 },
      uSep: { value: 0.01 },
      uSeam: { value: 0.12 },
      uRim: { value: 0.35 },
      uSpeak: { value: 0 },
      uActW: { value: 0 },
      uPulse: { value: [new Vector3(), new Vector3(), new Vector3()] },
      uWave: { value: 0 },
      uFlux: { value: 0 },
      uShard: { value: new Vector2(1.42, 0) },
      uAlphaOut: { value: this.alpha ? 1 : 0 },
      uFocal: { value: AVATAR_BASE_FOCAL }
    }
    this.scene3 = new Scene()
    this.camera = new OrthographicCamera(-1, 1, 1, -1, 0, 1)
    this.mesh = new Mesh(new PlaneGeometry(2, 2), this.materialFor(this.gov.tier))
    this.mesh.frustumCulled = false
    this.scene3.add(this.mesh)
    this.glOK = true
  }

  private materialFor(tier: TierName): ShaderMaterial {
    const t = AVATAR_TIERS[tier]
    const key = t.steps + ':' + t.quality
    let m = this.materials.get(key)
    if (!m) {
      m = new ShaderMaterial({
        vertexShader: VERT,
        fragmentShader: FRAG,
        uniforms: this.uniforms ?? {},
        depthTest: false,
        depthWrite: false,
        transparent: this.alpha,
        defines: { STEPS: t.steps, QUALITY: t.quality }
      })
      this.materials.set(key, m)
    }
    return m
  }

  private listen<K extends keyof WindowEventMap>(
    target: Window,
    type: K,
    fn: (e: WindowEventMap[K]) => void
  ): void
  private listen(target: Document | HTMLCanvasElement | MediaQueryList, type: string, fn: (e: Event) => void): void
  private listen(target: EventTarget, type: string, fn: (e: never) => void): void {
    const listener = fn as EventListener
    target.addEventListener(type, listener)
    this.cleanups.push(() => target.removeEventListener(type, listener))
  }

  private bindEvents(): void {
    const c = this.canvas
    this.listen(c, 'webglcontextlost', (e: Event) => {
      e.preventDefault()
      this.contextLost = true
      this.stop()
    })
    this.listen(c, 'webglcontextrestored', () => {
      if (this.disposed) return
      this.contextLost = false
      for (const m of this.materials.values()) m.dispose()
      this.materials.clear()
      this.appliedKey = ''
      if (this.mesh) this.mesh.material = this.materialFor(this.gov.tier)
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
          this.render()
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
    // rAF watchdog (WKWebView hosts have had rAF stalls): fall back to setTimeout if rAF stops while visible.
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
  private applyTier(force: boolean): void {
    if (!this.glOK || !this.renderer || !this.uniforms || !this.mesh) return
    const dpr = window.devicePixelRatio || 1
    const pr = pixelRatioFor(this.gov.tier, dpr, AVATAR_TIERS)
    const w = this.cssW
    const h = this.cssH
    const key = this.gov.tier + ':' + pr + ':' + w + 'x' + h
    if (key === this.appliedKey && !force) return
    this.appliedKey = key
    this.renderer.setPixelRatio(pr)
    this.renderer.setSize(w, h, false)
    this.uniforms.uRes.value.copy(this.renderer.getDrawingBufferSize(new Vector2()))
    this.uniforms.uFocal.value = avatarFocalFor(w, h)
    this.mesh.material = this.materialFor(this.gov.tier)
  }

  // ---------- motion ----------
  private mix3(a: number, b: number, c: number): number {
    return this.W.idle * a + this.W.speak * b + this.W.act * c
  }

  private advance(dtSec: number): void {
    const u = this.uniforms
    if (!u) return
    const W = this.W
    const target = this.target
    const frozen = this.freeze != null
    const reduced = this.reduced
    const d = frozen ? 0 : Math.min(dtSec, 0.1) * (reduced ? REDUCED_MOTION.timeScale : 1)
    this.simT += d
    const k = frozen ? 1 : 1 - Math.exp(-Math.min(dtSec, 0.1) / 0.35)
    for (const s of FORM_STATES_LOCAL) W[s] += ((target === s ? 1 : 0) - W[s]) * k
    const t = this.simT
    const ta = frozen ? t : t - this.actEnteredAt
    const ext = this.voice.current()
    let env = ext != null ? ext : this.syntheticSpeech ? speechEnv(frozen ? t : t - this.speakEnteredAt) : 0
    if (ext == null && !this.syntheticSpeech) env = 0
    if (reduced) env = 0.45
    const breath = Math.sin((t * TAU) / 7.0)
    const beat = reduced ? 0 : actBeat(ta)
    const yaw = this.mix3(0.52 + 0.1 * Math.sin((t * TAU) / 26), 0.44 + 0.04 * Math.sin((t * TAU) / 13), 0.36)
    const lift = this.mix3(0.045 * breath, 0.028 * Math.sin((t * TAU) / 5) + 0.012 * env, 0.012 * Math.sin((t * TAU) / 2.8))
    const barLift = this.mix3(
      0.016 * Math.sin((t * TAU) / 7.0 - 0.9),
      0.01 * Math.sin((t * TAU) / 5 - 0.9),
      0.004 * Math.sin((t * TAU) / 2.8 - 0.9)
    )
    const sep = this.mix3(0.01 + 0.004 * Math.sin((t * TAU) / 7.0 + 1.0), 0.02 + 0.034 * env, 0.038 + 0.014 * beat)
    const seam = this.mix3(0.18 + 0.05 * breath, 0.28 + 0.62 * env, 0.72 + 0.25 * beat)
    const rim = this.mix3(0.3, 0.4 + 0.3 * env, 0.5)
    const orbitRate = this.mix3(TAU / 48, TAU / 36, TAU / 15)
    this.shardA += d * orbitRate
    if (frozen) this.shardA = t * orbitRate
    this.fluxT += d * this.mix3(0.5, 0.9, 0.7)
    if (frozen) this.fluxT = t * 0.6
    u.uYaw.value = yaw
    u.uLift.value = lift
    u.uBarLift.value = barLift
    u.uSep.value = sep
    u.uSeam.value = seam
    u.uRim.value = rim
    u.uSpeak.value = W.speak * env
    u.uActW.value = W.act
    u.uSkirtYaw.value = reduced ? 0 : lockIn(ta) * (target === 'act' ? 1 : 0)
    const pulses = reduced ? [{ r: 0, i: 0 }, { r: 0, i: 0 }, { r: 0, i: 0 }] : actPulses(ta)
    pulses.forEach((p, i) => u.uPulse.value[i]?.set(p.r, target === 'act' || W.act > 0.05 ? p.i : 0, 0))
    u.uWave.value = reduced ? 0 : t * TAU * 2.2
    u.uFlux.value = this.fluxT
    u.uShard.value.set(this.mix3(1.3, 1.26, 1.12), this.shardA)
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
    const f = AVATAR_TIERS[this.gov.tier].fps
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
    this.advance(dt / 1000)
    this.applyTier(false)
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

const FORM_STATES_LOCAL: readonly FormState[] = ['idle', 'speak', 'act']
