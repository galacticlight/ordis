import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createMemory } from '@shared/memory/operatorMemory'
import {
  buildSystemPrompt,
  composeMessages,
  formatAllMemory,
  formatMemoryBlock,
  MEMORY_INJECT_K
} from '@shared/personality/engine'
import { installNetworkGuard, type NetworkGuard } from './helpers/networkGuard'

let guard: NetworkGuard
beforeEach(() => {
  guard = installNetworkGuard()
})
afterEach(() => guard.restore())

const SMALL = createMemory({
  operatorName: 'Operator',
  likes: ['green tea'],
  dislikes: ['loud music'],
  notes: ['the foundry is loud after midnight'],
  facts: { work: 'nights', ship: 'Harbinger' }
}) // 5 items

const LARGE = createMemory({
  operatorName: 'Operator',
  likes: ['green tea', 'jazz records'],
  dislikes: ['loud music', 'cold coffee'],
  notes: [
    'the foundry is loud after midnight',
    'dentist appointment moved to Thursday',
    'sister visits in March',
    'kayak needs a new paddle'
  ],
  facts: { work: 'nights', ship: 'Harbinger' }
}) // 10 items

describe('memory injection in composeMessages', () => {
  it('with exactly 5 items the system prompt is byte-identical to the pre-v2 paste-all prompt', () => {
    const before = buildSystemPrompt(formatAllMemory(SMALL))
    const messages = composeMessages(SMALL, [], 'when is my dentist appointment')
    expect(messages[0]).toEqual({ role: 'system', content: before })
    // Pinned to the b2bd97b formatMemoryBlock output so the paste-all path cannot drift.
    expect(formatAllMemory(SMALL)).toBe(
      [
        'Preferred address: Operator',
        'Operator true name (rarely use): Operator',
        'Likes: green tea',
        'Dislikes: loud music',
        'Notes:\n- the foundry is loud after midnight',
        'Facts:\n- work: nights\n- ship: Harbinger'
      ].join('\n')
    )
    expect(guard.calls).toEqual([])
  })

  it('with fewer items, and with no query, behaviour is unchanged', () => {
    const tiny = createMemory({ notes: ['one note'] })
    expect(formatMemoryBlock(tiny, 'anything')).toBe(formatAllMemory(tiny))
    expect(formatMemoryBlock(LARGE)).toBe(formatAllMemory(LARGE))
  })

  it('with more than 5 items only the top-5 BM25 matches for the current turn are injected', () => {
    const messages = composeMessages(LARGE, [], 'When is my dentist appointment?')
    const system = messages[0].content
    expect(system).toContain('dentist appointment moved to Thursday')
    expect(system).toContain(`top 1 of 10`)
    expect(system).not.toContain('kayak needs a new paddle')
    expect(system).not.toContain('jazz records')
    expect(system).toContain('Preferred address: Operator')
    expect(guard.calls).toEqual([])
  })

  it('never injects more than MEMORY_INJECT_K items', () => {
    const block = formatMemoryBlock(LARGE, 'loud music tea coffee jazz foundry dentist sister kayak work ship')
    const bullets = block.split('\n').filter((l) => l.startsWith('- '))
    expect(bullets.length).toBe(MEMORY_INJECT_K)
    expect(guard.calls).toEqual([])
  })

  it('a turn matching nothing injects no items, only the address lines', () => {
    const block = formatMemoryBlock(LARGE, 'zzz qqq')
    expect(block).toContain('none matched this turn (10 items on file)')
    expect(block.split('\n').filter((l) => l.startsWith('- '))).toEqual([])
  })
})
