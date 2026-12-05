import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Embedder } from '@shared/memory/retrieval'
import {
  cachedEmbedder,
  emptyVectorCache,
  loadVectorCache,
  saveVectorCache,
  syncVectorCache,
  vectorKey,
  type ModelSignature
} from '../src/main/vectorCache'
import { installNetworkGuard, type NetworkGuard } from './helpers/networkGuard'

const SIG: ModelSignature = { modelId: 'Xenova/all-MiniLM-L6-v2', revision: '751bff3', dtype: 'fp32' }

function countingEmbedder(): Embedder & { calls: string[] } {
  const calls: string[] = []
  return {
    calls,
    embed: async (texts) => {
      calls.push(...texts)
      return texts.map((t) => [t.length, 1])
    }
  }
}

let dir = ''
let guard: NetworkGuard
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ordis-vec-'))
  guard = installNetworkGuard()
})
afterEach(() => {
  guard.restore()
  rmSync(dir, { recursive: true, force: true })
})

describe('vector cache keys', () => {
  it('differ by model id, revision, dtype and text', () => {
    const base = vectorKey(SIG, 'tea')
    expect(vectorKey({ ...SIG, modelId: 'other' }, 'tea')).not.toBe(base)
    expect(vectorKey({ ...SIG, revision: 'abc' }, 'tea')).not.toBe(base)
    expect(vectorKey({ ...SIG, dtype: 'q8' }, 'tea')).not.toBe(base)
    expect(vectorKey(SIG, 'tea ')).not.toBe(base)
    expect(vectorKey(SIG, 'tea')).toBe(base)
  })
})

describe('syncVectorCache', () => {
  it('embeds only new texts, keeps unchanged ones, prunes removed ones', async () => {
    const e = countingEmbedder()
    const first = await syncVectorCache(emptyVectorCache(), ['a', 'bb'], e, SIG)
    expect(first.embedded).toBe(2)
    const second = await syncVectorCache(first.cache, ['a', 'bb'], e, SIG)
    expect(second.embedded).toBe(0)
    const edited = await syncVectorCache(second.cache, ['a', 'bbb'], e, SIG)
    expect(edited.embedded).toBe(1)
    expect(edited.pruned).toBe(1)
    expect(e.calls).toEqual(['a', 'bb', 'bbb'])
    expect(Object.keys(edited.cache.vectors).sort()).toEqual([vectorKey(SIG, 'a'), vectorKey(SIG, 'bbb')].sort())
  })

  it('a dtype change invalidates everything (all re-embedded, old pruned)', async () => {
    const e = countingEmbedder()
    const fp32 = await syncVectorCache(emptyVectorCache(), ['a', 'bb'], e, SIG)
    const q8 = await syncVectorCache(fp32.cache, ['a', 'bb'], e, { ...SIG, dtype: 'q8' })
    expect(q8.embedded).toBe(2)
    expect(q8.pruned).toBe(2)
    expect(guard.calls).toEqual([])
  })
})

describe('cachedEmbedder', () => {
  it('answers cached item texts without calling the model; only the query is embedded', async () => {
    const e = countingEmbedder()
    const { cache } = await syncVectorCache(emptyVectorCache(), ['a', 'bb', 'ccc'], e, SIG)
    e.calls.length = 0
    const out = await cachedEmbedder(cache, e, SIG).embed(['query?', 'a', 'bb', 'ccc'])
    expect(e.calls).toEqual(['query?'])
    expect(out).toEqual([[6, 1], [1, 1], [2, 1], [3, 1]])
    expect(guard.calls).toEqual([])
  })
})

describe('memory-vectors.json', () => {
  it('round-trips, 0600, no temp file', async () => {
    const file = join(dir, 'memory-vectors.json')
    const { cache } = await syncVectorCache(emptyVectorCache(), ['a'], countingEmbedder(), SIG)
    saveVectorCache(file, cache)
    expect(loadVectorCache(file)).toEqual(cache)
    expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(readdirSync(dir)).toEqual(['memory-vectors.json'])
  })

  it('a corrupt cache is quarantined and starts empty', () => {
    const file = join(dir, 'memory-vectors.json')
    writeFileSync(file, '{"version":1,"vectors":{"x":[1,')
    expect(loadVectorCache(file, 3)).toEqual(emptyVectorCache())
    expect(readdirSync(dir)).toEqual(['memory-vectors.json.corrupt-3'])
  })
})

describe('store wiring (source guard)', () => {
  const store = readFileSync(join(__dirname, '../src/main/store.ts'), 'utf8')
  const main = readFileSync(join(__dirname, '../src/main/index.ts'), 'utf8')
  it('saveMemory refreshes vectors only when an embedder is registered; none is registered at runtime', () => {
    expect(store).toContain('let memoryEmbedder: { embedder: Embedder; sig: ModelSignature } | null = null')
    expect(store).toMatch(/writeFileAtomic\(memoryFile\(\), serializeMemoryJson\(memory\), PRIVATE_FILE_MODE\)\s*\n\s*if \(memoryEmbedder\)/)
    expect(main).not.toContain('setMemoryEmbedder')
  })
})
