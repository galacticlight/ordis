import { describe, expect, it } from 'vitest'
import { parseSchedule } from '@shared/habitat/tasks'
import { createMemory } from '@shared/memory/operatorMemory'
import { handleHabitatTurn } from '@shared/habitat/tasks'

// QA PQE-36 round 5. Clock 2026-06-15 10:00 America/Los_Angeles. Only phrasings quoted in QA's report are used here.
const NOW = Date.parse('2026-06-15T10:00:00-07:00')
const TODAY_START = Date.parse('2026-06-15T00:00:00-07:00')
function day(text: string): string | null {
  const p = parseSchedule(text, NOW)
  if (!p) return null
  const local = new Date(p.dueAt).toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' })
  const d = Math.round((Date.parse(local + 'T00:00:00-07:00') - TODAY_START) / 86400000)
  return d === 0 ? 'today' : d === 1 ? 'tomorrow' : 'day+' + d
}
function turnTasks(text: string): number {
  return handleHabitatTurn({ text, memory: createMemory(), tasks: [], now: NOW }).tasks.length
}

describe('QA round 5: narrow decline on top of d0edcfc', () => {
  it('round-3 decline phrases keep "tomorrow" in the label and stay today', () => {
    for (const text of [
      "remind me at 3pm, don't do it tomorrow",
      "I don't want a reminder at 3pm tomorrow",
      "I don't need a reminder at 3pm tomorrow",
      'no need to remind me at 3pm tomorrow'
    ]) {
      expect(day(text), text).toBe('today')
    }
  })

  it('a double negation is not a decline', () => {
    expect(day("it's not that I don't want a reminder at 3pm tomorrow")).toBe('tomorrow')
    expect(day("I can't say I don't need a reminder at 3pm tomorrow")).toBe('tomorrow')
    expect(day("don't not remind me tomorrow at 3pm")).toBe('tomorrow')
  })

  it('a question is not a decline', () => {
    expect(day('shouldn\'t you remind me at 3pm tomorrow?')).toBe('tomorrow')
    expect(day('do you not want to remind me at 3pm tomorrow?')).toBe('tomorrow')
  })
})

describe('QA round 5 M-2, L-1, L-2', () => {
  it('M-2: "don\'t forget to not remind me at 3pm tomorrow" schedules nothing', () => {
    expect(parseSchedule("don't forget to not remind me at 3pm tomorrow", NOW)).toBeNull()
    expect(turnTasks("don't forget to not remind me at 3pm tomorrow")).toBe(0)
  })

  it('L-2: apostrophe-less dont/wont/cant/doesnt are negations', () => {
    expect(day('dont remind me at 3pm tomorrow')).toBe('today')
    expect(day('dont remind me tomorrow at 3pm')).toBe('today')
    expect(day('DONT REMIND ME AT 3PM TOMORROW')).toBe('today')
    expect(day('wont remind me at 3pm tomorrow')).toBe('today')
    expect(day('cant wait, remind me at 3pm tomorrow')).toBe('tomorrow')
    expect(day("doesn't matter, remind me at 3pm tomorrow")).toBe('tomorrow')
  })

  it('L-1: skip / hold off on / scratch tomorrow do not take tomorrow', () => {
    expect(day('skip tomorrow, remind me at 3pm today')).toBe('today')
    expect(day('remind me at 3pm today, skip tomorrow')).toBe('today')
    expect(day('hold off on tomorrow, remind me at 3pm today')).toBe('today')
    expect(day('scratch tomorrow, remind me at 3pm')).toBe('today')
  })

  it('sentence boundary: a negation in an earlier sentence does not reach "tomorrow"', () => {
    expect(day("don't remind me today. remind me at 3pm tomorrow")).toBe('tomorrow')
    expect(day("don't remind me today; remind me at 3pm tomorrow")).toBe('tomorrow')
    expect(day("don't remind me today! remind me at 3pm tomorrow")).toBe('tomorrow')
  })

  it('corpus #159: "don\'t forget to buy milk at 3pm" is a 3pm reminder today', () => {
    expect(day("don't forget to buy milk at 3pm")).toBe('today')
    expect(parseSchedule("don't forget to buy milk at 3pm", NOW)?.prompt).toBe('buy milk')
    expect(turnTasks("don't forget to buy milk at 3pm")).toBe(1)
  })

  it('plain forget/remember commands are unchanged', () => {
    expect(turnTasks("don't forget that I like tea")).toBe(0)
    expect(turnTasks('forget that I like oolong tea')).toBe(0)
  })
})
