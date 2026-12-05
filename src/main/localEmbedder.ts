import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { Embedder } from '../shared/memory/retrieval'

/** Default sentence-embedding model (Apache-2.0; not bundled yet — see docs/memory-v2.md). */
export const EMBED_MODEL_ID = 'Xenova/all-MiniLM-L6-v2'
/** Hub revision the eval copy was fetched at (part of the vector-cache key). */
export const EMBED_REVISION = '751bff37182d3f1213fa05d7196b954e230abad9'
/**
 * fp32 = onnx/model.onnx (90,387,606 bytes at revision 751bff3); q8 = onnx/model_quantized.onnx
 * (22,972,370 bytes). Default fp32: on the x86 eval box, q8 returned different (sometimes garbage,
 * cosine < 0.2) vectors for the same text across calls, under Node 24 and Node 20; fp32 repeated
 * exactly. q8 on the M1 is untested.
 */
export const EMBED_DTYPE: 'q8' | 'fp32' = 'fp32'
const ONNX_FILE: Record<string, string> = { q8: 'model_quantized.onnx', fp32: 'model.onnx' }

interface HfEnv {
  allowRemoteModels: boolean
  allowLocalModels: boolean
  localModelPath: string
}

type Extractor = (texts: string[], opts: { pooling: 'mean'; normalize: boolean }) => Promise<{ tolist(): number[][] }>

/**
 * Build an embedder that can only read model files from `modelRoot` on disk.
 * Remote model download is switched off before the pipeline is created, so a missing model fails
 * closed (throws) instead of fetching from the Hub. Returns null when the files are absent.
 */
export async function createLocalEmbedder(
  modelRoot: string,
  modelId = EMBED_MODEL_ID,
  dtype: 'q8' | 'fp32' = EMBED_DTYPE
): Promise<Embedder | null> {
  const hf = await import('@huggingface/transformers')
  const env = hf.env as unknown as HfEnv
  env.allowRemoteModels = false
  env.allowLocalModels = true
  env.localModelPath = modelRoot.endsWith('/') ? modelRoot : `${modelRoot}/`
  if (!existsSync(join(modelRoot, modelId, 'tokenizer.json'))) return null
  if (!existsSync(join(modelRoot, modelId, 'onnx', ONNX_FILE[dtype]))) return null
  const extractor = (await hf.pipeline('feature-extraction', modelId, { dtype } as never)) as unknown as Extractor
  return {
    async embed(texts) {
      env.allowRemoteModels = false
      // One text per call so a vector never depends on what else was padded into the batch.
      const vectors: number[][] = []
      for (const text of texts) {
        const out = await extractor([text], { pooling: 'mean', normalize: true })
        vectors.push(out.tolist()[0])
      }
      return vectors
    }
  }
}
