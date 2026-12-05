import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { retrieve, type MemoryItem } from '@shared/memory/retrieval'
import { installNetworkGuard, type NetworkGuard } from './helpers/networkGuard'

/**
 * Runs only when ORDIS_EMBED_MODEL_ROOT points at local model files (e.g. the eval-only copy on the
 * box). Proves the real Transformers.js embedder ranks a paraphrase and makes zero network calls.
 */
const root = process.env.ORDIS_EMBED_MODEL_ROOT
const items: MemoryItem[] = [
  { id: 'fact:ship', text: 'ship: Harbinger' },
  { id: 'note:0', text: 'Dentist appointment moved to Thursday at 11 am' },
  { id: 'note:1', text: 'Operator drinks green tea in the morning' }
]

let guard: NetworkGuard
beforeEach(() => {
  guard = installNetworkGuard()
})
afterEach(() => guard.restore())

describe.skipIf(!root)('real local embedder (ORDIS_EMBED_MODEL_ROOT)', () => {
  it('ranks a paraphrase with the embedder and touches no network', async () => {
    const { createLocalEmbedder } = await import('../src/main/localEmbedder')
    const embedder = await createLocalEmbedder(root as string)
    expect(embedder).not.toBeNull()
    const res = await retrieve('What vessel do I fly?', items, { k: 1, embedder })
    expect(res.method).toBe('embedding')
    expect(res.items[0].item.id).toBe('fact:ship')
    expect(guard.calls).toEqual([])
  }, 60_000)
})
