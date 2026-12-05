import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { VAD_FRAME_SAMPLES, type VadModel } from '../../shared/voice/vad'
import { VOICE_SAMPLE_RATE } from '../../shared/voice/pcm'

/** Silero v5 at 16 kHz prepends the previous 64 samples as context (snakers4/silero-vad utils_vad.py). */
export const SILERO_CONTEXT_SAMPLES = 64
export const SILERO_MODEL_FILE = 'silero_vad.onnx'

type OrtTensor = { data: Float32Array | BigInt64Array; dims: readonly number[] }
type OrtSession = {
  run: (feeds: Record<string, OrtTensor>) => Promise<Record<string, OrtTensor>>
}
type OrtModule = {
  Tensor: new (type: string, data: Float32Array | BigInt64Array, dims: number[]) => OrtTensor
  InferenceSession: { create: (path: string, opts?: Record<string, unknown>) => Promise<OrtSession> }
}

/** Local-only lookup: a missing model leaves voice-in unavailable (never fetched at runtime). */
export function sileroModelCandidates(resourcesPath?: string, userData?: string, cwd = process.cwd()): string[] {
  const list: string[] = []
  if (process.env.ORDIS_SILERO_VAD) list.push(process.env.ORDIS_SILERO_VAD)
  if (resourcesPath) list.push(join(resourcesPath, 'voice-in', SILERO_MODEL_FILE))
  if (userData) list.push(join(userData, 'voice-in', SILERO_MODEL_FILE))
  list.push(join(cwd, 'vendor', 'voice', 'voice-in', SILERO_MODEL_FILE))
  return list
}

export function findSileroModel(resourcesPath?: string, userData?: string): string | null {
  return sileroModelCandidates(resourcesPath, userData).find((p) => existsSync(p)) ?? null
}

export async function createSileroVad(modelPath: string): Promise<VadModel> {
  const ort = (await import('onnxruntime-node')) as unknown as OrtModule
  const session = await ort.InferenceSession.create(modelPath, {
    intraOpNumThreads: 1,
    interOpNumThreads: 1,
    executionMode: 'sequential'
  })
  const sr = new ort.Tensor('int64', BigInt64Array.from([BigInt(VOICE_SAMPLE_RATE)]), [])
  let state = new Float32Array(2 * 1 * 128)
  let context = new Float32Array(SILERO_CONTEXT_SAMPLES)
  const input = new Float32Array(SILERO_CONTEXT_SAMPLES + VAD_FRAME_SAMPLES)
  return {
    reset: () => {
      state = new Float32Array(2 * 1 * 128)
      context = new Float32Array(SILERO_CONTEXT_SAMPLES)
    },
    prob: async (frame) => {
      if (frame.length !== VAD_FRAME_SAMPLES) throw new Error(`silero frame must be ${VAD_FRAME_SAMPLES} samples`)
      input.set(context, 0)
      input.set(frame, SILERO_CONTEXT_SAMPLES)
      const out = await session.run({
        input: new ort.Tensor('float32', input.slice(), [1, input.length]),
        state: new ort.Tensor('float32', state, [2, 1, 128]),
        sr
      })
      state = Float32Array.from(out.stateN!.data as Float32Array)
      context = frame.slice(frame.length - SILERO_CONTEXT_SAMPLES)
      return Number((out.output!.data as Float32Array)[0] ?? 0)
    }
  }
}
