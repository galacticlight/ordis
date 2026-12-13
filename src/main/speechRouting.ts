/**
 * Speech playback routing for the main process, kept free of Electron so it is unit-testable.
 *
 * - With the Cephalon voice effect on (default), clips play in the renderer's WebAudio graph and main
 *   tracks them with a duration timer. With it off, the native player (afplay) is used exactly as before
 *   and the slip flutter is never applied.
 * - Barge-in always tells the renderer to stop when the renderer may be playing, even if main's timer
 *   already fired (renderer audio can lag the timer, e.g. while the AudioContext resumes).
 */
import { applySlipGlitch } from '../shared/audio/cephalonVoice'
import type { PlayHandle, SpeechPcm } from '../shared/voice/speechQueue'

export const VOICE_STOP_CHANNEL = 'ordis:voice-stop'

export function clipDurationMs(clip: SpeechPcm): number {
  return clip.sampleRate > 0 ? (clip.pcm.length / clip.sampleRate) * 1000 : 0
}

export interface TimedPlaybackDeps {
  /** Sends ordis:voice-stop to the overlay. */
  sendStop: () => void
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (timer: unknown) => void
}

/** Duration-based handle so the queue does not wait on an IPC round-trip between sentences. */
export function startRendererTimedPlayback(clip: SpeechPcm, deps: TimedPlaybackDeps): PlayHandle {
  const setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms))
  const clearTimer = deps.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>))
  const ms = clipDurationMs(clip)
  let settled = false
  let resolveDone = (): void => undefined
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve
  })
  let timer: unknown = null
  const finish = (): void => {
    if (settled) return
    settled = true
    clearTimer(timer)
    resolveDone()
  }
  timer = setTimer(finish, Math.max(0, ms))
  return {
    done,
    stop: () => {
      deps.sendStop()
      finish()
    }
  }
}

/** Synthesis hook: the slip flutter exists only on the Cephalon (renderer) path. */
export function applyVoiceEffect(clip: SpeechPcm, sentence: string, effectOn: boolean, intensity: unknown): SpeechPcm {
  if (!effectOn) return clip
  return { sampleRate: clip.sampleRate, pcm: applySlipGlitch(clip.pcm, clip.sampleRate, sentence, intensity) }
}

export interface PlayRouteDeps {
  effectOn: boolean
  startRenderer: (clip: SpeechPcm) => PlayHandle
  /** Returns null when no native player exists; the renderer then plays the clip dry. */
  startNative: (clip: SpeechPcm) => PlayHandle | null
}

export function routePlayback(clip: SpeechPcm, deps: PlayRouteDeps): PlayHandle | null {
  if (deps.effectOn) return deps.startRenderer(clip)
  return deps.startNative(clip)
}

/** speakers:true tells the overlay that main's native player already plays this clip (no double play). */
export function overlaySpeakersFlag(nativeStarted: boolean, effectOn: boolean): boolean {
  return nativeStarted && !effectOn
}

/** Barge-in: drop the queue, then stop any renderer audio that main's own handles no longer cover. */
export function cancelSpeechAndRenderer(queue: { cancel: () => void }, stopper: VoiceStopper): void {
  queue.cancel()
  stopper.afterCancel()
}

export class VoiceStopper {
  private rendererMayBePlaying = false

  constructor(
    private readonly deps: { effectOn: () => boolean; sendStop: () => void }
  ) {}

  /** Call for every clip handed to the overlay; speakers=false means the renderer plays it. */
  noteClip(speakers: boolean): void {
    if (!speakers) this.rendererMayBePlaying = true
  }

  /** Call after SpeechQueue.cancel(): the queue only stops a handle that is still current. */
  afterCancel(): void {
    if (!this.deps.effectOn() && !this.rendererMayBePlaying) return
    this.rendererMayBePlaying = false
    this.deps.sendStop()
  }
}
