import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { handleHabitatTurn } from '@shared/habitat/tasks'
import {
  createMemory,
  forgetFromUtterance,
  isDontLetMeForget,
  isForgetQuery,
  isForgetTaskQuery,
  parseMemoryJson,
  serializeMemoryJson,
  undoLastForget
} from '@shared/memory/operatorMemory'

const root = process.cwd()

function seed() {
  return createMemory({
    likes: ['tea'],
    facts: { birthday: 'March 1', city: 'London' },
    notes: ['call mom', 'item', 'dock at dusk', 'stretch']
  })
}

describe('forget-delete safety (QA F-2 / F-3 / F-4)', () => {
  describe('F-2: "forget about the reminder to …" is a task cancel, not a memory delete', () => {
    it('is a forget-task query and not a memory-forget query', () => {
      const text = 'forget about the reminder to call mom'
      expect(isForgetTaskQuery(text)).toBe(true)
      expect(isForgetQuery(text)).toBe(false)
      expect(isForgetTaskQuery('forget the call mom reminder')).toBe(true)
      expect(isForgetQuery('forget the call mom reminder')).toBe(false)
    })

    it('cancels the matching reminder and leaves the note "call mom" and other memory intact', () => {
      const turn = handleHabitatTurn({
        text: 'forget about the reminder to call mom',
        memory: seed(),
        tasks: [
          { id: 'rem-mom', kind: 'reminder', dueAt: 10 * 60_000, prompt: 'call mom', createdAt: 0 },
          { id: 'timer-1', kind: 'timer', dueAt: 5 * 60_000, prompt: 'oven', createdAt: 0 }
        ],
        now: 0
      })
      expect(turn.handled).toBe(true)
      expect(turn.tasks.map((task) => task.id)).toEqual(['timer-1'])
      expect(turn.memory.notes).toContain('call mom')
      expect(turn.memory.likes).toEqual(['tea'])
      expect(turn.memory.facts.city).toBe('London')
      expect(turn.memory.facts.birthday).toBe('March 1')
      expect(turn.reply.toLowerCase()).toMatch(/cancel/)
      expect(turn.reply.toLowerCase()).not.toMatch(/forgotten|released the note/)
    })

    it('does not delete a substring-matching note when no reminder is present', () => {
      const turn = handleHabitatTurn({
        text: 'forget about the reminder to call mom',
        memory: seed(),
        tasks: [],
        now: 0
      })
      expect(turn.handled).toBe(true)
      expect(turn.memory.notes).toContain('call mom')
      expect(turn.tasks).toEqual([])
      expect(turn.reply.toLowerCase()).toMatch(/no pending/)
    })

    it('forgetFromUtterance is a no-op for the reminder phrase (defense in depth)', () => {
      const result = forgetFromUtterance(seed(), 'forget about the reminder to call mom')
      expect(result.disposition).toBe('none')
      expect(result.removed).toEqual([])
      expect(result.memory.notes).toContain('call mom')
    })
  })

  describe('F-3: "never let me forget …" is not a delete', () => {
    it('treats "never let me forget" like "don\'t let me forget"', () => {
      expect(isDontLetMeForget('never let me forget to stretch in 10 minutes')).toBe(true)
      expect(isForgetQuery('never let me forget to stretch in 10 minutes')).toBe(false)
      expect(isDontLetMeForget('please never let me forget to stretch in 10 minutes')).toBe(true)
    })

    it('schedules a timed reminder and does not delete a note "stretch"', () => {
      const turn = handleHabitatTurn({
        text: 'never let me forget to stretch in 10 minutes',
        memory: seed(),
        tasks: [],
        now: 0,
        id: () => 'r-never'
      })
      expect(turn.handled).toBe(true)
      expect(turn.tasks).toHaveLength(1)
      expect(turn.tasks[0]?.kind).toBe('reminder')
      expect(turn.tasks[0]?.prompt).toBe('stretch')
      expect(turn.tasks[0]?.dueAt).toBe(10 * 60_000)
      expect(turn.memory.notes).toContain('stretch')
      expect(turn.memory.likes).toContain('tea')
    })

    it('saves a like from untimed "never let me forget that I like cocoa" and never deletes', () => {
      const turn = handleHabitatTurn({
        text: 'never let me forget that I like cocoa',
        memory: seed(),
        tasks: [],
        now: 0
      })
      expect(turn.handled).toBe(true)
      expect(turn.memory.likes).toEqual(['tea', 'cocoa'])
      expect(turn.memory.notes).toEqual(seed().notes)
    })

    it('existing don\'t / do not let-me-forget phrases still do not delete', () => {
      for (const text of [
        "don't let me forget to call mom in 30 minutes",
        'do not let me forget to stretch in 10 minutes'
      ]) {
        const turn = handleHabitatTurn({ text, memory: seed(), tasks: [], now: 0, id: () => 'r-dont' })
        expect(isForgetQuery(text), text).toBe(false)
        expect(turn.memory.notes, text).toContain('stretch')
        expect(turn.memory.notes, text).toContain('call mom')
      }
    })
  })

  describe('F-4: a short or weak needle such as "forget it" never silently deletes', () => {
    it('does not delete "item" or fact key "city" from "forget it"', () => {
      const result = forgetFromUtterance(seed(), 'forget it')
      expect(result.disposition).not.toBe('deleted')
      expect(result.removed).toEqual([])
      expect(result.memory.notes).toContain('item')
      expect(result.memory.facts.city).toBe('London')

      const turn = handleHabitatTurn({ text: 'forget it', memory: seed(), tasks: [], now: 0 })
      expect(turn.handled).toBe(true)
      expect(turn.memory.notes).toContain('item')
      expect(turn.memory.facts.city).toBe('London')
      expect(turn.memory.likes).toContain('tea')
      expect(turn.reply.toLowerCase()).not.toMatch(/forgotten/)
    })

    it('asks for confirmation when a weak needle has a whole-word candidate, and yes deletes only that item', () => {
      const memory = createMemory({ notes: ['do it now', 'dock at dusk'], likes: ['tea'] })
      const asked = handleHabitatTurn({ text: 'forget it', memory, tasks: [], now: 1 })
      expect(asked.memory.notes).toEqual(['do it now', 'dock at dusk'])
      expect(asked.pendingForget?.candidates.map((c) => c.text)).toEqual(['do it now'])
      expect(asked.reply.toLowerCase()).toMatch(/shall ordis forget|not sure/)
      expect(asked.reply.toLowerCase()).toMatch(/yes|keep/)

      const confirmed = handleHabitatTurn({
        text: 'yes',
        memory: asked.memory,
        tasks: [],
        now: 2,
        pendingForget: asked.pendingForget
      })
      expect(confirmed.memory.notes).toEqual(['dock at dusk'])
      expect(confirmed.memory.likes).toEqual(['tea'])
      expect(confirmed.pendingForget).toBeUndefined()
      expect(confirmed.reply.toLowerCase()).toMatch(/forgotten/)
    })

    it('keep it leaves memory unchanged and clears the pending confirm', () => {
      const memory = createMemory({ notes: ['do it now'] })
      const asked = handleHabitatTurn({ text: 'forget it', memory, tasks: [], now: 1 })
      const kept = handleHabitatTurn({
        text: 'keep it',
        memory: asked.memory,
        tasks: [],
        now: 2,
        pendingForget: asked.pendingForget
      })
      expect(kept.memory.notes).toEqual(['do it now'])
      expect(kept.pendingForget).toBeUndefined()
      expect(kept.reply.toLowerCase()).toMatch(/kept/)
    })
  })

  describe('confident unique forgets, ambiguous needles, and undo', () => {
    it('still immediately forgets a unique specific match', () => {
      const tea = handleHabitatTurn({ text: 'forget that I like tea', memory: seed(), tasks: [], now: 1 })
      expect(tea.memory.likes).not.toContain('tea')
      expect(tea.memory.notes).toContain('call mom')
      expect(tea.pendingForget).toBeUndefined()
      expect(tea.reply.toLowerCase()).toMatch(/forgotten/)

      const note = handleHabitatTurn({
        text: 'forget the note about dock at dusk',
        memory: seed(),
        tasks: [],
        now: 1
      })
      expect(note.memory.notes).not.toContain('dock at dusk')
      expect(note.memory.notes).toContain('call mom')
      expect(note.pendingForget).toBeUndefined()

      const birthday = handleHabitatTurn({ text: 'forget my birthday', memory: seed(), tasks: [], now: 1 })
      expect(birthday.memory.facts.birthday).toBeUndefined()
      expect(birthday.memory.facts.city).toBe('London')
    })

    it('asks to confirm when one needle matches more than one item', () => {
      const memory = createMemory({ likes: ['tea'], notes: ['buy tea'] })
      const turn = handleHabitatTurn({ text: 'forget tea', memory, tasks: [], now: 1 })
      expect(turn.memory.likes).toEqual(['tea'])
      expect(turn.memory.notes).toEqual(['buy tea'])
      expect(turn.pendingForget?.candidates).toHaveLength(2)
      expect(turn.reply.toLowerCase()).toMatch(/more than one/)
    })

    it('keeps the last deleted batch so undo restores it, including across serialize', () => {
      const forgot = handleHabitatTurn({ text: 'forget that I like tea', memory: seed(), tasks: [], now: 5 })
      expect(forgot.memory.likes).not.toContain('tea')
      expect(forgot.memory.lastForgotten?.items.map((item) => item.text)).toEqual(['tea'])

      const undone = handleHabitatTurn({ text: 'undo', memory: forgot.memory, tasks: [], now: 6 })
      expect(undone.memory.likes).toContain('tea')
      expect(undone.memory.lastForgotten).toBeUndefined()
      expect(undone.reply.toLowerCase()).toMatch(/restored/)

      const again = handleHabitatTurn({ text: 'forget that I like tea', memory: seed(), tasks: [], now: 7 })
      const reloaded = parseMemoryJson(serializeMemoryJson(again.memory))
      const restored = undoLastForget(reloaded, 8)
      expect(restored.memory.likes).toContain('tea')
      expect(restored.restored.map((item) => item.text)).toEqual(['tea'])
    })

    it('a miss still does not delete anything', () => {
      const turn = handleHabitatTurn({ text: 'forget that I like coffee', memory: seed(), tasks: [], now: 1 })
      expect(turn.memory).toMatchObject({ likes: seed().likes, notes: seed().notes, facts: seed().facts })
      expect(turn.reply.toLowerCase()).toMatch(/no matching|holds no/)
      expect(turn.pendingForget).toBeUndefined()
    })
  })

  it('main intercepts a pending forget confirm before "log it" proposals (source guard)', () => {
    const main = readFileSync(join(root, 'src/main/index.ts'), 'utf8')
    const confirmAt = main.indexOf('handleForgetConfirmTurn(trimmed, memory, pendingForget')
    const proposalAt = main.indexOf('handleProposalTurn(trimmed, { memory, pending: pendingProposals })')
    const habitatAt = main.indexOf('handleHabitatTurn({')
    expect(confirmAt).toBeGreaterThan(0)
    expect(proposalAt).toBeGreaterThan(confirmAt)
    expect(habitatAt).toBeGreaterThan(proposalAt)
    expect(main).toContain('pendingForget')
    expect(main).not.toMatch(/localStorage/)
  })
})
