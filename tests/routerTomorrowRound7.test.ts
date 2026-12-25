import { afterEach, describe, expect, it, vi } from 'vitest'
import { createMemory } from '@shared/memory/operatorMemory'
import { handleHabitatTurn, parseSchedule } from '@shared/habitat/tasks'

// QA PQE-36 round 7. Phrasings are our own, apart from examples quoted in QA's report on c5a8200.
const TZ = 'America/Los_Angeles'

function localDay(dueAt: number): string {
  return new Date(dueAt).toLocaleDateString('en-CA', { timeZone: TZ })
}
function localTime(dueAt: number): string {
  return new Date(dueAt).toLocaleTimeString('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit' })
}
function dayAt(text: string, nowIso: string): string | null {
  const p = parseSchedule(text, Date.parse(nowIso))
  return p ? localDay(p.dueAt) : null
}
const NOW = '2026-06-15T10:00:00-07:00'
const turnTasks = (text: string): number =>
  handleHabitatTurn({ text, memory: createMemory(), tasks: [], now: Date.parse(NOW) }).tasks.length

describe('QA round 7', () => {
  it('L-1: "wait" is a correction only when a day word or "make it" follows it', () => {
    expect(dayAt('remind me at 4:15pm tomorrow, I will wait until today is over', NOW)).toBe('2026-06-16')
    expect(dayAt('remind me at 6pm tomorrow, I can wait until today is over', NOW)).toBe('2026-06-16')
    expect(dayAt('remind me at 4pm tomorrow, wait, today', NOW)).toBe('2026-06-15')
    expect(dayAt('remind me at 4pm tomorrow. wait \u2014 make it today', NOW)).toBe('2026-06-15')
    expect(dayAt('remind me at 4pm today, wait, tomorrow is better', NOW)).toBe('2026-06-16')
  })

  it('L-2: "no, today" without a question mark corrects to today', () => {
    expect(dayAt('remind me at 4:15pm tomorrow, no, today', NOW)).toBe('2026-06-15')
    expect(dayAt('remind me at 6pm tomorrow, no, today works', NOW)).toBe('2026-06-15')
    expect(dayAt('remind me at 3pm tomorrow? no, today', NOW)).toBe('2026-06-15')
    expect(dayAt('remind me at 3pm no, tomorrow is fine', NOW)).toBe('2026-06-16')
  })

  it('L-3: "please" or "just" inside a question decline still stays today', () => {
    for (const text of [
      'can you please not remind me at 4:15pm tomorrow?',
      'could you just not remind me at 3pm tomorrow?',
      'can you just not remind me at 5pm tomorrow?',
      'will you please not remind me tomorrow at 2pm?'
    ]) {
      expect(dayAt(text, NOW), text).toBe('2026-06-15')
      expect(parseSchedule(text, Date.parse(NOW))?.prompt, text).toContain('tomorrow')
    }
    expect(dayAt("shouldn't you remind me at 3pm tomorrow?", NOW)).toBe('2026-06-16')
  })

  it('I-1: the day before "instead of" wins', () => {
    expect(dayAt('remind me at 4:15pm today instead of tomorrow', NOW)).toBe('2026-06-15')
    expect(dayAt('remind me at 6pm today instead of tomorrow', NOW)).toBe('2026-06-15')
    expect(dayAt('remind me at 2pm tomorrow instead of today', NOW)).toBe('2026-06-16')
    expect(dayAt('remind me tomorrow at 5pm instead of today', NOW)).toBe('2026-06-16')
  })

  it('I-1: "would you mind setting an alarm/reminder for" schedules', () => {
    expect(dayAt('would you mind setting an alarm for 6:15am tomorrow?', NOW)).toBe('2026-06-16')
    expect(turnTasks('would you mind setting an alarm for 6:15am tomorrow?')).toBe(1)
    expect(dayAt('would you mind setting a reminder for 5pm tomorrow?', NOW)).toBe('2026-06-16')
    expect(turnTasks('would you mind setting a reminder for 5pm tomorrow?')).toBe(1)
  })

  it('declined reminders still create a reminder (unchanged product behaviour)', () => {
    expect(turnTasks("don't remind me at 3pm tomorrow")).toBe(1)
    expect(turnTasks('can you not remind me at 3pm tomorrow?')).toBe(1)
  })

  describe('day+2 across boundaries, with fake timers', () => {
    afterEach(() => vi.useRealTimers())
    const cases: [string, string, string][] = [
      // [now, expected day+2, note]
      ['2026-06-30T10:00:00-07:00', '2026-07-02', 'month boundary'],
      ['2026-12-31T10:00:00-08:00', '2027-01-02', 'year boundary'],
      ['2026-11-01T10:00:00-08:00', '2026-11-03', 'DST end day'],
      ['2026-10-31T10:00:00-07:00', '2026-11-02', 'across DST end']
      ,['2027-03-07T10:00:00-08:00', '2027-03-09', 'spring DST change day']
      ,['2027-03-06T10:00:00-08:00', '2027-03-08', 'across spring DST change']
    ]
    for (const [nowIso, want, note] of cases) {
      it(`${note}: ${nowIso} -> ${want}`, () => {
        vi.useFakeTimers()
        vi.setSystemTime(new Date(nowIso))
        for (const text of [
          'remind me at 3pm the day after tomorrow to call',
          'wake me at 7am the day after tomorrow',
          'set an alarm for 6am the day after tomorrow'
        ]) {
          const p = parseSchedule(text, Date.now())
          expect(p, text).not.toBeNull()
          expect(localDay(p!.dueAt), text).toBe(want)
          const hour = /(\d+)(am|pm)/.exec(text)![1].padStart(2, '0')
          expect(localTime(p!.dueAt), text).toBe(`${text.includes('pm') ? String(Number(hour) + 12) : hour}:00`)
        }
      })
    }
  })
})
