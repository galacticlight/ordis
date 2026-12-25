import { describe, expect, it } from 'vitest'
import { parseSchedule } from '@shared/habitat/tasks'
import { createMemory } from '@shared/memory/operatorMemory'
import { handleHabitatTurn } from '@shared/habitat/tasks'

// QA PQE-36 round 6. Clock 2026-06-15 10:00 America/Los_Angeles.
// Phrasings are our own, apart from the examples quoted in QA's report on 6c28d7d.
const NOW = Date.parse('2026-06-15T10:00:00-07:00')
const TODAY_START = Date.parse('2026-06-15T00:00:00-07:00')
function day(text: string): string | null {
  const p = parseSchedule(text, NOW)
  if (!p) return null
  const local = new Date(p.dueAt).toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' })
  const d = Math.round((Date.parse(local + 'T00:00:00-07:00') - TODAY_START) / 86400000)
  return d === 0 ? 'today' : d === 1 ? 'tomorrow' : 'day+' + d
}
const label = (text: string): string | undefined => parseSchedule(text, NOW)?.prompt
const turnTasks = (text: string): number =>
  handleHabitatTurn({ text, memory: createMemory(), tasks: [], now: NOW }).tasks.length

describe('QA round 6', () => {
  it('L-1: a decline phrased as a question stays today and keeps "tomorrow" in the label', () => {
    for (const text of [
      'can you not remind me at 3pm tomorrow?',
      'could you not remind me at 3pm tomorrow?',
      'would you not remind me at 3pm tomorrow?',
      'will you not remind me at 3pm tomorrow?',
      'would you not remind me at 5pm tomorrow?',
      'will you not remind me at 2pm tomorrow?',
      'could you not remind me tomorrow at 6pm?'
    ]) {
      expect(day(text), text).toBe('today')
      expect(label(text), text).toContain('tomorrow')
    }
    expect(label("don't remind me at 3pm tomorrow")).toContain('tomorrow')
  })

  it('L-1: rhetorical and polite questions still take tomorrow', () => {
    for (const text of [
      "shouldn't you remind me at 3pm tomorrow?",
      'do you not want to remind me at 3pm tomorrow?',
      'why not remind me at 3pm tomorrow',
      "shouldn't you remind me tomorrow at 5pm?",
      'do you not want to remind me tomorrow at 4pm?',
      'why not remind me tomorrow at 2pm?',
      'can you remind me at 5pm tomorrow?',
      'could you please remind me at 3pm tomorrow?'
    ]) {
      expect(day(text), text).toBe('tomorrow')
    }
  })

  it('L-2: after a correction marker the last day named counts (to today)', () => {
    for (const text of [
      'remind me at 4pm tomorrow. actually make it today',
      'remind me at 4pm tomorrow, wait, today is better',
      'I said tomorrow earlier. scratch that, remind me at 4pm today',
      'cancel tomorrow, remind me at 4pm today',
      'remind me at 3pm tomorrow? no, today',
      'remind me at 5pm tomorrow, actually today',
      'remind me at 2pm tomorrow. wait, today',
      'remind me at 5pm tomorrow, make it today',
      'remind me at 2pm tomorrow, today instead',
      'cancel tomorrow and remind me at 6pm today',
      'remind me at 5pm tomorrow? no, today please'
    ]) {
      expect(day(text), text).toBe('today')
    }
  })

  it('L-2: after a correction marker the last day named counts (to tomorrow)', () => {
    for (const text of [
      'remind me at 4pm today. actually make it tomorrow',
      'remind me at 4pm today, wait, tomorrow is better',
      'remind me at 2pm today. actually, tomorrow',
      'remind me at 6pm today, wait, make it tomorrow',
      'remind me at 2pm today, tomorrow instead'
    ]) {
      expect(day(text), text).toBe('tomorrow')
    }
  })

  it('L-2: idioms and "instead of" are not corrections', () => {
    for (const text of [
      "I can't wait, remind me at 3pm tomorrow",
      "I can't make it today, remind me at 3pm tomorrow",
      'actually no, remind me at 3pm tomorrow',
      'remind me at 3pm tomorrow, not today',
      'remind me at 3pm no, tomorrow is fine',
      'remind me at 2pm tomorrow instead of today',
      'remind me tomorrow at 5pm instead of today'
    ]) {
      expect(day(text), text).toBe('tomorrow')
    }
    expect(label('actually no, remind me at 3pm tomorrow')).toBe('actually no, remind me')
    expect(day("remind me at 3pm tomorrow, I can't wait for today to be over")).toBe('tomorrow')
    expect(day("remind me at 3pm tomorrow, I can't make it today")).toBe('tomorrow')
  })

  it('I-1: "the day after tomorrow" is day+2 for every opener that schedules', () => {
    for (const text of [
      'remind me at 3pm the day after tomorrow to call',
      'remind me at 4pm the day after tomorrow',
      'wake me at 7am the day after tomorrow',
      'wake me at 6am the day after tomorrow',
      'remind me the day after tomorrow at 5pm to water the plants',
      'alert me at 2pm the day after tomorrow',
      'set an alarm for 6am the day after tomorrow'
    ]) {
      expect(day(text), text).toBe('day+2')
      expect(turnTasks(text), text).toBe(1)
    }
    expect(label('remind me at 3pm the day after tomorrow to call')).toBe('call')
    expect(parseSchedule('the day after tomorrow', NOW)).toBeNull()
  })

  it('I-2: "set an alarm for", "set a reminder for" and "would you mind reminding me" openers schedule', () => {
    const cases: [string, string][] = [
      ['set an alarm for 6am tomorrow', 'tomorrow'],
      ['please set a reminder for 4:30pm tomorrow', 'tomorrow'],
      ['set an alarm for 8pm tonight', 'today'],
      ['would you mind reminding me at 4pm tomorrow?', 'tomorrow'],
      ['set an alarm for 7am tomorrow', 'tomorrow'],
      ['set a reminder for 5pm tomorrow', 'tomorrow'],
      ['would you mind reminding me at 2pm tomorrow?', 'tomorrow'],
      ['please set an alarm for 9pm tomorrow', 'tomorrow']
    ]
    for (const [text, want] of cases) {
      expect(day(text), text).toBe(want)
      expect(turnTasks(text), text).toBe(1)
    }
    expect(label('set an alarm for 6am tomorrow to stretch')).toBe('stretch')
    expect(day('set a timer for 20 minutes')).toBe('today')
  })
})
