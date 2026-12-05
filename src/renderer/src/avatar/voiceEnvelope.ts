/**
 * Playback-timed voice RMS envelope for the avatar.
 *
 * Main sends one `ordis:voice` payload per speech-queue batch when that batch starts playing
 * (src/main/index.ts onPlay). A batch can be several joined sentences and several seconds long,
 * so a single whole-clip RMS (the pre-fix behaviour) is one blip that decays in well under a
 * second. This module slices each clip into short RMS frames and schedules them on the
 * renderer clock so the avatar follows the voice for the whole clip, independent of the
 * companion status (main flips status back to 'idle' as soon as speech is queued, before
 * synthesis and playback finish).
 *
 * Pure: no DOM, no Web Audio, no IPC. Times are milliseconds on any monotonic clock.
 */

/** Frame length of the RMS envelope (~30 Hz, matching the idle paint rate). */
export const VOICE_ENVELOPE_FRAME_MS = 33
/** Hard cap on scheduled audio so a runaway queue cannot grow the envelope without bound. */
export const VOICE_ENVELOPE_MAX_QUEUED_MS = 120_000

export function pcm16leToFloat32(pcm: Uint8Array): Float32Array {
  const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength)
  const count = Math.floor(pcm.byteLength / 2)
  const out = new Float32Array(count)
  for (let i = 0; i < count; i++) {
    out[i] = view.getInt16(i * 2, true) / 32768
  }
  return out
}

export function sampleRms(samples: Float32Array, from = 0, to = samples.length): number {
  const start = Math.max(0, from)
  const end = Math.min(samples.length, to)
  const n = end - start
  if (n <= 0) return 0
  let acc = 0
  for (let i = start; i < end; i += 1) {
    const v = samples[i] ?? 0
    acc += v * v
  }
  return Math.sqrt(acc / n)
}

/** RMS per fixed-length frame. */
export function rmsFrames(samples: Float32Array, sampleRate: number, frameMs = VOICE_ENVELOPE_FRAME_MS): Float32Array {
  if (sampleRate < 1 || samples.length === 0) return new Float32Array(0)
  const frameLen = Math.max(1, Math.round((sampleRate * frameMs) / 1000))
  const count = Math.ceil(samples.length / frameLen)
  const out = new Float32Array(count)
  for (let f = 0; f < count; f += 1) {
    out[f] = sampleRms(samples, f * frameLen, (f + 1) * frameLen)
  }
  return out
}

type ScheduledClip = { startMs: number; endMs: number; frameMs: number; frames: Float32Array }

export type VoiceSample = {
  /** Raw RMS (0..1) of the frame playing now; 0 between or after clips. */
  rms: number
  /** True while scheduled voice audio is playing. */
  active: boolean
}

export class VoiceEnvelope {
  private clips: ScheduledClip[] = []
  private endMs = Number.NEGATIVE_INFINITY

  /**
   * Schedule a clip. Clips play back to back (the main speech queue and the renderer fallback
   * queue are both sequential), so a clip that arrives while an earlier one is still playing
   * starts when that one ends.
   */
  push(samples: Float32Array, sampleRate: number, nowMs: number): void {
    const frames = rmsFrames(samples, sampleRate)
    if (frames.length === 0) return
    const durationMs = (samples.length / sampleRate) * 1000
    const startMs = Math.max(nowMs, this.endMs)
    if (startMs - nowMs > VOICE_ENVELOPE_MAX_QUEUED_MS) return
    const clip = { startMs, endMs: startMs + durationMs, frameMs: durationMs / frames.length, frames }
    this.clips.push(clip)
    this.endMs = clip.endMs
  }

  sample(nowMs: number): VoiceSample {
    while (this.clips.length > 0 && (this.clips[0]?.endMs ?? 0) <= nowMs) this.clips.shift()
    const clip = this.clips[0]
    if (!clip || nowMs < clip.startMs) return { rms: 0, active: false }
    const idx = Math.min(clip.frames.length - 1, Math.max(0, Math.floor((nowMs - clip.startMs) / clip.frameMs)))
    return { rms: clip.frames[idx] ?? 0, active: true }
  }

  /** Drop everything scheduled (new turn / barge-in: main cancelled its speech queue). */
  clear(): void {
    this.clips = []
    this.endMs = Number.NEGATIVE_INFINITY
  }

  /** Milliseconds of voice still scheduled after nowMs. */
  remainingMs(nowMs: number): number {
    return Math.max(0, this.endMs - nowMs)
  }
}

/**
 * Whether a companion status should drop the scheduled voice envelope.
 * 'idle' must not: main sends it right after queueing speech, before playback starts
 * (src/main/index.ts). Only a new turn ('thinking') or push-to-talk ('listening') means
 * the speech queue was cancelled. cancelSpeech() itself sends nothing to the renderer.
 */
export function clearsScheduledVoice(status: string): boolean {
  return status === 'thinking' || status === 'listening'
}
