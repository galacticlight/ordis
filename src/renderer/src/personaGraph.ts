/**
 * Renderer PersonaGraph (XDE-18 voice lane): per-persona Web Audio chain for Avatar (B6_original) and
 * raw persona playback (Moss Verdin M3), plus clip edge fades and the barge-in fade.
 *
 * One graph per persona per AudioContext, built lazily and reused across persona switches: a switch only
 * changes which graph the NEXT source attaches to. The AudioContext is never recreated.
 *
 * B6 topology (ordis-voice-avatar-r2 scripts/dsp.py render_graph, presets.json "B6"):
 *   main : src(detune -340) -> highpass 45 Q0.707 -> lowshelf 140 +1.5 -> peaking 3000 +7 Q0.8 -> highshelf 3200 +4 -> mix
 *   layer: src(detune -362) -> DelayNode 12 ms -> Gain 10^(-14/20) -> mix
 *   mix  -> AM GainNode (base 1 - depth/2 = 0.96; Oscillator 40 Hz -> Gain depth/2 = 0.04 -> AM gain)
 *        -> makeup GainNode -> DynamicsCompressor (limiter) -> clip fade GainNode -> destination
 */
import type { PersonaDsp, PersonaVoiceProfile } from '../../shared/audio/personaVoice'

export const PERSONA_LIMITER_SETTINGS = { knee: 0, ratio: 20, attack: 0.003, release: 0.1 } as const

export function dbToGain(db: number): number {
  return 10 ** (db / 20)
}

type Ctx = BaseAudioContext

export class PersonaGraph {
  readonly input: GainNode
  readonly filters: BiquadFilterNode[] = []
  readonly layerDelay: DelayNode | null = null
  readonly layerGain: GainNode | null = null
  readonly mix: GainNode
  readonly amGain: GainNode | null = null
  readonly amOsc: OscillatorNode | null = null
  readonly amDepth: GainNode | null = null
  readonly makeup: GainNode
  readonly limiter: DynamicsCompressorNode | null = null
  readonly output: AudioNode
  private started = false

  constructor(
    ctx: Ctx,
    readonly persona: PersonaVoiceProfile
  ) {
    const dsp = persona.dsp as PersonaDsp
    this.input = ctx.createGain()
    let node: AudioNode = this.input
    for (const f of dsp.filters) {
      const bq = ctx.createBiquadFilter()
      bq.type = f.type
      bq.frequency.value = f.frequency
      if (f.Q !== undefined) bq.Q.value = f.Q
      if (f.gain !== undefined) bq.gain.value = f.gain
      node.connect(bq)
      node = bq
      this.filters.push(bq)
    }
    this.mix = ctx.createGain()
    node.connect(this.mix)
    const layer = dsp.layers[0]
    if (layer) {
      const delay = ctx.createDelay(Math.max(1, layer.delayMs / 1000 + 0.1))
      delay.delayTime.value = layer.delayMs / 1000
      const gain = ctx.createGain()
      gain.gain.value = dbToGain(layer.gainDb)
      delay.connect(gain)
      gain.connect(this.mix)
      this.layerDelay = delay
      this.layerGain = gain
    }
    node = this.mix
    if (dsp.am) {
      const am = ctx.createGain()
      am.gain.value = 1 - dsp.am.depth / 2
      const osc = ctx.createOscillator()
      osc.type = 'sine'
      osc.frequency.value = dsp.am.hz
      const depth = ctx.createGain()
      depth.gain.value = dsp.am.depth / 2
      osc.connect(depth)
      depth.connect(am.gain)
      node.connect(am)
      node = am
      this.amGain = am
      this.amOsc = osc
      this.amDepth = depth
    }
    this.makeup = ctx.createGain()
    this.makeup.gain.value = dsp.output.makeupGain
    node.connect(this.makeup)
    node = this.makeup
    if (dsp.output.limiterPeak > 0) {
      const comp = ctx.createDynamicsCompressor()
      comp.threshold.value = 20 * Math.log10(dsp.output.limiterPeak)
      comp.knee.value = PERSONA_LIMITER_SETTINGS.knee
      comp.ratio.value = PERSONA_LIMITER_SETTINGS.ratio
      comp.attack.value = PERSONA_LIMITER_SETTINGS.attack
      comp.release.value = PERSONA_LIMITER_SETTINGS.release
      node.connect(comp)
      node = comp
      this.limiter = comp
    }
    this.output = node
  }

  private start(): void {
    if (this.started) return
    this.started = true
    this.amOsc?.start()
  }

  /** Connect the main source (and optional layer source) for one clip. Sets the detune values. */
  attach(src: AudioBufferSourceNode, layerSrc: AudioBufferSourceNode | null, fadeOut: GainNode): void {
    this.start()
    src.detune.value = this.persona.detuneCents
    src.connect(this.input)
    const layer = this.persona.dsp?.layers[0]
    if (layerSrc && layer && this.layerDelay) {
      layerSrc.detune.value = layer.detuneCents
      layerSrc.connect(this.layerDelay)
    }
    this.output.connect(fadeOut)
  }
}

const graphs = new WeakMap<Ctx, Map<string, PersonaGraph>>()
let graphsBuilt = 0

/** Lazily build (once per persona per context) and reuse the persona's graph. */
export function personaGraphFor(ctx: Ctx, persona: PersonaVoiceProfile): PersonaGraph {
  let byPersona = graphs.get(ctx)
  if (!byPersona) {
    byPersona = new Map()
    graphs.set(ctx, byPersona)
  }
  let graph = byPersona.get(persona.id)
  if (!graph) {
    graph = new PersonaGraph(ctx, persona)
    byPersona.set(persona.id, graph)
    graphsBuilt++
  }
  return graph
}

export function personaGraphsBuiltForTests(): number {
  return graphsBuilt
}

/** What the renderer should do with a voice payload. */
export type PersonaPlaybackMode =
  | { kind: 'default' }
  | { kind: 'dsp'; persona: PersonaVoiceProfile }
  | { kind: 'raw'; persona: PersonaVoiceProfile }

export interface PersonaVoicePayloadLike {
  persona?: unknown
  personaEngine?: unknown
}

/**
 * Payload -> playback mode. Payloads without persona fields (today's payloads), espeak fallback clips
 * (personaEngine 'espeak': already radio-filtered in main) and unknown ids use today's path.
 */
export function personaPlaybackModeFor(
  payload: PersonaVoicePayloadLike | null | undefined,
  profiles: Readonly<Record<string, PersonaVoiceProfile>>
): PersonaPlaybackMode {
  if (!payload || payload.personaEngine !== 'kokoro') return { kind: 'default' }
  if (payload.persona !== 'avatar' && payload.persona !== 'moss-verdin') return { kind: 'default' }
  const persona = profiles[payload.persona]
  if (!persona) return { kind: 'default' }
  return persona.dsp ? { kind: 'dsp', persona } : { kind: 'raw', persona }
}

export interface ActivePersonaClip {
  sources: AudioBufferSourceNode[]
  fade: GainNode
  persona: PersonaVoiceProfile | null
  durationSec: number
}

export interface PersonaClipStart {
  buffer: AudioBuffer
  mode: Exclude<PersonaPlaybackMode, { kind: 'default' }>
  onEnded: () => void
}

/**
 * Start one persona clip. Returns the active clip record (sources + fade gain) for stop/fade.
 * Edge fades: linear fade-in over edgeFadeMs at the start and fade-out ending at the clip end.
 */
export function startPersonaClip(ctx: Ctx, start: PersonaClipStart): ActivePersonaClip {
  const { buffer, mode } = start
  const persona = mode.persona
  const src = ctx.createBufferSource()
  src.buffer = buffer
  const fade = ctx.createGain()
  fade.connect(ctx.destination)
  const sources: AudioBufferSourceNode[] = [src]
  let rate = 1
  let extraSec = 0
  if (mode.kind === 'dsp') {
    const graph = personaGraphFor(ctx, persona)
    let layerSrc: AudioBufferSourceNode | null = null
    const layer = persona.dsp?.layers[0]
    if (layer) {
      layerSrc = ctx.createBufferSource()
      layerSrc.buffer = buffer
      sources.push(layerSrc)
      rate = Math.min(rate, 2 ** (layer.detuneCents / 1200))
      extraSec = Math.max(extraSec, layer.delayMs / 1000)
    }
    rate = Math.min(rate, 2 ** (persona.detuneCents / 1200))
    graph.attach(src, layerSrc, fade)
  } else {
    src.connect(fade)
  }
  const durationSec = buffer.duration / rate + extraSec
  const now = ctx.currentTime
  const edge = Math.min(persona.edgeFadeMs / 1000, durationSec / 2)
  if (edge > 0) {
    fade.gain.setValueAtTime(0, now)
    fade.gain.linearRampToValueAtTime(1, now + edge)
    fade.gain.setValueAtTime(1, now + durationSec - edge)
    fade.gain.linearRampToValueAtTime(0, now + durationSec)
  } else {
    fade.gain.setValueAtTime(1, now)
  }
  // The clip ends when its longest source ends (a lower-detuned, delayed layer outlasts the main source).
  sources[sources.length - 1]!.onended = () => start.onEnded()
  for (const s of sources) s.start(now)
  return { sources, fade, persona, durationSec }
}

/**
 * Barge-in / voice-stop for a persona clip: fade the clip gain to 0 over fadeMs, then stop sources.
 * Safe if sources already ended.
 */
export function fadeOutAndStopPersonaClip(
  ctx: Ctx,
  clip: ActivePersonaClip,
  fadeMs: number,
  schedule: (fn: () => void, ms: number) => unknown = (fn, ms) => setTimeout(fn, ms)
): void {
  const now = ctx.currentTime
  const sec = Math.max(0, fadeMs) / 1000
  try {
    clip.fade.gain.cancelScheduledValues(now)
    clip.fade.gain.setValueAtTime(clip.fade.gain.value, now)
    clip.fade.gain.linearRampToValueAtTime(0, now + sec)
  } catch {
    // param automation unsupported: stop immediately below
  }
  for (const s of clip.sources) s.onended = null
  schedule(() => {
    for (const s of clip.sources) {
      try {
        s.stop()
      } catch {
        // already stopped
      }
    }
    try {
      clip.fade.disconnect()
    } catch {
      // already disconnected
    }
  }, Math.max(0, fadeMs) + 5)
}
