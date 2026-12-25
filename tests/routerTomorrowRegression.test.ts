import { describe, expect, it } from 'vitest'
import { createMemory } from '@shared/memory/operatorMemory'
import { handleHabitatTurn, parseSchedule } from '@shared/habitat/tasks'

// Regression for QA PQE-36 M-1: 8182c41 treated ANY "tomorrow"
// as the day (src/shared/habitat/tasks.ts explicitTomorrow), so a "tomorrow" inside the label or a negated
// "not tomorrow" moved a clock reminder to tomorrow and dropped the word from the label.
// Fixed clock: 2026-06-15 10:00:00 America/Los_Angeles (PDT), same as tests/routerParaphrase.test.ts.
const NOW_10AM = Date.parse('2026-06-15T10:00:00-07:00')
const TODAY_3PM = Date.parse('2026-06-15T15:00:00-07:00')
const TOMORROW_3PM = Date.parse('2026-06-16T15:00:00-07:00')
const TOMORROW_7AM = Date.parse('2026-06-16T07:00:00-07:00')
const TOMORROW_9AM = Date.parse('2026-06-16T09:00:00-07:00')

function turn(text: string) {
  return handleHabitatTurn({ text, memory: createMemory(), tasks: [], now: NOW_10AM })
}

describe('QA M-1: "tomorrow" only moves a clock schedule when it names the day', () => {
  it('QA: "remind me at 3pm about tomorrow\'s meeting" stays today and keeps the label', () => {
    const p = parseSchedule("remind me at 3pm about tomorrow's meeting", NOW_10AM)
    expect(p?.dueAt).toBe(TODAY_3PM)
    expect(p?.prompt).toBe("about tomorrow's meeting")
    const t = turn("remind me at 3pm about tomorrow's meeting")
    expect(t.tasks[0]?.dueAt).toBe(TODAY_3PM)
    expect(t.reply).not.toContain("about 's meeting")
  })

  it('curly apostrophe: "tomorrow\u2019s meeting" is also a label, not the day', () => {
    const p = parseSchedule('remind me at 3pm about tomorrow\u2019s meeting', NOW_10AM)
    expect(p?.dueAt).toBe(TODAY_3PM)
    expect(p?.prompt).toContain("tomorrow's meeting")
  })

  it('QA: "remind me at 3pm not tomorrow but today" stays today and keeps the label', () => {
    const p = parseSchedule('remind me at 3pm not tomorrow but today', NOW_10AM)
    expect(p?.dueAt).toBe(TODAY_3PM)
    expect(p?.prompt).toBe('not tomorrow but today')
  })

  it('QA round 6 I-1: "remind me at 3pm the day after tomorrow to call" is two days out', () => {
    const p = parseSchedule('remind me at 3pm the day after tomorrow to call', NOW_10AM)
    expect(p?.dueAt).toBe(Date.parse('2026-06-17T15:00:00-07:00'))
    expect(p?.prompt).toBe('call')
  })

  it('a day-word "tomorrow" plus a possessive keeps the possessive in the label', () => {
    const p = parseSchedule("remind me at 3pm tomorrow for tomorrow's meeting", NOW_10AM)
    expect(p?.dueAt).toBe(TOMORROW_3PM)
    expect(p?.prompt).toContain("tomorrow's meeting")
  })

  it('keeps the 8a behaviour: explicit day-word "tomorrow" schedules tomorrow', () => {
    for (const text of [
      'remind me at 3pm tomorrow to call mom',
      'remind me to call mom at 3pm tomorrow',
      'remind me tomorrow to call mom at 3pm',
      'remind me at 3pm tomorrow',
      'remind me tomorrow at 3pm'
    ]) {
      expect(parseSchedule(text, NOW_10AM)?.dueAt, text).toBe(TOMORROW_3PM)
    }
    expect(parseSchedule('wake me up at 7am tomorrow', NOW_10AM)?.dueAt).toBe(TOMORROW_7AM)
    expect(parseSchedule('wake me tomorrow at 7am', NOW_10AM)?.dueAt).toBe(TOMORROW_7AM)
    expect(parseSchedule('remind me at 9am tomorrow morning', NOW_10AM)?.dueAt).toBe(TOMORROW_9AM)
  })

  it('nearby variants without a clock time are not scheduled by the word "tomorrow" alone', () => {
    for (const text of ['tomorrow', 'tomorrow morning', "what's on tomorrow", 'what is on tomorrow']) {
      const t = turn(text)
      expect(t.tasks, text).toHaveLength(0)
      expect(parseSchedule(text, NOW_10AM), text).toBeNull()
    }
    const r = turn('remind me tomorrow')
    expect(r.tasks).toHaveLength(0)
  })

  it('"wake me tomorrow at 7" (no am/pm) is not scheduled, same as on 36acba40 and before 8a', () => {
    expect(parseSchedule('wake me tomorrow at 7', NOW_10AM)).toBeNull()
    expect(turn('wake me tomorrow at 7').tasks).toHaveLength(0)
  })
})
