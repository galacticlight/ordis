import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { EMBED_ABSTAIN_MIN_ITEMS, EMBED_ABSTAIN_Z, retrieve, topZ, type Embedder, type MemoryItem } from '@shared/memory/retrieval'
import { installNetworkGuard, type NetworkGuard } from './helpers/networkGuard'

const items: MemoryItem[] = Array.from({ length: 20 }, (_, i) => ({ id: `note:${i}`, text: `item ${i}` }))

/** Query vector [1,0]; item i gets cosine scores[i] by construction. */
function embedderFor(scores: number[]): Embedder {
  return {
    embed: async (texts) =>
      texts.map((_t, i) => (i === 0 ? [1, 0] : [scores[i - 1], Math.sqrt(Math.max(0, 1 - scores[i - 1] ** 2))]))
  }
}

let guard: NetworkGuard
beforeEach(() => {
  guard = installNetworkGuard()
})
afterEach(() => guard.restore())

describe('abstain floor', () => {
  it('topZ is the top score in standard deviations above the mean', () => {
    expect(topZ([1, 0, 0, 0])).toBeCloseTo(Math.sqrt(3), 5)
    expect(topZ([0.5, 0.5])).toBe(0)
    expect(topZ([0.9])).toBe(Infinity)
  })

  it('embedding path: a flat score profile (no standout item) returns nothing', async () => {
    const flat = items.map((_, i) => 0.3 + (i % 3) * 0.01)
    const res = await retrieve('q', items, { k: 3, embedder: embedderFor(flat) })
    expect(res.method).toBe('embedding')
    expect(res.items).toEqual([])
    expect(guard.calls).toEqual([])
  })

  it('embedding path: one clear standout passes the floor', async () => {
    const peaked = items.map((_, i) => (i === 7 ? 0.8 : 0.2 + (i % 3) * 0.01))
    expect(topZ(peaked)).toBeGreaterThan(EMBED_ABSTAIN_Z)
    const res = await retrieve('q', items, { k: 3, embedder: embedderFor(peaked) })
    expect(res.items[0].item.id).toBe('note:7')
  })

  it('small stores never abstain: max z over n items is sqrt(n-1), so the floor needs EMBED_ABSTAIN_MIN_ITEMS', async () => {
    const few = items.slice(0, EMBED_ABSTAIN_MIN_ITEMS - 1)
    const flat = few.map(() => 0.3)
    expect(Math.sqrt(8 - 1)).toBeLessThan(EMBED_ABSTAIN_Z + 0.01)
    const res = await retrieve('q', few, { k: 3, embedder: embedderFor(flat) })
    expect(res.items).toHaveLength(3)
  })

  it('floor can be switched off for the embedder; BM25 floor is opt-in', async () => {
    const flat = items.map(() => 0.3)
    const off = await retrieve('q', items, { k: 3, embedder: embedderFor(flat), floor: { embedZ: null } })
    expect(off.items).toHaveLength(3)
    const kw: MemoryItem[] = [{ id: 'note:0', text: 'dentist thursday' }, ...items]
    expect((await retrieve('dentist', kw, { k: 3 })).items).toHaveLength(1)
    expect((await retrieve('dentist', kw, { k: 3, floor: { bm25Top1: 99 } })).items).toEqual([])
  })
})
