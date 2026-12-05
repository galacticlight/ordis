import { describe, expect, it } from 'vitest'
import { createMemory } from '@shared/memory/operatorMemory'
import { bm25Rank, itemsFromMemory, preferNewer, rankMemories, type MemoryItem } from '@shared/memory/retrieval'
import { formatMemoryBlock } from '@shared/personality/engine'

const filler: MemoryItem[] = Array.from({ length: 20 }, (_, i) => ({ id: `note:${100 + i}`, text: `unrelated filler line ${i} about hull plating` }))

describe('newer-over-superseded preference', () => {
  it('moves the newer of two similar notes ahead, keeps both', () => {
    const items: MemoryItem[] = [
      { id: 'note:0', text: 'Dentist appointment is on Tuesday at 3 pm' },
      ...filler,
      { id: 'note:1', text: 'Dentist appointment moved to Thursday at 11 am' }
    ]
    expect(bm25Rank('When is my dentist appointment?', items, 5)[0].item.id).toBe('note:0')
    const ranked = rankMemories('When is my dentist appointment?', items, 5).map((r) => r.item.id)
    expect(ranked.slice(0, 2)).toEqual(['note:1', 'note:0'])
    expect(rankMemories('When is my dentist appointment?', items, 5, { recency: false })[0].item.id).toBe('note:0')
  })

  it('uses createdAt when present instead of list position', () => {
    const items: MemoryItem[] = [
      { id: 'note:1', text: 'Dentist appointment moved to Thursday at 11 am', createdAt: 9 },
      ...filler,
      { id: 'note:0', text: 'Dentist appointment is on Tuesday at 3 pm', createdAt: 1 }
    ]
    expect(rankMemories('dentist appointment', items, 5)[0].item.id).toBe('note:1')
  })

  it('does not reorder across kinds, on common template words, or when the newer scores much lower', () => {
    const likes = itemsFromMemory(createMemory({ likes: ['green tea', 'black coffee', 'jazz', 'rain', 'salt', 'figs'] }))
    const base = bm25Rank('do I like green tea', likes, 5)
    expect(preferNewer(base, likes).map((r) => r.item.id)).toEqual(base.map((r) => r.item.id))
    const ranked = [
      { item: { id: 'note:0', text: 'galley wifi password saltmarsh' }, score: 10 },
      { item: { id: 'note:1', text: 'guest wifi password relayguest' }, score: 4 }
    ]
    expect(preferNewer(ranked, [...filler, ranked[0].item, ranked[1].item]).map((r) => r.item.id)).toEqual(['note:0', 'note:1'])
    const cross = [
      { item: { id: 'fact:ship', text: 'ship Harbinger hull' }, score: 5 },
      { item: { id: 'note:9', text: 'ship Harbinger hull repainted' }, score: 5 }
    ]
    expect(preferNewer(cross, [...filler, cross[0].item, cross[1].item]).map((r) => r.item.id)).toEqual(['fact:ship', 'note:9'])
  })

  it('the prompt path uses it: newest dentist note is injected first', () => {
    const memory = createMemory({
      notes: ['Dentist appointment is on Tuesday at 3 pm', 'kayak paddle', 'sister visits', 'hull plating', 'Dentist appointment moved to Thursday at 11 am'],
      likes: ['tea']
    })
    const block = formatMemoryBlock(memory, 'When is my dentist appointment?')
    expect(block.indexOf('Thursday')).toBeGreaterThan(-1)
    expect(block.indexOf('Thursday')).toBeLessThan(block.indexOf('Tuesday'))
  })
})
