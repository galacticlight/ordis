import { VOICE_SAMPLE_RATE } from '@shared/voice/pcm'

/** Speech-like test signal: amplitude-modulated harmonic tone (not real speech). */
export function voicedBurst(ms: number, sampleRate = VOICE_SAMPLE_RATE, amp = 0.3): Float32Array {
  const n = Math.round((ms / 1000) * sampleRate)
  const out = new Float32Array(n)
  for (let i = 0; i < n; i++) {
    const t = i / sampleRate
    const env = 0.6 + 0.4 * Math.sin(2 * Math.PI * 4 * t)
    out[i] = amp * env * (Math.sin(2 * Math.PI * 140 * t) + 0.5 * Math.sin(2 * Math.PI * 280 * t) + 0.25 * Math.sin(2 * Math.PI * 1100 * t)) / 1.75
  }
  return out
}

export function silence(ms: number, sampleRate = VOICE_SAMPLE_RATE, noise = 0.0005): Float32Array {
  const n = Math.round((ms / 1000) * sampleRate)
  const out = new Float32Array(n)
  let seed = 12345
  for (let i = 0; i < n; i++) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff
    out[i] = ((seed / 0x7fffffff) * 2 - 1) * noise
  }
  return out
}

export function join(...parts: Float32Array[]): Float32Array {
  const total = parts.reduce((n, p) => n + p.length, 0)
  const out = new Float32Array(total)
  let o = 0
  for (const p of parts) {
    out.set(p, o)
    o += p.length
  }
  return out
}
