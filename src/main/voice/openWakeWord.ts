import { existsSync } from 'node:fs'
import { join } from 'node:path'
import {
  EMBED_DIM,
  EMBED_WINDOW_FRAMES,
  MEL_BINS,
  WAKE_FEATURE_FRAMES,
  WAKE_MODEL_FILES,
  type WakeModelId,
  type WakeModels
} from '../../shared/voice/wakeWord'

/** openWakeWord v0.5.1 shared feature models (release assets melspectrogram.onnx, embedding_model.onnx). */
export const OWW_MELSPEC_FILE = 'melspectrogram.onnx'
export const OWW_EMBEDDING_FILE = 'embedding_model.onnx'
export const WAKE_DIR = 'wake'

type OrtTensor = { data: Float32Array; dims: readonly number[] }
type OrtSession = {
  inputNames: readonly string[]
  outputNames: readonly string[]
  run: (feeds: Record<string, OrtTensor>) => Promise<Record<string, OrtTensor>>
  release?: () => Promise<void>
}
type OrtModule = {
  Tensor: new (type: string, data: Float32Array, dims: number[]) => OrtTensor
  InferenceSession: { create: (path: string, opts?: Record<string, unknown>) => Promise<OrtSession> }
}

export interface WakeModelPaths {
  melspec: string
  embedding: string
  wake: string
}

/** Local-only lookup (env dir, packaged resources, userData, dev vendor). Never fetched at runtime. */
export function wakeModelDirs(resourcesPath?: string, userData?: string, cwd = process.cwd()): string[] {
  const dirs: string[] = []
  if (process.env.ORDIS_WAKE_DIR) dirs.push(process.env.ORDIS_WAKE_DIR)
  if (resourcesPath) dirs.push(join(resourcesPath, 'voice-in', WAKE_DIR))
  if (userData) dirs.push(join(userData, 'voice-in', WAKE_DIR))
  dirs.push(join(cwd, 'vendor', 'voice', 'voice-in', WAKE_DIR))
  return dirs
}

/** All three files must sit in one directory; otherwise null (wake word stays off, fail closed). */
export function findWakeModels(model: WakeModelId, resourcesPath?: string, userData?: string, cwd?: string): WakeModelPaths | null {
  for (const dir of wakeModelDirs(resourcesPath, userData, cwd)) {
    const paths = {
      melspec: join(dir, OWW_MELSPEC_FILE),
      embedding: join(dir, OWW_EMBEDDING_FILE),
      wake: join(dir, WAKE_MODEL_FILES[model])
    }
    if (existsSync(paths.melspec) && existsSync(paths.embedding) && existsSync(paths.wake)) return paths
  }
  return null
}

export interface LoadedWakeModels extends WakeModels {
  release: () => Promise<void>
}

/** Three small ONNX sessions on onnxruntime-node CPU, one thread each (shared M1 with the LLM). */
export async function createOpenWakeWordModels(paths: WakeModelPaths): Promise<LoadedWakeModels> {
  const ort = (await import('onnxruntime-node')) as unknown as OrtModule
  const opts = { intraOpNumThreads: 1, interOpNumThreads: 1, executionMode: 'sequential' }
  const mel = await ort.InferenceSession.create(paths.melspec, opts)
  const emb = await ort.InferenceSession.create(paths.embedding, opts)
  const wake = await ort.InferenceSession.create(paths.wake, opts)
  const first = (out: Record<string, OrtTensor>, s: OrtSession): Float32Array => out[s.outputNames[0]!]!.data
  return {
    melspec: async (samples) => {
      const out = await mel.run({ [mel.inputNames[0]!]: new ort.Tensor('float32', samples, [1, samples.length]) })
      const data = first(out, mel)
      return data.length % MEL_BINS === 0 ? data : data.subarray(0, data.length - (data.length % MEL_BINS))
    },
    embed: async (window) => {
      const out = await emb.run({
        [emb.inputNames[0]!]: new ort.Tensor('float32', window, [1, EMBED_WINDOW_FRAMES, MEL_BINS, 1])
      })
      return first(out, emb)
    },
    score: async (features) => {
      const out = await wake.run({
        [wake.inputNames[0]!]: new ort.Tensor('float32', features, [1, WAKE_FEATURE_FRAMES, EMBED_DIM])
      })
      return Number(first(out, wake)[0] ?? 0)
    },
    release: async () => {
      await Promise.all([mel.release?.(), emb.release?.(), wake.release?.()])
    }
  }
}
