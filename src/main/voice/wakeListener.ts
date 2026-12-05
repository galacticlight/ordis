import { sanitizeChunk, msToSamples } from '../../shared/voice/pcm'
import { EndpointDetector, type EndpointOptions } from '../../shared/voice/endpoint'
import { VAD_FRAME_SAMPLES, type VadModel } from '../../shared/voice/vad'
import { PcmRing, WakeTrigger, WakeWordStream, type WakeModels, type WakeTriggerOptions } from '../../shared/voice/wakeWord'
import type { CompanionStatus } from '../../shared/types'

/** The part of voiceIn the wake listener drives (the existing PTT pipeline). */
export interface PttPipeline {
  start: () => Promise<boolean>
  chunk: (value: unknown) => void
  end: () => Promise<unknown>
  cancel: () => void
  isCapturing: () => boolean
}

export interface WakeListenerDeps {
  /** effectiveWakeWord(...) evaluated now (release gate + voice-in + wake setting + models present). */
  enabled: () => boolean
  loadModels: () => Promise<(WakeModels & { release?: () => Promise<void> }) | null>
  /** A Silero session of its own for the streaming endpoint (the PTT one is reset per utterance). */
  loadEndpointVad: () => Promise<VadModel | null>
  ptt: PttPipeline
  /** Wake detected: stop speech (barge-in hook) and show listening. */
  onWake: () => void
  onStatus: (status: CompanionStatus) => void
  onUnavailable: () => void
  now?: () => number
  log?: (line: string) => void
  trigger?: Partial<WakeTriggerOptions>
  endpoint?: Partial<EndpointOptions>
  /** Audio before the detection handed to whisper (covers words that follow the phrase without a pause). */
  preRollMs?: number
  /** Max chunks waiting for inference before new audio is dropped (CPU starved). */
  maxBacklog?: number
}

export type WakeState = 'off' | 'loading' | 'armed' | 'command' | 'handoff' | 'unavailable'

export interface WakeListener {
  chunk: (value: unknown) => void
  /** Re-evaluate enabled(); releases the models (memory) when off. */
  sync: () => Promise<void>
  /** True once per wake-initiated turn (the transcript should have the wake phrase stripped). */
  takeWakeTurn: () => boolean
  readonly state: WakeState
  /** Settled when everything queued so far was processed (tests). */
  drain: () => Promise<void>
}

/**
 * Continuous wake-word listening. Audio is held in memory only: a pre-roll ring of a few hundred ms
 * plus the openWakeWord feature buffers; nothing is persisted, logged or sent. On detection the
 * existing push-to-talk pipeline takes over and a streaming Silero endpoint ends the utterance.
 */
export function createWakeListener(deps: WakeListenerDeps): WakeListener {
  const now = deps.now ?? (() => Date.now())
  const log = deps.log ?? ((line: string) => console.log(line))
  const preRoll = msToSamples(deps.preRollMs ?? 300)
  const maxBacklog = deps.maxBacklog ?? 24
  const ring = new PcmRing(Math.max(preRoll, 1))
  const trigger = new WakeTrigger(deps.trigger)
  let state: WakeState = 'off'
  let models: (WakeModels & { release?: () => Promise<void> }) | null = null
  let vad: VadModel | null = null
  let stream: WakeWordStream | null = null
  let endpoint: EndpointDetector | null = null
  let frame = new Float32Array(0)
  let wakeTurn = false
  let chain: Promise<void> = Promise.resolve()
  let backlog = 0
  let dropped = 0
  let generation = 0

  async function release(): Promise<void> {
    const m = models
    models = null
    stream = null
    vad = null
    ring.clear()
    await m?.release?.().catch(() => undefined)
  }

  async function ensureLoaded(): Promise<boolean> {
    if (state === 'armed' || state === 'command' || state === 'handoff') return true
    if (state === 'unavailable') return false
    state = 'loading'
    const gen = generation
    const [m, v] = await Promise.all([deps.loadModels().catch(() => null), deps.loadEndpointVad().catch(() => null)])
    if (gen !== generation) {
      await m?.release?.().catch(() => undefined)
      return false
    }
    if (!m || !v) {
      await m?.release?.().catch(() => undefined)
      state = 'unavailable'
      deps.onUnavailable()
      log('[wake] models missing or failed to load; wake word stays off')
      return false
    }
    models = m
    vad = v
    stream = new WakeWordStream(m)
    trigger.reset()
    state = 'armed'
    log('[wake] armed')
    return true
  }

  function backToArmed(): void {
    endpoint = null
    frame = new Float32Array(0)
    ring.clear()
    stream?.reset()
    if (state !== 'off' && state !== 'unavailable') state = 'armed'
  }

  async function beginCommand(): Promise<void> {
    if (deps.ptt.isCapturing()) return // a push-to-talk hold already owns the pipeline
    const started = await deps.ptt.start()
    if (!started) {
      log('[wake] detection ignored: voice-in pipeline refused to start')
      return
    }
    wakeTurn = true
    deps.onWake()
    const head = ring.latest(preRoll)
    if (head.length > 0) deps.ptt.chunk(head)
    vad!.reset()
    endpoint = new EndpointDetector(deps.endpoint)
    frame = new Float32Array(0)
    state = 'command'
    log('[wake] detected; listening for the command')
  }

  async function commandAudio(pcm: Float32Array): Promise<void> {
    deps.ptt.chunk(pcm)
    const joined = new Float32Array(frame.length + pcm.length)
    joined.set(frame, 0)
    joined.set(pcm, frame.length)
    let offset = 0
    for (; offset + VAD_FRAME_SAMPLES <= joined.length; offset += VAD_FRAME_SAMPLES) {
      const verdict = endpoint!.push(await vad!.prob(joined.slice(offset, offset + VAD_FRAME_SAMPLES)))
      if (verdict === 'continue') continue
      if (verdict === 'no-speech') {
        log('[wake] no command after the wake word; cancelled')
        wakeTurn = false
        deps.ptt.cancel()
        deps.onStatus('idle')
        backToArmed()
        return
      }
      state = 'handoff'
      log(`[wake] end of command (${verdict})`)
      void deps.ptt
        .end()
        .catch((error: unknown) => log(`[wake] hand-off fault: ${error instanceof Error ? error.message : String(error)}`))
        .finally(() => {
          if (state === 'handoff') backToArmed()
        })
      return
    }
    frame = joined.slice(offset)
  }

  async function process(pcm: Float32Array, gen: number): Promise<void> {
    if (gen !== generation || !deps.enabled()) return
    if (!(await ensureLoaded())) return
    if (gen !== generation) return
    if (state === 'handoff') return // a turn is being transcribed/answered; ignore audio
    if (state === 'command') {
      await commandAudio(pcm)
      return
    }
    if (state !== 'armed' || !stream) return
    if (deps.ptt.isCapturing()) return
    ring.push(pcm)
    const scores = await stream.push(pcm)
    for (const score of scores) {
      if (gen !== generation || state !== 'armed') return
      if (trigger.accept(score, now())) {
        log(`[wake] score ${score.toFixed(3)}`)
        await beginCommand()
        return
      }
    }
  }

  return {
    get state() {
      return state
    },
    chunk(value) {
      if (!deps.enabled() || state === 'unavailable') return
      const pcm = sanitizeChunk(value)
      if (!pcm) return
      if (backlog >= maxBacklog) {
        dropped += 1
        if (dropped === 1 || dropped % 100 === 0) log(`[wake] inference behind real time; dropped ${dropped} chunks`)
        return
      }
      backlog += 1
      const gen = generation
      chain = chain
        .then(() => process(pcm, gen))
        .catch((error: unknown) => {
          log(`[wake] fault: ${error instanceof Error ? error.message : String(error)}`)
          backToArmed()
        })
        .finally(() => {
          backlog -= 1
        })
    },
    async sync() {
      if (deps.enabled()) {
        if (state === 'unavailable' || state === 'off') state = 'off'
        return
      }
      generation += 1
      if (state === 'command') deps.ptt.cancel()
      wakeTurn = false
      state = 'off'
      backToArmed()
      state = 'off'
      await chain.catch(() => undefined)
      await release()
    },
    takeWakeTurn() {
      const was = wakeTurn
      wakeTurn = false
      return was
    },
    drain: () => chain.then(() => undefined)
  }
}
