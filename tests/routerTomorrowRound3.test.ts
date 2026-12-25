import { describe, expect, it } from 'vitest'
import { parseSchedule } from '@shared/habitat/tasks'

// QA PQE-36 round 3: M-1 (a negation only cancels "tomorrow" when it governs it) and L-1 ("tomorrow" before a noun
// after other determiners or "about"/"for" is part of the label).
// Fixed clock: 2026-06-15 10:00:00 America/Los_Angeles (PDT).
const NOW_10AM = Date.parse('2026-06-15T10:00:00-07:00')
const TODAY_3PM = Date.parse('2026-06-15T15:00:00-07:00')
const TOMORROW_3PM = Date.parse('2026-06-16T15:00:00-07:00')

describe('QA round 3 M-1: unrelated negation or idiom before a comma keeps a real "tomorrow"', () => {
  for (const text of [
    "I can't wait, remind me at 3pm tomorrow",
    'no worries, remind me at 3pm tomorrow',
    'no problem, remind me at 3pm tomorrow',
    'remind me at 3pm no, tomorrow is fine',
    'no rush, remind me at 3pm tomorrow',
    'not bad, remind me at 3pm tomorrow',
    "I can't wait remind me at 3pm tomorrow",
    'no worries remind me at 3pm tomorrow',
    'no, remind me at 3pm tomorrow',
    'cannot attend, remind me at 3pm tomorrow'
  ]) {
    it(`goes to tomorrow: ${text}`, () => {
      expect(parseSchedule(text, NOW_10AM)?.dueAt).toBe(TOMORROW_3PM)
    })
  }

  it('the M-1 phrasings get the same label as on 0593790 (day word removed)', () => {
    expect(parseSchedule("I can't wait, remind me at 3pm tomorrow", NOW_10AM)?.prompt).toBe("I can't wait, remind me")
    expect(parseSchedule('no worries, remind me at 3pm tomorrow', NOW_10AM)?.prompt).toBe('no worries, remind me')
    expect(parseSchedule('remind me at 3pm no, tomorrow is fine', NOW_10AM)?.prompt).toBe('no, is fine')
  })

  it('a negation that governs "tomorrow" still keeps it today (L-3 cases)', () => {
    for (const text of [
      "remind me at 3pm don't remind me tomorrow",
      "remind me at 3pm don't schedule it tomorrow",
      'remind me at 3pm, not, tomorrow',
      'remind me at 3pm, never, tomorrow',
      'remind me at 3pm never tomorrow',
      'remind me at 3pm not tomorrow',
      'do not remind me at 3pm tomorrow'
    ]) {
      expect(parseSchedule(text, NOW_10AM)?.dueAt, text).toBe(TODAY_3PM)
    }
  })
})

describe('QA round 3 L-1: "tomorrow" before a noun is part of the label', () => {
  for (const text of [
    'remind me at 3pm about tomorrow show',
    'remind me at 3pm about a tomorrow show',
    'remind me at 3pm about an tomorrow event',
    'remind me at 3pm about this tomorrow show',
    'remind me at 3pm about that tomorrow show',
    'remind me at 3pm about my tomorrow show',
    'remind me at 3pm about the tomorrow show'
  ]) {
    it(`stays today and keeps "tomorrow" in the label: ${text}`, () => {
      const p = parseSchedule(text, NOW_10AM)
      expect(p?.dueAt).toBe(TODAY_3PM)
      expect(p?.prompt).toContain('tomorrow')
    })
  }

  it('"remind me at 3pm about tomorrow" (no noun after) still means the day', () => {
    expect(parseSchedule('remind me at 3pm about tomorrow', NOW_10AM)?.dueAt).toBe(TOMORROW_3PM)
  })

  it('"remind me at 3pm tomorrow about the show" still means the day', () => {
    const p = parseSchedule('remind me at 3pm tomorrow about the show', NOW_10AM)
    expect(p?.dueAt).toBe(TOMORROW_3PM)
    expect(p?.prompt).toBe('about the show')
  })

  it('"remind me about tomorrow" and "remind me tomorrow about the show" (no clock) schedule nothing, as before', () => {
    expect(parseSchedule('remind me about tomorrow', NOW_10AM)).toBeNull()
    expect(parseSchedule('remind me tomorrow about the show', NOW_10AM)).toBeNull()
  })

  it('"for tomorrow at 7am" and "tomorrow morning" are still the day', () => {
    expect(parseSchedule('set an alarm for tomorrow at 7am', NOW_10AM)?.dueAt).toBe(Date.parse('2026-06-16T07:00:00-07:00'))
    expect(parseSchedule('remind me at 3pm tomorrow morning', NOW_10AM)?.dueAt).toBe(TOMORROW_3PM)
  })
})
