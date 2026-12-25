import { describe, expect, it } from 'vitest'
import { parseSchedule } from '@shared/habitat/tasks'

// QA PQE-36 round 8 (freeze). Clock 2026-06-15 10:00 America/Los_Angeles. Phrasings are our own.
const NOW = Date.parse('2026-06-15T10:00:00-07:00')
const day = (text: string): string | null =>
  parseSchedule(text, NOW) ? new Date(parseSchedule(text, NOW)!.dueAt).toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' }) : null

describe('QA round 8: "wait until/till <day>" is not a correction marker', () => {
  it('a tomorrow time followed by "wait until/till today" stays tomorrow', () => {
    for (const text of [
      'remind me at 5pm tomorrow, wait until today',
      'remind me at 5pm tomorrow. wait till today',
      'remind me at 5pm tomorrow, wait until today please',
      'remind me at 5pm tomorrow, wait until today is over',
      'remind me at 6pm tomorrow, I can wait until today is over'
    ]) {
      expect(day(text), text).toBe('2026-06-16')
    }
  })

  it('"wait" directly before a day word is still a correction', () => {
    expect(day('remind me at 4pm tomorrow, wait, today')).toBe('2026-06-15')
    expect(day('remind me at 4pm today, wait, tomorrow is better')).toBe('2026-06-16')
  })
})
