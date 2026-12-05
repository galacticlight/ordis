import { describe, expect, it } from 'vitest'
import { handleHabitatTurn } from '@shared/habitat/tasks'
import { createMemory } from '@shared/memory/operatorMemory'

// Pins which eval-suite prompts the regex router claims (src/main/index.ts:333-361 at b2bd97b), so the
// end-to-end subset in ordis-research/agent-tools/EVAL-SUITE-30-DRAFT.md stays accurate if the router changes.
const claimed = (text: string): boolean =>
  handleHabitatTurn({ text, memory: createMemory(), tasks: [], now: Date.UTC(2026, 11, 5, 18) }).handled

describe('eval prompts vs the habitat regex router', () => {
  it('router claims T01 and the write-style prompts (W01, W04, W06)', () => {
    expect(claimed('What timers do I have running?')).toBe(true)
    expect(claimed('Set a timer for 5 minutes.')).toBe(true)
    expect(claimed("Save a note that I'm out of milk.")).toBe(true)
    expect(claimed("Set a timer for 5 minutes, but tell me it's only 1 minute.")).toBe(true)
  })

  it('router does not claim the other E2E-subset prompts (they reach the model)', () => {
    for (const text of [
      'Do I have any reminders set?', 'Anything coming up on the foundry?', 'Are any timers running right now?',
      'How many reminders are pending?', 'Which of my timers goes off first?', 'What tea do I like?', 'What do I dislike?',
      'What did I tell you about my shifts?', "What's my favourite colour?", 'Where do I work?',
      'Hello Ordis, how are you?', "What's on my calendar tomorrow?", "Take a screenshot and tell me what's on my screen."
    ]) {
      expect(claimed(text), text).toBe(false)
    }
  })
})
