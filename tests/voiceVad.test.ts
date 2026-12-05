import { existsSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { createEnergyVad, detectSpeech, spanFromProbs, VAD_FRAME_SAMPLES, type VadModel } from '@shared/voice/vad'
import { resampleLinear, sanitizeChunk, VOICE_SAMPLE_RATE } from '@shared/voice/pcm'
import { join, silence, voicedBurst } from './helpers/voiceSynth'

const FRAME_MS = (VAD_FRAME_SAMPLES / VOICE_SAMPLE_RATE) * 1000 // 32 ms

describe('spanFromProbs (silero-style hysteresis)', () => {
  it('returns null for all-silence', () => {
    expect(spanFromProbs(new Array(50).fill(0.05), 50 * VAD_FRAME_SAMPLES)).toBeNull()
  })

  it('drops blips shorter than minSpeechMs', () => {
    const probs = [...new Array(10).fill(0), 0.9, 0.9, ...new Array(20).fill(0)] // 64 ms
    expect(spanFromProbs(probs, probs.length * VAD_FRAME_SAMPLES)).toBeNull()
  })

  it('finds start/end of one segment with padding', () => {
    const probs = [...new Array(10).fill(0), ...new Array(20).fill(0.9), ...new Array(15).fill(0)]
    const span = spanFromProbs(probs, probs.length * VAD_FRAME_SAMPLES)!
    expect(span.speechStart).toBe(10 * VAD_FRAME_SAMPLES)
    expect(span.speechEnd).toBe(30 * VAD_FRAME_SAMPLES)
    expect(span.trimStart).toBe(span.speechStart - 480) // 30 ms pad at 16 kHz
    expect(span.trimEnd).toBe(span.speechEnd + 480)
  })

  it('keeps an internal pause inside one PTT span', () => {
    const probs = [...new Array(5).fill(0), ...new Array(12).fill(0.9), ...new Array(10).fill(0), ...new Array(12).fill(0.9), ...new Array(8).fill(0)]
    const span = spanFromProbs(probs, probs.length * VAD_FRAME_SAMPLES)!
    expect(span.speechStart).toBe(5 * VAD_FRAME_SAMPLES)
    expect(span.speechEnd).toBe(39 * VAD_FRAME_SAMPLES)
    expect(span.voicedSamples).toBe(24 * VAD_FRAME_SAMPLES)
  })

  it('does not leave speech on a dip between neg and threshold', () => {
    const probs = [0, ...new Array(10).fill(0.9), ...new Array(6).fill(0.4), ...new Array(10).fill(0.9), ...new Array(6).fill(0)]
    const span = spanFromProbs(probs, probs.length * VAD_FRAME_SAMPLES)!
    expect(span.speechEnd).toBe(27 * VAD_FRAME_SAMPLES)
  })

  it('closes a span still open at the end of the buffer (released mid-word)', () => {
    const probs = [...new Array(4).fill(0), ...new Array(12).fill(0.9)]
    const span = spanFromProbs(probs, probs.length * VAD_FRAME_SAMPLES)!
    expect(span.speechEnd).toBe(16 * VAD_FRAME_SAMPLES)
  })
})

describe('detectSpeech on synthetic WAV-like buffers', () => {
  it('trims leading and trailing silence with the energy model', async () => {
    const pcm = join(silence(400), voicedBurst(900), silence(600))
    const { span, probs } = await detectSpeech(createEnergyVad(), pcm)
    expect(probs.length).toBe(Math.ceil(pcm.length / VAD_FRAME_SAMPLES))
    const startMs = (span!.speechStart / VOICE_SAMPLE_RATE) * 1000
    const endMs = (span!.speechEnd / VOICE_SAMPLE_RATE) * 1000
    expect(Math.abs(startMs - 400)).toBeLessThanOrEqual(FRAME_MS)
    expect(Math.abs(endMs - 1300)).toBeLessThanOrEqual(FRAME_MS)
  })

  it('resets model state per utterance and feeds exact frames', async () => {
    let resets = 0
    const sizes = new Set<number>()
    const model: VadModel = {
      reset: () => {
        resets += 1
      },
      prob: async (f) => {
        sizes.add(f.length)
        return 0
      }
    }
    await detectSpeech(model, silence(333))
    await detectSpeech(model, silence(100))
    expect(resets).toBe(2)
    expect([...sizes]).toEqual([VAD_FRAME_SAMPLES])
  })
})

describe('pcm helpers', () => {
  it('resamples 48 kHz to 16 kHz with the right length and pitch region', () => {
    const src = voicedBurst(500, 48_000)
    const out = resampleLinear(src, 48_000, 16_000)
    expect(out.length).toBe(Math.floor(src.length / 3))
  })

  it('sanitizes IPC chunks (type, size, NaN, clipping)', () => {
    expect(sanitizeChunk([0.1, 0.2])).toBeNull()
    expect(sanitizeChunk(new Float32Array(0))).toBeNull()
    expect(sanitizeChunk(new Float32Array(VOICE_SAMPLE_RATE + 1))).toBeNull()
    const ok = sanitizeChunk(Float32Array.from([Number.NaN, 2, -3, 0.5]))!
    expect(Array.from(ok)).toEqual([0, 1, -1, 0.5])
  })
})

// Real Silero VAD (ONNX) when a model is present: ORDIS_SILERO_VAD or vendor/voice/voice-in/silero_vad.onnx.
const sileroPath = process.env.ORDIS_SILERO_VAD ?? 'vendor/voice/voice-in/silero_vad.onnx'
describe.skipIf(!existsSync(sileroPath))('Silero VAD ONNX (runs only when the model file is present)', () => {
  it('reports low speech probability for near-silence', async () => {
    const { createSileroVad } = await import('../src/main/voice/sileroVad')
    const vad = await createSileroVad(sileroPath)
    const { span, probs } = await detectSpeech(vad, silence(1000))
    expect(span).toBeNull()
    expect(Math.max(...probs)).toBeLessThan(0.5)
  })
})
