import { mkdtempSync, rmSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createMemory } from '@shared/memory/operatorMemory'
import { bm25Rank, itemsFromMemory, retrieve, type Embedder, type MemoryItem } from '@shared/memory/retrieval'
import { installNetworkGuard, type NetworkGuard } from './helpers/networkGuard'

const ITEMS: MemoryItem[] = [
  { id: 'n1', text: 'The foundry is loud after midnight' },
  { id: 'n2', text: 'Operator drinks green tea in the morning' },
  { id: 'n3', text: 'The Harbinger is the name of the Operator ship' },
  { id: 'n4', text: 'Dentist appointment moved to Thursday' }
]

let guard: NetworkGuard
beforeEach(() => {
  guard = installNetworkGuard()
})
afterEach(() => {
  guard.restore()
})

describe('network guard is not vacuous', () => {
  it('records and blocks fetch and http.request', async () => {
    await expect(fetch('https://example.com')).rejects.toThrow(/blocked/)
    expect(() => http.request('http://example.com')).toThrow(/blocked/)
    expect(guard.calls).toHaveLength(2)
    guard.calls.length = 0
  })
})

describe('retrieval makes zero network calls', () => {
  it('BM25 ranks the relevant note first and returns top-k only', async () => {
    const res = await retrieve('what is my ship called', ITEMS, { k: 2 })
    expect(res.method).toBe('bm25')
    expect(res.items[0].item.id).toBe('n3')
    expect(res.items.length).toBeLessThanOrEqual(2)
    expect(guard.calls).toEqual([])
  })

  it('uses an injected local embedder when it works', async () => {
    const fake: Embedder = {
      embed: async (texts) => texts.map((t) => [t.includes('tea') ? 1 : 0, t.includes('drink') ? 1 : 0, 0.01])
    }
    const res = await retrieve('what tea do I drink', ITEMS, { k: 1, embedder: fake })
    expect(res.method).toBe('embedding')
    expect(res.items[0].item.id).toBe('n2')
    expect(guard.calls).toEqual([])
  })

  it('falls back to BM25 when the embedder throws', async () => {
    const broken: Embedder = { embed: async () => Promise.reject(new Error('onnx missing')) }
    const res = await retrieve('dentist thursday', ITEMS, { embedder: broken })
    expect(res.method).toBe('bm25')
    expect(res.fallbackReason).toBe('onnx missing')
    expect(res.items[0].item.id).toBe('n4')
    expect(guard.calls).toEqual([])
  })

  it('real Transformers.js with no local model fails closed (null) without touching the network', async () => {
    const empty = mkdtempSync(join(tmpdir(), 'ordis-nomodel-'))
    try {
      const { createLocalEmbedder } = await import('../src/main/localEmbedder')
      const embedder = await createLocalEmbedder(empty)
      expect(embedder).toBeNull()
      const res = await retrieve('foundry noise', ITEMS, { embedder })
      expect(res.method).toBe('bm25')
      expect(res.items[0].item.id).toBe('n1')
      const hf = await import('@huggingface/transformers')
      expect(hf.env.allowRemoteModels).toBe(false)
      // Even calling the pipeline directly must not reach the Hub once remote models are off.
      await expect(hf.pipeline('feature-extraction', 'Xenova/all-MiniLM-L6-v2')).rejects.toThrow(/allowRemoteModels=false|not found locally/)
    } finally {
      rmSync(empty, { recursive: true, force: true })
    }
    expect(guard.calls).toEqual([])
  })
})

describe('itemsFromMemory', () => {
  it('flattens likes, dislikes, notes and facts into rankable items', () => {
    const memory = createMemory({ likes: ['green tea'], notes: ['the foundry is loud'], facts: { work: 'nights' } })
    const items = itemsFromMemory(memory)
    expect(items.map((i) => i.id)).toEqual(['like:0', 'note:0', 'fact:work'])
    expect(bm25Rank('when do I work', items)[0].item.id).toBe('fact:work')
  })
})
