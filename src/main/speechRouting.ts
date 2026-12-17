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

export interface SpeechGateInput {
  /** Sticky once the Operator has woken Ordis (voiceGate.ts). */
  voiceUnlocked: boolean
  voiceOutEnabled: boolean
  ttsAvailable: boolean
}

export type SpeechGateResult =
  | { allowed: true }
  | { allowed: false; reason: 'voice-gated' | 'voice-out-disabled' | 'tts-unavailable' }

/**
 * Pure speech playback gate (Item 5): once the Operator has unlocked voiceGate, speech is allowed
 * regardless of whether the overlay is currently interactive or click-through.
 */
export function speechGateDecision(input: SpeechGateInput): SpeechGateResult {
  if (!input.voiceUnlocked) return { allowed: false, reason: 'voice-gated' }
  if (!input.voiceOutEnabled) return { allowed: false, reason: 'voice-out-disabled' }
  if (!input.ttsAvailable) return { allowed: false, reason: 'tts-unavailable' }
  return { allowed: true }
}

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

// ---------------------------------------------------------------------------------------------
// Per-persona playback routing (XDE-18 voice lane). Everything below is inert unless a clip was
// synthesized for a non-default persona (Avatar / Moss Verdin).
// ---------------------------------------------------------------------------------------------
import {
  isNonDefaultPersonaVoice,
  personaDurationFactor,
  type PersonaVoicePayload,
  type PersonaVoiceProfile
} from '../shared/audio/personaVoice'

export interface PersonaClipTag {
  persona: PersonaVoiceProfile
  engine: 'kokoro' | 'espeak'
}

/**
 * Persona tags keyed by the clip's PCM array. SpeechQueue hands the same clip object to play() and
 * onPlay() when a sentence plays alone, but builds a NEW object (concatPcm) when ready sentences are
 * joined (speechQueue.ts concatPcm / runPlayer). Joined buffers are resolved by matching their
 * samples against the registered parts in registration order.
 */
const personaClipTags = new WeakMap<Int16Array, PersonaClipTag>()
let personaClipLog: Array<{ pcm: Int16Array; tag: PersonaClipTag }> = []
const PERSONA_CLIP_LOG_MAX = 32

/** Register the persona a synthesized clip was made for. No-op for default/null personas. */
export function tagPersonaClip(clip: SpeechPcm, tag: PersonaClipTag | null): void {
  if (!tag || !isNonDefaultPersonaVoice(tag.persona)) return
  personaClipTags.set(clip.pcm, tag)
  personaClipLog.push({ pcm: clip.pcm, tag })
  if (personaClipLog.length > PERSONA_CLIP_LOG_MAX) personaClipLog = personaClipLog.slice(-PERSONA_CLIP_LOG_MAX)
}

function sameSamples(haystack: Int16Array, offset: number, needle: Int16Array): boolean {
  if (offset + needle.length > haystack.length) return false
  for (let i = 0; i < needle.length; i++) if (haystack[offset + i] !== needle[i]) return false
  return true
}

/** Tag of a clip about to play (single or joined), or null for today's clips. */
export function personaTagForClip(clip: SpeechPcm): PersonaClipTag | null {
  const direct = personaClipTags.get(clip.pcm)
  if (direct) return direct
  if (personaClipLog.length === 0) return null
  // Joined buffer: find a consecutive run of registered parts whose samples tile the buffer.
  for (let start = 0; start < personaClipLog.length; start++) {
    let offset = 0
    const tags: PersonaClipTag[] = []
    for (let i = start; i < personaClipLog.length && offset < clip.pcm.length; i++) {
      const part = personaClipLog[i]!
      if (!sameSamples(clip.pcm, offset, part.pcm)) break
      offset += part.pcm.length
      tags.push(part.tag)
    }
    if (offset === clip.pcm.length && tags.length > 1) {
      // Mixed personas inside one joined buffer should not happen (persona is captured per job and a
      // switch mid-reply is rare); if it does, use the first part's persona.
      return tags[0]!
    }
  }
  return null
}

export function clearPersonaClipTagsForTests(): void {
  personaClipLog = []
}

/** A persona clip that needs the renderer: Kokoro output of Avatar (detune/DSP) or Moss Verdin (raw). */
export function personaClipNeedsRenderer(tag: PersonaClipTag | null): boolean {
  return Boolean(tag && tag.engine === 'kokoro' && isNonDefaultPersonaVoice(tag.persona))
}

/** Cephalon slip glitch applies as today unless this is a non-default persona's Kokoro clip. */
export function personaClipUsesCephalon(tag: PersonaClipTag | null): boolean {
  return !personaClipNeedsRenderer(tag)
}

/** Payload fields for 'ordis:voice': null (no new keys) unless the clip belongs to a non-default persona. */
export function personaVoicePayload(tag: PersonaClipTag | null): PersonaVoicePayload {
  if (!tag || !isNonDefaultPersonaVoice(tag.persona)) return null
  return { persona: tag.persona.id as 'avatar' | 'moss-verdin', personaEngine: tag.engine }
}

/** Main-side timed playback length: buffer duration scaled by the detune rate, plus layer delay. */
export function personaClipDurationMs(clip: SpeechPcm, tag: PersonaClipTag | null): number {
  const base = clipDurationMs(clip)
  if (!personaClipNeedsRenderer(tag)) return base
  const { factor, extraMs } = personaDurationFactor(tag!.persona)
  return base * factor + extraMs
}

export interface PersonaTimedPlaybackDeps extends TimedPlaybackDeps {
  durationMs?: number
}

/** Like startRendererTimedPlayback, with an explicit duration (persona detune scaling). */
export function startRendererTimedPlaybackFor(clip: SpeechPcm, deps: PersonaTimedPlaybackDeps): PlayHandle {
  if (deps.durationMs === undefined) return startRendererTimedPlayback(clip, deps)
  const setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms))
  const clearTimer = deps.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>))
  const ms = deps.durationMs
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
