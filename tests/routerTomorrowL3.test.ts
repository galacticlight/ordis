import { describe, expect, it } from 'vitest'
import { parseSchedule } from '@shared/habitat/tasks'

// QA PQE-36 round 2 L-3: residual "tomorrow" over-matches after 0593790.
// Fixed clock: 2026-06-15 10:00:00 America/Los_Angeles (PDT).
const NOW_10AM = Date.parse('2026-06-15T10:00:00-07:00')
const TODAY_3PM = Date.parse('2026-06-15T15:00:00-07:00')
const TOMORROW_3PM = Date.parse('2026-06-16T15:00:00-07:00')
const TOMORROW_7AM = Date.parse('2026-06-16T07:00:00-07:00')

describe('QA L-3: "the tomorrow <noun>" and negation anywhere earlier in the clause', () => {
  it('"about the tomorrow show" is a label, stays today, keeps the label', () => {
    const p = parseSchedule('remind me at 3pm about the tomorrow show', NOW_10AM)
    expect(p?.dueAt).toBe(TODAY_3PM)
    expect(p?.prompt).toBe('about the tomorrow show')
  })

  it('"for the tomorrow show" stays today', () => {
    expect(parseSchedule('remind me at 3pm for the tomorrow show', NOW_10AM)?.dueAt).toBe(TODAY_3PM)
  })

  it('"don\'t remind me tomorrow" (negation not directly before tomorrow) stays today, keeps the label', () => {
    const p = parseSchedule("remind me at 3pm don't remind me tomorrow", NOW_10AM)
    expect(p?.dueAt).toBe(TODAY_3PM)
    expect(p?.prompt).toBe("don't remind me tomorrow")
  })

  it('"don\'t schedule it tomorrow" and "do not remind me at 3pm tomorrow" stay today', () => {
    expect(parseSchedule("remind me at 3pm don't schedule it tomorrow", NOW_10AM)?.dueAt).toBe(TODAY_3PM)
    expect(parseSchedule('do not remind me at 3pm tomorrow', NOW_10AM)?.dueAt).toBe(TODAY_3PM)
  })

  it('"not, tomorrow" (punctuation between negation and word) stays today, keeps the label', () => {
    const p = parseSchedule('remind me at 3pm, not, tomorrow', NOW_10AM)
    expect(p?.dueAt).toBe(TODAY_3PM)
    expect(p?.prompt).toBe(', not, tomorrow')
  })

  it('the "don\'t let me forget" idiom is not treated as a negation', () => {
    expect(parseSchedule("don't let me forget to call mom at 3pm tomorrow", NOW_10AM)?.dueAt).toBe(TOMORROW_3PM)
  })

  it('a negation after "tomorrow" does not cancel the day word', () => {
    expect(parseSchedule('remind me at 3pm tomorrow, not friday', NOW_10AM)?.dueAt).toBe(TOMORROW_3PM)
  })

  it('genuine 8a "tomorrow" cases still go to tomorrow', () => {
    for (const text of [
      'remind me at 3pm tomorrow to call mom',
      'remind me to call mom at 3pm tomorrow',
      'remind me tomorrow to call mom at 3pm',
      'remind me at 3pm tomorrow',
      'remind me tomorrow at 3pm',
      "remind me at 3pm tomorrow for tomorrow's meeting",
      'remind me at 3pm tomorrow morning'
    ]) {
      expect(parseSchedule(text, NOW_10AM)?.dueAt, text).toBe(TOMORROW_3PM)
    }
    expect(parseSchedule('wake me up at 7am tomorrow', NOW_10AM)?.dueAt).toBe(TOMORROW_7AM)
    expect(parseSchedule('wake me tomorrow at 7am', NOW_10AM)?.dueAt).toBe(TOMORROW_7AM)
    expect(parseSchedule('the day after tomorrow', NOW_10AM)).toBeNull()
  })
})
