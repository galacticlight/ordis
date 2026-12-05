import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { answerClockQuery, formatClockReply, parseClockQuery } from '@shared/habitat/clockQuery'
import { isClean } from '@shared/personality/traps'

// 2026-12-04 23:47:05 in America/Los_Angeles (UTC-8) = 2026-12-05 07:47:05Z
const FIXED = Date.UTC(2026, 11, 5, 7, 47, 5)
const LA = { now: () => FIXED, locale: 'en-US', timeZone: 'America/Los_Angeles' }

describe('clock queries: what is answered', () => {
  const time = ['what time is it', 'What time is it?', "what's the time", 'whats the time', 'what is the time', 'what is the current time', 'tell me the time', 'what time is it right now', 'Ordis, what time is it please?', 'can you tell me the time', 'current time', 'what’s the time', 'time?', 'time', 'Time?', 'WHAT TIME IS IT']
  const date = ["what's the date", "what's today's date", 'what is the date today', 'what is today’s date', 'what date is it', "today's date", 'what is the current date', 'date', 'date?', 'whats todays date', 'whats today’s date']
  const day = ['what day is it', 'What day is it today?', 'what day of the week is it', "what's the day", 'which day is it', 'what day is today', 'day?', 'day']
  const both = ['what is the date and time', 'what time and date is it', 'date and time']
  it.each(time)('time: %s', (q) => expect(parseClockQuery(q)).toBe('time'))
  it.each(date)('date: %s', (q) => expect(parseClockQuery(q)).toBe('date'))
  it.each(day)('day: %s', (q) => expect(parseClockQuery(q)).toBe('day'))
  it.each(both)('both: %s', (q) => expect(parseClockQuery(q)).toBe('both'))
})

describe('clock queries: what is NOT a clock query (whole-utterance rule)', () => {
  const not = [
    'set a timer',
    'set a timer for 20 minutes',
    'what time does the store close',
    'what time is the meeting',
    'what time is it in Tokyo',
    'what time is my reminder',
    'what time zone is Denver in',
    'remind me what time it is at 5pm',
    'what is the date of the French revolution',
    'how long is left on the timer',
    'what is the capital of France',
    // QA merge-gate negatives (16): none may be answered as a clock query
    "what's the date of the election",
    'what day is the meeting',
    'time to go',
    'is it time yet',
    'what time is it in London',
    'set a timer for what time it is',
    'what time does the movie start',
    'what day is thanksgiving',
    "what's today's weather",
    'what is the time complexity of quicksort',
    'what is the date format in ISO 8601',
    'what is the current time zone in Paris',
    'what time is sunset',
    'time zone',
    'date of birth',
    'day trading',
    ''
  ]
  it.each(not)('not clock: %j', (q) => {
    expect(parseClockQuery(q)).toBeNull()
    expect(answerClockQuery(q, LA)).toBeNull()
  })
})

describe('clock replies (fixed clock)', () => {
  it('formats time, date, day, both in en-US / Los Angeles', () => {
    expect(formatClockReply('time', LA)).toBe('It is 11:47 PM PST, Operator.')
    expect(formatClockReply('date', LA)).toBe('Today is Friday, December 4, 2026, Operator.')
    expect(formatClockReply('day', LA)).toBe('It is Friday, Operator.')
    expect(formatClockReply('both', LA)).toBe('It is 11:47 PM PST on Friday, December 4, 2026, Operator.')
  })

  it('honours an injected locale and zone (same instant is already Saturday in London)', () => {
    const london = { now: () => FIXED, locale: 'en-GB', timeZone: 'Europe/London' }
    expect(formatClockReply('day', london)).toBe('It is Saturday, Operator.')
    expect(formatClockReply('date', london)).toContain('5 December 2026')
    expect(formatClockReply('time', london)).toMatch(/^It is 07:47/)
  })

  it('uses the system locale and zone when none are injected', () => {
    const expected = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }).format(new Date(FIXED))
    expect(formatClockReply('time', { now: () => FIXED })).toBe(`It is ${expected}, Operator.`)
  })

  it('reads the clock at call time and stays in voice', () => {
    let t = FIXED
    const io = { ...LA, now: () => t }
    const a = answerClockQuery('what time is it', io)
    t += 60_000
    const b = answerClockQuery('what time is it', io)
    expect(a).not.toBe(b)
    for (const line of [a, b, formatClockReply('both', LA)]) {
      expect(line).toMatch(/Operator/)
      expect(isClean(line ?? '')).toBe(true)
    }
  })
})

describe('clock wiring in runChat', () => {
  it('answers before the habitat router, the proposal-free model path and the offline reply', () => {
    const main = readFileSync(join(process.cwd(), 'src/main/index.ts'), 'utf8')
    const clock = main.indexOf('answerClockQuery(trimmed)')
    expect(clock).toBeGreaterThan(0)
    expect(clock).toBeLessThan(main.indexOf('handleHabitatTurn({'))
    expect(clock).toBeLessThan(main.indexOf('streamWithFallback({ ...chainConfig'))
    expect(clock).toBeLessThan(main.indexOf('offlineReply(trimmed, config)'))
  })
})
