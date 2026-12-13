import { createHash } from 'node:crypto'
import { writeFileAtomic } from './atomicWrite'
import { readOrQuarantineChecked } from './quarantineCorrupt'
import { ensurePrivateFileAndSidecars } from './privateFile'
import type { Embedder } from '../shared/memory/retrieval'

/**
 * Item vector cache (G9). One local JSON file next to memory.json. Each entry is keyed by
 * sha256(modelId, revision, dtype, text), so a model, revision or dtype change, or any text edit,
 * simply misses; entries for texts no longer in memory are pruned on every sync.
 */
export interface ModelSignature {
  modelId: string
  revision: string
  dtype: string
}

export interface VectorCache {
  version: 1
  vectors: Record<string, number[]>
}

export const VECTOR_CACHE_MODE = 0o600

export function emptyVectorCache(): VectorCache {
  return { version: 1, vectors: {} }
}

export function vectorKey(sig: ModelSignature, text: string): string {
  return createHash('sha256').update([sig.modelId, sig.revision, sig.dtype, text].join('\0')).digest('hex')
}

export function parseVectorCache(raw: string): VectorCache {
  const data = JSON.parse(raw) as { version?: unknown; vectors?: unknown }
  if (data.version !== 1 || !data.vectors || typeof data.vectors !== 'object' || Array.isArray(data.vectors)) {
    throw new Error('vector cache: unexpected shape')
  }
  const vectors: Record<string, number[]> = {}
  for (const [k, v] of Object.entries(data.vectors as Record<string, unknown>)) {
    if (Array.isArray(v) && v.every((x) => typeof x === 'number' && Number.isFinite(x))) vectors[k] = v as number[]
  }
  return { version: 1, vectors }
}

let degraded = false

/**
 * True when memory-vectors.json was corrupt and could neither be renamed nor copied aside. While true,
 * saveVectorCache skips writes, so the corrupt file is never overwritten. The cache is derived data;
 * retrieval recomputes vectors in RAM.
 */
export function vectorCacheDegraded(): boolean {
  return degraded
}

export function loadVectorCache(file: string, now = Date.now()): VectorCache {
  const { value: cache, unpreserved } = readOrQuarantineChecked(file, parseVectorCache, emptyVectorCache(), now)
  degraded = unpreserved
  ensurePrivateFileAndSidecars(file)
  return cache
}

export function saveVectorCache(file: string, cache: VectorCache): void {
  if (degraded) return
  writeFileAtomic(file, JSON.stringify(cache), VECTOR_CACHE_MODE)
}

/** Embed texts that are missing, drop entries for texts that are gone. Returns the new cache and counts. */
export async function syncVectorCache(
  cache: VectorCache,
  texts: readonly string[],
  embedder: Embedder,
  sig: ModelSignature
): Promise<{ cache: VectorCache; embedded: number; pruned: number }> {
  const wanted = new Map(texts.map((t) => [vectorKey(sig, t), t]))
  const missing = [...wanted].filter(([k]) => !cache.vectors[k])
  const fresh = missing.length > 0 ? await embedder.embed(missing.map(([, t]) => t)) : []
  const vectors: Record<string, number[]> = {}
  for (const [k] of wanted) if (cache.vectors[k]) vectors[k] = cache.vectors[k]
  missing.forEach(([k], i) => {
    vectors[k] = fresh[i]
  })
  const pruned = Object.keys(cache.vectors).filter((k) => !wanted.has(k)).length
  return { cache: { version: 1, vectors }, embedded: missing.length, pruned }
}

/** Embedder that answers from the cache and only computes misses (e.g. the query). */
export function cachedEmbedder(cache: VectorCache, embedder: Embedder, sig: ModelSignature): Embedder {
  return {
    async embed(texts) {
      const keys = texts.map((t) => vectorKey(sig, t))
      const missIdx = keys.flatMap((k, i) => (cache.vectors[k] ? [] : [i]))
      const fresh = missIdx.length > 0 ? await embedder.embed(missIdx.map((i) => texts[i])) : []
      const out = keys.map((k) => cache.vectors[k])
      missIdx.forEach((i, j) => {
        out[i] = fresh[j]
      })
      return out
    }
  }
}
