import { msToSamples, VOICE_SAMPLE_RATE } from './pcm'

/** Silero VAD frame at 16 kHz (snakers4/silero-vad utils_vad.py: num_samples = 512). */
export const VAD_FRAME_SAMPLES = 512

/** A frame-level speech probability model (Silero in production, mocks in tests). */
export interface VadModel {
  reset(): void
  /** Speech probability in [0,1] for exactly VAD_FRAME_SAMPLES samples at 16 kHz. */
  prob(frame: Float32Array): Promise<number>
}

/** Defaults mirror silero-vad get_speech_timestamps (threshold 0.5, neg = threshold - 0.15, pad 30 ms). */
export interface VadOptions {
  threshold: number
  negThreshold: number
  minSpeechMs: number
  minSilenceMs: number
  speechPadMs: number
}

export const DEFAULT_VAD_OPTIONS: VadOptions = {
  threshold: 0.5,
  negThreshold: 0.35,
  minSpeechMs: 250,
  minSilenceMs: 100,
  speechPadMs: 30
}

export interface SpeechSpan {
  /** First speech sample, unpadded. */
  speechStart: number
  /** One past the last speech sample, unpadded. This is "end of speech". */
  speechEnd: number
  /** Padded trim window. */
  trimStart: number
  trimEnd: number
  /** Total voiced samples across all segments. */
  voicedSamples: number
}

/**
 * Turn per-frame probabilities into one PTT span: from the start of the first speech
 * segment to the end of the last one (push-to-talk keeps internal pauses).
 * Hysteresis follows silero: enter at >= threshold, leave after minSilenceMs below negThreshold.
 */
export function spanFromProbs(
  probs: readonly number[],
  totalSamples: number,
  opts: VadOptions = DEFAULT_VAD_OPTIONS,
  frame = VAD_FRAME_SAMPLES,
  sampleRate = VOICE_SAMPLE_RATE
): SpeechSpan | null {
  const minSilence = msToSamples(opts.minSilenceMs, sampleRate)
  const minSpeech = msToSamples(opts.minSpeechMs, sampleRate)
  const pad = msToSamples(opts.speechPadMs, sampleRate)
  const segments: Array<[number, number]> = []
  let triggered = false
  let segStart = 0
  let silenceStart: number | null = null
  for (let i = 0; i < probs.length; i++) {
    const p = probs[i]!
    const at = i * frame
    if (!triggered) {
      if (p >= opts.threshold) {
        triggered = true
        segStart = at
        silenceStart = null
      }
      continue
    }
    if (p >= opts.threshold) {
      silenceStart = null
      continue
    }
    if (p < opts.negThreshold) {
      if (silenceStart === null) silenceStart = at
      if (at + frame - silenceStart >= minSilence) {
        segments.push([segStart, silenceStart])
        triggered = false
        silenceStart = null
      }
    }
  }
  if (triggered) segments.push([segStart, silenceStart ?? Math.min(probs.length * frame, totalSamples)])
  const kept = segments.filter(([s, e]) => e - s >= minSpeech)
  if (kept.length === 0) return null
  const speechStart = kept[0]![0]
  const speechEnd = Math.min(kept[kept.length - 1]![1], totalSamples)
  const voiced = kept.reduce((n, [s, e]) => n + (e - s), 0)
  return {
    speechStart,
    speechEnd,
    trimStart: Math.max(0, speechStart - pad),
    trimEnd: Math.min(totalSamples, speechEnd + pad),
    voicedSamples: voiced
  }
}

export interface VadRun {
  span: SpeechSpan | null
  probs: number[]
}

/** Run a VadModel over a whole 16 kHz buffer (last partial frame zero-padded). */
export async function detectSpeech(
  model: VadModel,
  pcm: Float32Array,
  opts: VadOptions = DEFAULT_VAD_OPTIONS
): Promise<VadRun> {
  model.reset()
  const probs: number[] = []
  for (let offset = 0; offset < pcm.length; offset += VAD_FRAME_SAMPLES) {
    let frame = pcm.subarray(offset, offset + VAD_FRAME_SAMPLES)
    if (frame.length < VAD_FRAME_SAMPLES) {
      const padded = new Float32Array(VAD_FRAME_SAMPLES)
      padded.set(frame)
      frame = padded
    }
    probs.push(await model.prob(frame))
  }
  return { span: spanFromProbs(probs, pcm.length, opts), probs }
}

/**
 * Cheap energy VAD with the same interface. Used only in tests and as the harness
 * "--vad energy" baseline; production uses Silero.
 */
export function createEnergyVad(dbfsThreshold = -40): VadModel {
  return {
    reset: () => undefined,
    prob: async (frame) => {
      let acc = 0
      for (let i = 0; i < frame.length; i++) acc += frame[i]! * frame[i]!
      const rms = Math.sqrt(acc / Math.max(1, frame.length))
      const db = 20 * Math.log10(rms + 1e-9)
      return db >= dbfsThreshold ? 0.9 : 0.05
    }
  }
}
