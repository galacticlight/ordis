import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { handleHabitatTurn, type HabitatTask } from '@shared/habitat/tasks'
import {
  createMemory,
  isForgetQuery,
  isForgetTaskQuery,
  isGenericForgetTaskQuery,
  parseMemoryJson,
  serializeMemoryJson
} from '@shared/memory/operatorMemory'

const root = process.cwd()

function seedMemory() {
  return createMemory({
    likes: ['tea'],
    facts: { birthday: 'March 1', city: 'London' },
    notes: ['call mom', 'item', 'dock at dusk', 'stretch']
  })
}

function seedTasks(): HabitatTask[] {
  return [
    { id: 'rem-mom', kind: 'reminder', dueAt: 10 * 60_000, prompt: 'call mom', createdAt: 0 },
    { id: 'rem-water', kind: 'reminder', dueAt: 20 * 60_000, prompt: 'water plants', createdAt: 0 },
    { id: 'timer-oven', kind: 'timer', dueAt: 5 * 60_000, prompt: 'oven', createdAt: 0 },
    { id: 'timer-laundry', kind: 'timer', dueAt: 15 * 60_000, prompt: 'laundry', createdAt: 0 }
  ]
}

describe('forget generic task confirm (QA PR #11 M1 / N3 / N8)', () => {
  describe('M1: a forget phrase that names no specific task must ask which one', () => {
    it('treats "forget the reminder", "forget the timer", and "forget the reminders note" as generic task forgets', () => {
      for (const text of ['forget the reminder', 'forget the timer', 'forget the reminders note', 'forget my reminder app']) {
        expect(isForgetTaskQuery(text), text).toBe(true)
        expect(isGenericForgetTaskQuery(text), text).toBe(true)
        expect(isForgetQuery(text), text).toBe(false)
      }
      expect(isGenericForgetTaskQuery('forget about the reminder to call mom')).toBe(false)
    })

    it('asks which reminder when two exist, and does not cancel either', () => {
      const turn = handleHabitatTurn({
        text: 'forget the reminder',
        memory: seedMemory(),
        tasks: seedTasks(),
        now: 0
      })
      expect(turn.handled).toBe(true)
      expect(turn.tasks.map((task) => task.id)).toEqual(['rem-mom', 'rem-water', 'timer-oven', 'timer-laundry'])
      expect(turn.memory.notes).toContain('call mom')
      expect(turn.pendingTaskCancel?.candidates.map((task) => task.id)).toEqual(['rem-mom', 'rem-water'])
      expect(turn.reply.toLowerCase()).toMatch(/which one/)
      expect(turn.reply.toLowerCase()).toContain('call mom')
      expect(turn.reply.toLowerCase()).toContain('water plants')
      expect(turn.reply.toLowerCase()).not.toMatch(/cancelled/)
    })

    it('asks which timer when two exist, and does not cancel either', () => {
      const turn = handleHabitatTurn({
        text: 'forget the timer',
        memory: seedMemory(),
        tasks: seedTasks(),
        now: 0
      })
      expect(turn.tasks).toHaveLength(4)
      expect(turn.pendingTaskCancel?.candidates.map((task) => task.id)).toEqual(['timer-oven', 'timer-laundry'])
      expect(turn.reply.toLowerCase()).toMatch(/which one/)
      expect(turn.reply.toLowerCase()).toContain('oven')
      expect(turn.reply.toLowerCase()).toContain('laundry')
    })

    it('"forget the reminders note" asks which reminder instead of cancelling the earliest', () => {
      const turn = handleHabitatTurn({
        text: 'forget the reminders note',
        memory: seedMemory(),
        tasks: seedTasks(),
        now: 0
      })
      expect(turn.tasks.map((task) => task.id)).toEqual(['rem-mom', 'rem-water', 'timer-oven', 'timer-laundry'])
      expect(turn.memory.notes).toContain('call mom')
      expect(turn.pendingTaskCancel?.candidates).toHaveLength(2)
      expect(turn.reply.toLowerCase()).toMatch(/which one/)
    })

    it('still asks to confirm when only one matching task exists', () => {
      const tasks: HabitatTask[] = [
        { id: 'rem-mom', kind: 'reminder', dueAt: 10 * 60_000, prompt: 'call mom', createdAt: 0 }
      ]
      const turn = handleHabitatTurn({
        text: 'forget the reminder',
        memory: seedMemory(),
        tasks,
        now: 0
      })
      expect(turn.tasks).toEqual(tasks)
      expect(turn.pendingTaskCancel?.candidates).toHaveLength(1)
      expect(turn.reply.toLowerCase()).toMatch(/shall ordis cancel/)
      expect(turn.reply.toLowerCase()).toContain('call mom')
      expect(turn.reply.toLowerCase()).not.toMatch(/cancelled/)
    })

    it('yes after a single-task confirm cancels that task and leaves memory notes intact', () => {
      const tasks: HabitatTask[] = [
        { id: 'rem-mom', kind: 'reminder', dueAt: 10 * 60_000, prompt: 'call mom', createdAt: 0 }
      ]
      const ask = handleHabitatTurn({
        text: 'forget the reminder',
        memory: seedMemory(),
        tasks,
        now: 0
      })
      const yes = handleHabitatTurn({
        text: 'yes',
        memory: ask.memory,
        tasks: ask.tasks,
        now: 1,
        pendingTaskCancel: ask.pendingTaskCancel
      })
      expect(yes.tasks).toEqual([])
      expect(yes.memory.notes).toContain('call mom')
      expect(yes.memory.lastForgotten?.tasks?.map((task) => task.id)).toEqual(['rem-mom'])
      expect(yes.pendingTaskCancel).toBeUndefined()
      expect(yes.reply.toLowerCase()).toMatch(/cancelled/)
      expect(yes.reply.toLowerCase()).toMatch(/undo/)
    })

    it('keep it after a single-task confirm leaves the task in place', () => {
      const tasks: HabitatTask[] = [
        { id: 'rem-mom', kind: 'reminder', dueAt: 10 * 60_000, prompt: 'call mom', createdAt: 0 }
      ]
      const ask = handleHabitatTurn({
        text: 'forget the reminder',
        memory: seedMemory(),
        tasks,
        now: 0
      })
      const keep = handleHabitatTurn({
        text: 'keep it',
        memory: ask.memory,
        tasks: ask.tasks,
        now: 1,
        pendingTaskCancel: ask.pendingTaskCancel
      })
      expect(keep.tasks).toEqual(tasks)
      expect(keep.memory.lastForgotten).toBeUndefined()
      expect(keep.pendingTaskCancel).toBeUndefined()
      expect(keep.reply.toLowerCase()).toMatch(/kept/)
    })

    it('naming one candidate after a multi-task prompt cancels only that task', () => {
      const ask = handleHabitatTurn({
        text: 'forget the reminder',
        memory: seedMemory(),
        tasks: seedTasks(),
        now: 0
      })
      const named = handleHabitatTurn({
        text: 'water plants',
        memory: ask.memory,
        tasks: ask.tasks,
        now: 1,
        pendingTaskCancel: ask.pendingTaskCancel
      })
      expect(named.tasks.map((task) => task.id)).toEqual(['rem-mom', 'timer-oven', 'timer-laundry'])
      expect(named.memory.lastForgotten?.tasks?.map((task) => task.prompt)).toEqual(['water plants'])
      expect(named.reply.toLowerCase()).toMatch(/cancelled/)
    })

    it('yes with more than one candidate asks again and cancels nothing', () => {
      const ask = handleHabitatTurn({
        text: 'forget the reminder',
        memory: seedMemory(),
        tasks: seedTasks(),
        now: 0
      })
      const yes = handleHabitatTurn({
        text: 'yes',
        memory: ask.memory,
        tasks: ask.tasks,
        now: 1,
        pendingTaskCancel: ask.pendingTaskCancel
      })
      expect(yes.tasks).toHaveLength(4)
      expect(yes.pendingTaskCancel?.candidates).toHaveLength(2)
      expect(yes.reply.toLowerCase()).toMatch(/which one/)
    })

    it('a miss when no reminders exist does not delete notes', () => {
      const turn = handleHabitatTurn({
        text: 'forget the reminder',
        memory: seedMemory(),
        tasks: [{ id: 'timer-oven', kind: 'timer', dueAt: 5 * 60_000, prompt: 'oven', createdAt: 0 }],
        now: 0
      })
      expect(turn.tasks).toHaveLength(1)
      expect(turn.memory.notes).toContain('call mom')
      expect(turn.pendingTaskCancel).toBeUndefined()
      expect(turn.reply.toLowerCase()).toMatch(/no pending/)
    })

    it('"cancel the reminder" still cancels the earliest reminder (forget-only change)', () => {
      const turn = handleHabitatTurn({
        text: 'cancel the reminder',
        memory: seedMemory(),
        tasks: seedTasks(),
        now: 0
      })
      expect(turn.tasks.map((task) => task.id)).toEqual(['rem-water', 'timer-oven', 'timer-laundry'])
      expect(turn.pendingTaskCancel).toBeUndefined()
      expect(turn.memory.lastForgotten).toBeUndefined()
      expect(turn.reply.toLowerCase()).toMatch(/cancelled/)
      expect(turn.reply.toLowerCase()).not.toMatch(/undo/)
    })
  })

  describe('forget-cancelled tasks are undoable', () => {
    it('undo restores a named forget-cancel, including across serialize', () => {
      const forgot = handleHabitatTurn({
        text: 'forget about the reminder to call mom',
        memory: seedMemory(),
        tasks: seedTasks(),
        now: 5
      })
      expect(forgot.tasks.map((task) => task.id)).not.toContain('rem-mom')
      expect(forgot.memory.lastForgotten?.tasks?.[0]?.prompt).toBe('call mom')

      const undone = handleHabitatTurn({
        text: 'undo',
        memory: forgot.memory,
        tasks: forgot.tasks,
        now: 6
      })
      expect(undone.tasks.map((task) => task.id)).toContain('rem-mom')
      expect(undone.tasks.find((task) => task.id === 'rem-mom')?.prompt).toBe('call mom')
      expect(undone.memory.lastForgotten).toBeUndefined()
      expect(undone.reply.toLowerCase()).toMatch(/restored/)
      expect(undone.reply.toLowerCase()).toContain('call mom')

      const again = handleHabitatTurn({
        text: 'forget about the reminder to call mom',
        memory: seedMemory(),
        tasks: seedTasks(),
        now: 7
      })
      const reloaded = parseMemoryJson(serializeMemoryJson(again.memory))
      const restored = handleHabitatTurn({
        text: 'undo',
        memory: reloaded,
        tasks: again.tasks,
        now: 8
      })
      expect(restored.tasks.find((task) => task.id === 'rem-mom')).toMatchObject({
        kind: 'reminder',
        prompt: 'call mom',
        dueAt: 10 * 60_000
      })
    })
  })

  describe('N8: trailing punctuation in the "to …" form still matches', () => {
    it('cancels "call mom" for "Forget about the reminder to call mom!"', () => {
      const turn = handleHabitatTurn({
        text: 'Forget about the reminder to call mom!',
        memory: seedMemory(),
        tasks: seedTasks(),
        now: 0
      })
      expect(turn.tasks.map((task) => task.id)).not.toContain('rem-mom')
      expect(turn.tasks.map((task) => task.id)).toContain('rem-water')
      expect(turn.memory.notes).toContain('call mom')
      expect(turn.reply.toLowerCase()).toMatch(/cancelled/)
    })
  })

  describe('N3: a single-token needle asks before deleting a multi-word item', () => {
    it('asks to confirm "forget mom" before deleting the note "call mom"', () => {
      const turn = handleHabitatTurn({
        text: 'forget mom',
        memory: seedMemory(),
        tasks: [],
        now: 0
      })
      expect(turn.memory.notes).toContain('call mom')
      expect(turn.pendingForget?.candidates.map((item) => item.text)).toEqual(['call mom'])
      expect(turn.reply.toLowerCase()).toMatch(/shall ordis forget/)
      const yes = handleHabitatTurn({
        text: 'yes',
        memory: turn.memory,
        tasks: [],
        now: 1,
        pendingForget: turn.pendingForget
      })
      expect(yes.memory.notes).not.toContain('call mom')
      expect(yes.memory.notes).toContain('stretch')
    })

    it('still immediately forgets a unique exact single-word match', () => {
      const stretch = handleHabitatTurn({
        text: 'forget stretch',
        memory: seedMemory(),
        tasks: [],
        now: 0
      })
      expect(stretch.memory.notes).not.toContain('stretch')
      expect(stretch.memory.notes).toContain('call mom')
      expect(stretch.pendingForget).toBeUndefined()

      const tea = handleHabitatTurn({
        text: 'forget that I like tea',
        memory: seedMemory(),
        tasks: [],
        now: 0
      })
      expect(tea.memory.likes).not.toContain('tea')
      expect(tea.pendingForget).toBeUndefined()
    })
  })

  it('main intercepts a pending task-cancel confirm before "log it" proposals (source guard)', () => {
    const main = readFileSync(join(root, 'src/main/index.ts'), 'utf8')
    const taskConfirmAt = main.indexOf('handleTaskCancelConfirmTurn(')
    const proposalAt = main.indexOf('handleProposalTurn(trimmed, { memory, pending: pendingProposals })')
    const habitatAt = main.indexOf('handleHabitatTurn({')
    expect(taskConfirmAt).toBeGreaterThan(0)
    expect(proposalAt).toBeGreaterThan(taskConfirmAt)
    expect(habitatAt).toBeGreaterThan(proposalAt)
    expect(main).toContain('pendingTaskCancel')
  })
})
