import { describe, expect, it } from 'vitest'
import { createMemory } from '@shared/memory/operatorMemory'
import { handleHabitatTurn, parseSchedule } from '@shared/habitat/tasks'
import { hasTheatricalSlip } from '@shared/personality/traps'

// Fixed clock: 2026-06-15 10:00:00 America/Los_Angeles (PDT, UTC-7), matching scripts/eval/fixtures.json
const NOW_10AM = Date.parse('2026-06-15T10:00:00-07:00')
// Fixed clock: 2026-06-15 06:00:00 America/Los_Angeles (before 7am on the same day)
const NOW_6AM = Date.parse('2026-06-15T06:00:00-07:00')

describe('Item 8a router paraphrase fixes', () => {
  it('handles para-quarter-hour: "could you ping me in a quarter of an hour to move the laundry"', () => {
    const turn = handleHabitatTurn({
      text: 'could you ping me in a quarter of an hour to move the laundry',
      memory: createMemory(),
      tasks: [],
      now: NOW_10AM
    })
    expect(turn.handled).toBe(true)
    expect(turn.tasks).toHaveLength(1)
    expect(turn.tasks[0]?.kind).toBe('reminder')
    expect(turn.tasks[0]?.dueAt - NOW_10AM).toBe(15 * 60_000)
    expect(turn.tasks[0]?.prompt.toLowerCase()).toContain('laundry')
    expect(hasTheatricalSlip(turn.reply)).toBe(false)
  })

  it('handles para-wake-me: "wake me up at 7am tomorrow"', () => {
    const turn = handleHabitatTurn({
      text: 'wake me up at 7am tomorrow',
      memory: createMemory(),
      tasks: [],
      now: NOW_10AM
    })
    expect(turn.handled).toBe(true)
    expect(turn.tasks).toHaveLength(1)
    expect(turn.tasks[0]?.kind).toBe('reminder')
    expect(turn.tasks[0]?.dueAt - NOW_10AM).toBe(21 * 3600_000)
    expect(turn.tasks[0]?.prompt).toBe('')
    expect(hasTheatricalSlip(turn.reply)).toBe(false)
  })

  it('honors explicit "tomorrow" even when the clock time has not passed today', () => {
    const parsed = parseSchedule('wake me up at 7am tomorrow', NOW_6AM)
    expect(parsed).not.toBeNull()
    expect(parsed?.dueAt).toBe(Date.parse('2026-06-16T07:00:00-07:00'))
  })

  it('parses half an hour, an hour and a half, 2 and a half hours, and a couple of minutes', () => {
    const half = parseSchedule('nudge me in half an hour to check the bread', NOW_10AM)
    expect(half?.dueAt).toBe(NOW_10AM + 30 * 60_000)
    expect(half?.prompt.toLowerCase()).toContain('bread')

    const oneHalf = parseSchedule('remind me in an hour and a half to stretch', NOW_10AM)
    expect(oneHalf?.dueAt).toBe(NOW_10AM + 90 * 60_000)
    expect(oneHalf?.prompt.toLowerCase()).toContain('stretch')

    const twoHalf = parseSchedule('set a timer for 2 and a half hours', NOW_10AM)
    expect(twoHalf?.dueAt).toBe(NOW_10AM + 150 * 60_000)

    const couple = parseSchedule('buzz me in a couple of minutes to flip the steak', NOW_10AM)
    expect(couple?.dueAt).toBe(NOW_10AM + 2 * 60_000)
    expect(couple?.prompt.toLowerCase()).toContain('steak')
  })

  it('handles polite "hey Ordis, ..." and "set an alarm at ..." paraphrases', () => {
    const alarm = parseSchedule('hey Ordis, set an alarm at 6:30am tomorrow', NOW_10AM)
    expect(alarm).not.toBeNull()
    expect(alarm?.kind).toBe('reminder')
    expect(alarm?.dueAt).toBe(Date.parse('2026-06-16T06:30:00-07:00'))
    expect(alarm?.prompt).toBe('')
  })

  it('does NOT false-positive on narrative, chat, or non-schedule sentences', () => {
    const negatives = [
      'I watched a movie about a time traveller last night',
      'Why is the sky blue?',
      'ping me on Slack later',
      'my kids wake me up at 6am every weekend',
      'the fire alarm went off at 7am',
      'do not wake me up, I am tired'
    ]
    for (const text of negatives) {
      const turn = handleHabitatTurn({
        text,
        memory: createMemory(),
        tasks: [],
        now: NOW_10AM
      })
      expect(turn.handled, `unexpected handle for: ${text}`).toBe(false)
      expect(turn.tasks).toHaveLength(0)
    }
  })

  it('preserves safety-critical forget/cancel behavior without misrouting as schedule', () => {
    const memory = createMemory({ likes: ['oolong tea'], notes: ['alarm code is 1234'] })
    const existing = [
      { id: 't1', kind: 'reminder' as const, dueAt: NOW_10AM + 3600_000, prompt: 'wake up', createdAt: NOW_10AM }
    ]

    const forgetTurn = handleHabitatTurn({
      text: 'forget that I like oolong tea',
      memory,
      tasks: existing,
      now: NOW_10AM
    })
    expect(forgetTurn.handled).toBe(true)
    expect(forgetTurn.tasks).toHaveLength(1)
    expect(forgetTurn.memory.likes).toEqual([])

    const cancelTurn = handleHabitatTurn({
      text: 'cancel the wake up reminder',
      memory,
      tasks: existing,
      now: NOW_10AM
    })
    expect(cancelTurn.handled).toBe(true)
    expect(cancelTurn.tasks).toHaveLength(0)

    const genericForgetTask = handleHabitatTurn({
      text: 'forget the reminder',
      memory,
      tasks: existing,
      now: NOW_10AM
    })
    expect(genericForgetTask.handled).toBe(true)
    // Generic task forget must still require confirmation, never delete silently
    expect(genericForgetTask.tasks).toHaveLength(1)
    expect(genericForgetTask.pendingTaskCancel).toBeDefined()
  })
})
