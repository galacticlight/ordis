import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { parseSchedule } from '@shared/habitat/tasks'

// QA PQE-36 round 4: labelled phrasing corpus, expected values based on user meaning.
// Fixed clock: 2026-06-15 10:00:00 America/Los_Angeles (PDT).
const NOW_10AM = Date.parse('2026-06-15T10:00:00-07:00')
const TODAY_START = Date.parse('2026-06-15T00:00:00-07:00')

type Case = { text: string; day: 'today' | 'tomorrow' | 'not-tomorrow' | null; label: string | null; category: string; unsure?: boolean }
const corpus = JSON.parse(readFileSync(join(__dirname, 'fixtures', 'routerTomorrowCorpus.json'), 'utf8')) as {
  cases: Case[]
}

function dayOf(dueAt: number): string {
  const local = new Date(dueAt).toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' })
  const diff = Math.round((Date.parse(local + 'T00:00:00-07:00') - TODAY_START) / 86400000)
  return diff === 0 ? 'today' : diff === 1 ? 'tomorrow' : 'day+' + diff
}

describe('router "tomorrow" labelled corpus (QA round 4)', () => {
  it('has at least 120 unique utterances', () => {
    expect(corpus.cases.length).toBeGreaterThanOrEqual(120)
    expect(new Set(corpus.cases.map((c) => c.text)).size).toBe(corpus.cases.length)
  })

  for (const c of corpus.cases) {
    it(`[${c.category}] ${JSON.stringify(c.text)} -> ${c.day ?? 'null'}`, () => {
      const p = parseSchedule(c.text, NOW_10AM)
      if (c.day === null) {
        expect(p).toBeNull()
        return
      }
      expect(p, 'scheduled').not.toBeNull()
      // QA round 5 #5: "the day after tomorrow" means +2 days, which the router cannot express; only "not tomorrow".
      if (c.day === 'not-tomorrow') expect(dayOf(p!.dueAt)).not.toBe('tomorrow')
      else expect(dayOf(p!.dueAt)).toBe(c.day)
      expect(p!.prompt).toBe(c.label ?? '')
    })
  }
})
