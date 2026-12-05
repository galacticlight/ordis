import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { Embedder } from '../shared/memory/retrieval'

/** Default sentence-embedding model (proposal; not yet bundled — see docs/memory-v2.md). */
export const EMBED_MODEL_ID = 'Xenova/all-MiniLM-L6-v2'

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
export async function createLocalEmbedder(modelRoot: string, modelId = EMBED_MODEL_ID): Promise<Embedder | null> {
  const hf = await import('@huggingface/transformers')
  const env = hf.env as unknown as HfEnv
  env.allowRemoteModels = false
  env.allowLocalModels = true
  env.localModelPath = modelRoot.endsWith('/') ? modelRoot : `${modelRoot}/`
  if (!existsSync(join(modelRoot, modelId, 'tokenizer.json'))) return null
  const extractor = (await hf.pipeline('feature-extraction', modelId)) as unknown as Extractor
  return {
    async embed(texts) {
      env.allowRemoteModels = false
      const out = await extractor([...texts], { pooling: 'mean', normalize: true })
      return out.tolist()
    }
  }
}
