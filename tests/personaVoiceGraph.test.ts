import { describe, expect, it, vi } from 'vitest'
import {
  PersonaGraph,
  fadeOutAndStopPersonaClip,
  personaGraphFor,
  personaGraphsBuiltForTests,
  personaPlaybackModeFor,
  startPersonaClip,
  dbToGain
} from '../src/renderer/src/personaGraph'
import { PERSONA_VOICE_PROFILES } from '../src/shared/audio/personaVoice'
import {
  clearPersonaClipTagsForTests,
  personaClipDurationMs,
  personaClipNeedsRenderer,
  personaTagForClip,
  personaVoicePayload,
  tagPersonaClip
} from '../src/main/speechRouting'
import { concatPcm } from '../src/shared/voice/speechQueue'

interface Edge {
  from: FakeNode
  to: unknown
}
class FakeParam {
  value = 0
  events: Array<[string, number, number]> = []
  setValueAtTime(v: number, t: number): void {
    this.events.push(['set', v, t])
  }
  linearRampToValueAtTime(v: number, t: number): void {
    this.events.push(['ramp', v, t])
  }
  cancelScheduledValues(t: number): void {
    this.events.push(['cancel', 0, t])
  }
}
class FakeNode {
  outputs: unknown[] = []
  disconnected = 0
  constructor(
    readonly kind: string,
    readonly ctx: FakeCtx
  ) {}
  connect(to: unknown): unknown {
    this.outputs.push(to)
    this.ctx.edges.push({ from: this, to })
    return to
  }
  disconnect(): void {
    this.disconnected++
  }
}
class FakeSource extends FakeNode {
  buffer: unknown = null
  detune = new FakeParam()
  playbackRate = new FakeParam()
  onended: (() => void) | null = null
  started: number[] = []
  stopped = 0
  start(when = 0): void {
    this.started.push(when)
  }
  stop(): void {
    this.stopped++
  }
}
class FakeCtx {
  currentTime = 0
  edges: Edge[] = []
  nodes: FakeNode[] = []
  destination = new FakeNode('destination', this)
  private make<T extends FakeNode>(n: T): T {
    this.nodes.push(n)
    return n
  }
  createGain(): FakeNode & { gain: FakeParam } {
    return this.make(Object.assign(new FakeNode('gain', this), { gain: new FakeParam() }))
  }
  createBiquadFilter(): FakeNode & { type: string; frequency: FakeParam; Q: FakeParam; gain: FakeParam } {
    return this.make(
      Object.assign(new FakeNode('biquad', this), {
        type: 'lowpass',
        frequency: new FakeParam(),
        Q: new FakeParam(),
        gain: new FakeParam()
      })
    )
  }
  createDelay(): FakeNode & { delayTime: FakeParam } {
    return this.make(Object.assign(new FakeNode('delay', this), { delayTime: new FakeParam() }))
  }
  createOscillator(): FakeNode & { type: string; frequency: FakeParam; start: () => void } {
    return this.make(
      Object.assign(new FakeNode('osc', this), { type: 'sine', frequency: new FakeParam(), start: () => undefined })
    )
  }
  createDynamicsCompressor(): FakeNode & Record<'threshold' | 'knee' | 'ratio' | 'attack' | 'release', FakeParam> {
    return this.make(
      Object.assign(new FakeNode('compressor', this), {
        threshold: new FakeParam(),
        knee: new FakeParam(),
        ratio: new FakeParam(),
        attack: new FakeParam(),
        release: new FakeParam()
      })
    )
  }
  createBufferSource(): FakeSource {
    return this.make(new FakeSource('source', this))
  }
}

function fakeBuffer(seconds = 1, sampleRate = 24000): AudioBuffer {
  const data = new Float32Array(Math.round(seconds * sampleRate))
  return { duration: seconds, sampleRate, length: data.length, numberOfChannels: 1, getChannelData: () => data } as unknown as AudioBuffer
}

const ctxOf = (c: FakeCtx): BaseAudioContext => c as unknown as BaseAudioContext

describe('PersonaGraph topology (Avatar B6)', () => {
  it('builds filters, layer, AM, makeup and limiter with the B6 values in order', () => {
    const ctx = new FakeCtx()
    const g = new PersonaGraph(ctxOf(ctx), PERSONA_VOICE_PROFILES.avatar)
    expect(g.filters.map((f) => f.type)).toEqual(['highpass', 'lowshelf', 'peaking', 'highshelf'])
    const [hp, ls, pk, hs] = g.filters as unknown as Array<{ frequency: FakeParam; Q: FakeParam; gain: FakeParam }>
    expect([hp!.frequency.value, hp!.Q.value]).toEqual([45, 0.707])
    expect([ls!.frequency.value, ls!.gain.value]).toEqual([140, 1.5])
    expect([pk!.frequency.value, pk!.gain.value, pk!.Q.value]).toEqual([3000, 7, 0.8])
    expect([hs!.frequency.value, hs!.gain.value]).toEqual([3200, 4])
    // chain order
    const chain = [g.input as unknown, ...g.filters, g.mix] as FakeNode[]
    for (let i = 0; i < chain.length - 1; i++) expect(chain[i]!.outputs).toContain(chain[i + 1])
    expect((g.layerDelay as unknown as { delayTime: FakeParam }).delayTime.value).toBeCloseTo(0.012, 12)
    expect((g.layerGain as unknown as { gain: FakeParam }).gain.value).toBeCloseTo(10 ** (-14 / 20), 12)
    expect(dbToGain(-14)).toBeCloseTo(0.1995, 4)
    expect((g.layerDelay as unknown as FakeNode).outputs).toContain(g.layerGain)
    expect((g.layerGain as unknown as FakeNode).outputs).toContain(g.mix)
    expect((g.amOsc as unknown as { frequency: FakeParam }).frequency.value).toBe(40)
    expect((g.amGain as unknown as { gain: FakeParam }).gain.value).toBeCloseTo(0.96, 12)
    expect((g.amDepth as unknown as { gain: FakeParam }).gain.value).toBeCloseTo(0.04, 12)
    expect((g.amOsc as unknown as FakeNode).outputs).toContain(g.amDepth)
    expect((g.amDepth as unknown as FakeNode).outputs).toContain((g.amGain as unknown as { gain: FakeParam }).gain)
    expect((g.mix as unknown as FakeNode).outputs).toContain(g.amGain)
    expect((g.amGain as unknown as FakeNode).outputs).toContain(g.makeup)
    expect((g.makeup as unknown as { gain: FakeParam }).gain.value).toBe(0.8906)
    expect((g.makeup as unknown as FakeNode).outputs).toContain(g.limiter)
    const lim = g.limiter as unknown as { threshold: FakeParam; ratio: FakeParam; knee: FakeParam }
    expect(lim.threshold.value).toBeCloseTo(20 * Math.log10(0.89), 10)
    expect(lim.ratio.value).toBe(20)
  })

  it('attach sets main detune -340 and layer detune -362 on the layer delay input', () => {
    const ctx = new FakeCtx()
    const g = personaGraphFor(ctxOf(ctx), PERSONA_VOICE_PROFILES.avatar)
    const src = ctx.createBufferSource()
    const layer = ctx.createBufferSource()
    const fade = ctx.createGain()
    g.attach(src as unknown as AudioBufferSourceNode, layer as unknown as AudioBufferSourceNode, fade as unknown as GainNode)
    expect(src.detune.value).toBe(-340)
    expect(layer.detune.value).toBe(-362)
    expect(src.outputs).toContain(g.input)
    expect(layer.outputs).toContain(g.layerDelay)
    expect((g.output as unknown as FakeNode).outputs).toContain(fade)
  })

  it('switching reuses graphs: one construction per persona per context', () => {
    const before = personaGraphsBuiltForTests()
    const ctx = new FakeCtx()
    const a1 = personaGraphFor(ctxOf(ctx), PERSONA_VOICE_PROFILES.avatar)
    personaGraphFor(ctxOf(ctx), PERSONA_VOICE_PROFILES.avatar)
    const a2 = personaGraphFor(ctxOf(ctx), PERSONA_VOICE_PROFILES.avatar)
    expect(a1).toBe(a2)
    expect(personaGraphsBuiltForTests() - before).toBe(1)
    const other = new FakeCtx()
    personaGraphFor(ctxOf(other), PERSONA_VOICE_PROFILES.avatar)
    expect(personaGraphsBuiltForTests() - before).toBe(2)
  })
})

describe('persona clip playback and fades', () => {
  it('Avatar clip: two sources started together, edge fades scheduled at 8 ms', () => {
    const ctx = new FakeCtx()
    const clip = startPersonaClip(ctxOf(ctx), {
      buffer: fakeBuffer(2),
      mode: { kind: 'dsp', persona: PERSONA_VOICE_PROFILES.avatar },
      onEnded: () => undefined
    })
    expect(clip.sources).toHaveLength(2)
    for (const s of clip.sources as unknown as FakeSource[]) expect(s.started).toEqual([0])
    const expected = 2 / 2 ** (-362 / 1200) + 0.012
    expect(clip.durationSec).toBeCloseTo(expected, 10)
    const ev = (clip.fade as unknown as { gain: FakeParam }).gain.events
    expect(ev[0]).toEqual(['set', 0, 0])
    expect(ev[1]![0]).toBe('ramp')
    expect(ev[1]![1]).toBe(1)
    expect(ev[1]![2]).toBeCloseTo(0.008, 12)
    expect(ev[3]![0]).toBe('ramp')
    expect(ev[3]![1]).toBe(0)
    expect(ev[3]![2]).toBeCloseTo(expected, 10)
  })

  it('Moss Verdin raw clip: one source straight to the fade gain, no detune', () => {
    const ctx = new FakeCtx()
    const clip = startPersonaClip(ctxOf(ctx), {
      buffer: fakeBuffer(1),
      mode: { kind: 'raw', persona: PERSONA_VOICE_PROFILES['moss-verdin'] },
      onEnded: () => undefined
    })
    expect(clip.sources).toHaveLength(1)
    const src = clip.sources[0] as unknown as FakeSource
    expect(src.detune.value).toBe(0)
    expect(src.outputs).toContain(clip.fade)
    expect(clip.durationSec).toBe(1)
    expect(ctx.nodes.some((n) => n.kind === 'biquad')).toBe(false)
  })

  it('barge-in fades to 0 over 20 ms then stops every source', () => {
    vi.useFakeTimers()
    const ctx = new FakeCtx()
    const clip = startPersonaClip(ctxOf(ctx), {
      buffer: fakeBuffer(2),
      mode: { kind: 'dsp', persona: PERSONA_VOICE_PROFILES.avatar },
      onEnded: () => undefined
    })
    fadeOutAndStopPersonaClip(ctxOf(ctx), clip, 20)
    const ev = (clip.fade as unknown as { gain: FakeParam }).gain.events
    const last = ev[ev.length - 1]!
    expect(last[0]).toBe('ramp')
    expect(last[1]).toBe(0)
    expect(last[2]).toBeCloseTo(0.02, 12)
    expect((clip.sources[0] as unknown as FakeSource).stopped).toBe(0)
    vi.advanceTimersByTime(30)
    for (const s of clip.sources as unknown as FakeSource[]) expect(s.stopped).toBe(1)
    vi.useRealTimers()
  })
})

describe('payload mode selection', () => {
  it('today\'s payloads and espeak fallback payloads use the default path', () => {
    expect(personaPlaybackModeFor({}, PERSONA_VOICE_PROFILES)).toEqual({ kind: 'default' })
    expect(personaPlaybackModeFor({ persona: 'avatar', personaEngine: 'espeak' }, PERSONA_VOICE_PROFILES)).toEqual({ kind: 'default' })
    expect(personaPlaybackModeFor({ persona: 'ordis', personaEngine: 'kokoro' }, PERSONA_VOICE_PROFILES)).toEqual({ kind: 'default' })
    expect(personaPlaybackModeFor({ persona: 'avatar', personaEngine: 'kokoro' }, PERSONA_VOICE_PROFILES).kind).toBe('dsp')
    expect(personaPlaybackModeFor({ persona: 'moss-verdin', personaEngine: 'kokoro' }, PERSONA_VOICE_PROFILES).kind).toBe('raw')
  })
})

describe('main-side persona clip tags, payload and duration', () => {
  const clip = (vals: number[]): { sampleRate: number; pcm: Int16Array } => ({ sampleRate: 24000, pcm: Int16Array.from(vals) })

  it('untagged clips produce no payload fields and unchanged duration', () => {
    clearPersonaClipTagsForTests()
    const c = clip([1, 2, 3, 4])
    expect(personaTagForClip(c)).toBeNull()
    expect(personaVoicePayload(null)).toBeNull()
    expect(personaClipDurationMs(c, null)).toBe(personaClipDurationMs(c, null))
  })

  it('resolves single and joined clips; payload only for non-default persona', () => {
    clearPersonaClipTagsForTests()
    const a = clip([10, 11, 12])
    const b = clip([20, 21])
    tagPersonaClip(a, { persona: PERSONA_VOICE_PROFILES.avatar, engine: 'kokoro' })
    tagPersonaClip(b, { persona: PERSONA_VOICE_PROFILES.avatar, engine: 'kokoro' })
    expect(personaTagForClip(a)?.persona.id).toBe('avatar')
    const joined = concatPcm([a, b])
    const tag = personaTagForClip(joined)
    expect(tag?.persona.id).toBe('avatar')
    expect(personaVoicePayload(tag)).toEqual({ persona: 'avatar', personaEngine: 'kokoro' })
    expect(personaClipNeedsRenderer(tag)).toBe(true)
    const base = (5 / 24000) * 1000
    expect(personaClipDurationMs(joined, tag)).toBeCloseTo(base / 2 ** (-362 / 1200) + 12, 9)
  })

  it('espeak fallback persona clips keep today\'s routing and duration but carry personaEngine espeak', () => {
    clearPersonaClipTagsForTests()
    const c = clip([5, 6, 7])
    tagPersonaClip(c, { persona: PERSONA_VOICE_PROFILES['moss-verdin'], engine: 'espeak' })
    const tag = personaTagForClip(c)
    expect(personaClipNeedsRenderer(tag)).toBe(false)
    expect(personaClipDurationMs(c, tag)).toBe((3 / 24000) * 1000)
    expect(personaVoicePayload(tag)).toEqual({ persona: 'moss-verdin', personaEngine: 'espeak' })
  })

  it('default personas are never tagged', () => {
    clearPersonaClipTagsForTests()
    const c = clip([8, 9])
    tagPersonaClip(c, { persona: PERSONA_VOICE_PROFILES.ordis, engine: 'kokoro' })
    expect(personaTagForClip(c)).toBeNull()
  })
})
