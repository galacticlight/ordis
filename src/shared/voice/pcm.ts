/** 16 kHz mono float PCM helpers for the voice-in path. No I/O. */
export const VOICE_SAMPLE_RATE = 16_000
/** Hard cap on one push-to-talk hold (samples at 16 kHz). */
export const MAX_UTTERANCE_SAMPLES = VOICE_SAMPLE_RATE * 30

export function concatFloat32(chunks: readonly Float32Array[]): Float32Array {
  let total = 0
  for (const c of chunks) total += c.length
  const out = new Float32Array(total)
  let offset = 0
  for (const c of chunks) {
    out.set(c, offset)
    offset += c.length
  }
  return out
}

/**
 * Linear resampler with a box pre-filter when downsampling. Good enough for speech
 * into Whisper/Silero (both band-limit to 8 kHz); not an audiophile resampler.
 */
export function resampleLinear(input: Float32Array, fromRate: number, toRate: number): Float32Array {
  if (fromRate === toRate || input.length === 0) return input.slice()
  if (fromRate <= 0 || toRate <= 0) throw new Error('bad sample rate')
  let src = input
  if (fromRate > toRate) {
    const width = Math.max(1, Math.round(fromRate / toRate))
    if (width > 1) {
      src = new Float32Array(input.length)
      let acc = 0
      for (let i = 0; i < input.length; i++) {
        acc += input[i]!
        if (i >= width) acc -= input[i - width]!
        src[i] = acc / Math.min(i + 1, width)
      }
    }
  }
  const outLength = Math.max(1, Math.floor((src.length * toRate) / fromRate))
  const out = new Float32Array(outLength)
  const step = fromRate / toRate
  for (let i = 0; i < outLength; i++) {
    const pos = i * step
    const i0 = Math.floor(pos)
    const i1 = Math.min(i0 + 1, src.length - 1)
    const frac = pos - i0
    out[i] = src[i0]! * (1 - frac) + src[i1]! * frac
  }
  return out
}

export function samplesToMs(samples: number, sampleRate = VOICE_SAMPLE_RATE): number {
  return (samples / sampleRate) * 1000
}

export function msToSamples(ms: number, sampleRate = VOICE_SAMPLE_RATE): number {
  return Math.round((ms / 1000) * sampleRate)
}

/** Accept only a finite Float32Array chunk from IPC; anything else is dropped. */
export function sanitizeChunk(value: unknown, maxSamples = VOICE_SAMPLE_RATE): Float32Array | null {
  if (!(value instanceof Float32Array)) return null
  if (value.length === 0 || value.length > maxSamples) return null
  const out = new Float32Array(value.length)
  for (let i = 0; i < value.length; i++) {
    const v = value[i]!
    out[i] = Number.isFinite(v) ? Math.max(-1, Math.min(1, v)) : 0
  }
  return out
}
