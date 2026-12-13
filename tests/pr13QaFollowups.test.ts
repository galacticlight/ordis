import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  handleHabitatTurn,
  handleTaskCancelConfirmTurn,
  isPendingTaskCancelActive,
  PENDING_TASK_CANCEL_TTL_MS,
  type HabitatTask,
  type PendingTaskCancel
} from '@shared/habitat/tasks'
import { createMemory, recordForgottenTasks } from '@shared/memory/operatorMemory'

function seedMemory() {
  return createMemory({ likes: ['tea'], notes: ['dock at dusk', 'stretch'] })
}

function seedTasks(): HabitatTask[] {
  return [
    { id: 'rem-mom', kind: 'reminder', dueAt: 10 * 60_000, prompt: 'call mom', createdAt: 0 },
    { id: 'rem-water', kind: 'reminder', dueAt: 20 * 60_000, prompt: 'water plants', createdAt: 0 },
    {
      id: 'rem-stretch',
      kind: 'reminder',
      dueAt: 30 * 60_000,
      prompt: 'stretch',
      createdAt: 0,
      recurrence: { cadence: 'weekdays', hour: 9, minute: 30 }
    },
    { id: 'timer-oven', kind: 'timer', dueAt: 5 * 60_000, prompt: 'oven', createdAt: 0 },
    { id: 'timer-laundry', kind: 'timer', dueAt: 15 * 60_000, prompt: 'laundry', createdAt: 0 }
  ]
}

const ids = (tasks: readonly HabitatTask[]) => tasks.map((task) => task.id)

describe('PR #13 QA follow-ups', () => {
  describe('F-1: undo de-duplication', () => {
    it('does not duplicate a forgotten task that is already live again when undo runs', () => {
      const forgot = handleHabitatTurn({
        text: 'forget about the reminder to call mom',
        memory: seedMemory(),
        tasks: seedTasks(),
        now: 5
      })
      expect(ids(forgot.tasks)).not.toContain('rem-mom')
      // The same task (same id) is live again before the undo, e.g. re-created or reloaded.
      const liveAgain: HabitatTask[] = [
        ...forgot.tasks,
        { id: 'rem-mom', kind: 'reminder', dueAt: 10 * 60_000, prompt: 'call mom', createdAt: 0 }
      ]
      const undone = handleHabitatTurn({ text: 'undo', memory: forgot.memory, tasks: liveAgain, now: 6 })
      expect(ids(undone.tasks).filter((id) => id === 'rem-mom')).toHaveLength(1)
      expect(undone.tasks).toHaveLength(liveAgain.length)
      expect(undone.memory.lastForgotten).toBeUndefined()
    })

    it('restores only the missing tasks when part of the forgotten batch is already live', () => {
      const batch = recordForgottenTasks(
        seedMemory(),
        [
          { id: 'timer-oven', kind: 'timer', dueAt: 5 * 60_000, prompt: 'oven', createdAt: 0 },
          { id: 'timer-laundry', kind: 'timer', dueAt: 15 * 60_000, prompt: 'laundry', createdAt: 0 }
        ],
        'forget the timers',
        1
      )
      const live: HabitatTask[] = [
        { id: 'timer-oven', kind: 'timer', dueAt: 5 * 60_000, prompt: 'oven', createdAt: 0 },
        { id: 'rem-mom', kind: 'reminder', dueAt: 10 * 60_000, prompt: 'call mom', createdAt: 0 }
      ]
      const undone = handleHabitatTurn({ text: 'undo', memory: batch, tasks: live, now: 2 })
      expect(ids(undone.tasks).filter((id) => id === 'timer-oven')).toHaveLength(1)
      expect(ids(undone.tasks).filter((id) => id === 'timer-laundry')).toHaveLength(1)
      expect(undone.tasks).toHaveLength(3)
    })
  })

  describe('F-1: recurrence survives undo', () => {
    it('restores a recurring reminder with its recurrence after a named forget and undo', () => {
      const forgot = handleHabitatTurn({
        text: 'forget the stretch reminder',
        memory: seedMemory(),
        tasks: seedTasks(),
        now: 5
      })
      expect(ids(forgot.tasks)).not.toContain('rem-stretch')
      expect(forgot.memory.lastForgotten?.tasks?.[0]?.recurrence).toEqual({ cadence: 'weekdays', hour: 9, minute: 30 })
      const undone = handleHabitatTurn({ text: 'undo', memory: forgot.memory, tasks: forgot.tasks, now: 6 })
      expect(undone.tasks.find((task) => task.id === 'rem-stretch')).toEqual({
        id: 'rem-stretch',
        kind: 'reminder',
        dueAt: 30 * 60_000,
        prompt: 'stretch',
        createdAt: 0,
        recurrence: { cadence: 'weekdays', hour: 9, minute: 30 }
      })
    })

    it('restores recurrence after a confirmed generic forget ("forget the reminder" -> name it -> undo)', () => {
      const ask = handleHabitatTurn({ text: 'forget the reminder', memory: seedMemory(), tasks: seedTasks(), now: 1 })
      expect(ask.pendingTaskCancel?.candidates).toHaveLength(3)
      const named = handleHabitatTurn({
        text: 'stretch',
        memory: ask.memory,
        tasks: ask.tasks,
        now: 2,
        pendingTaskCancel: ask.pendingTaskCancel
      })
      expect(ids(named.tasks)).not.toContain('rem-stretch')
      const undone = handleHabitatTurn({ text: 'undo', memory: named.memory, tasks: named.tasks, now: 3 })
      expect(undone.tasks.find((task) => task.id === 'rem-stretch')?.recurrence).toEqual({
        cadence: 'weekdays',
        hour: 9,
        minute: 30
      })
    })
  })

  describe('F-1: the main-process pending task-cancel confirm branch', () => {
    const main = readFileSync(join(process.cwd(), 'src/main/index.ts'), 'utf8')

    it('gates the pending confirm on isPendingTaskCancelActive(pendingTaskCancel, ...) and nothing constant', () => {
      const start = main.indexOf('async function runChat(')
      expect(start).toBeGreaterThan(0)
      const body = main.slice(start)
      const call = body.indexOf('handleTaskCancelConfirmTurn(')
      expect(call).toBeGreaterThan(0)
      const before = body.slice(0, call)
      const ifAt = before.lastIndexOf('\n  if (')
      expect(ifAt).toBeGreaterThan(0)
      const condition = before.slice(ifAt + 1, before.indexOf('{', ifAt)).trim()
      // Kills QA mutation J (condition replaced by `if (false)`) and any other constant or unrelated guard.
      expect(condition).toMatch(/^if \(isPendingTaskCancelActive\(pendingTaskCancel, Date\.now\(\)\)\)$/)
      expect(main).toMatch(/\bisPendingTaskCancelActive,\n/)
      // The confirm answer is consumed (returns) only inside that branch.
      const branch = body.slice(ifAt, call + 1500)
      expect(branch).toContain('pendingTaskCancel = cancelTurn.pending')
    })

    it('isPendingTaskCancelActive is true only for a live, non-empty, unexpired pending confirm', () => {
      const pending: PendingTaskCancel = { kind: 'reminder', candidates: [seedTasks()[0]!], utterance: 'forget the reminder', askedAt: 1000 }
      expect(isPendingTaskCancelActive(pending, 1000)).toBe(true)
      expect(isPendingTaskCancelActive(pending, 1000 + PENDING_TASK_CANCEL_TTL_MS - 1)).toBe(true)
      expect(isPendingTaskCancelActive(pending, 1000 + PENDING_TASK_CANCEL_TTL_MS)).toBe(false)
      expect(isPendingTaskCancelActive(undefined, 1000)).toBe(false)
      expect(isPendingTaskCancelActive({ ...pending, candidates: [] }, 1000)).toBe(false)
    })

    it('routes a confirm answer through handleTaskCancelConfirmTurn while the pending confirm is live', () => {
      const ask = handleHabitatTurn({ text: 'forget the reminder', memory: seedMemory(), tasks: seedTasks(), now: 1000 })
      const pending = ask.pendingTaskCancel
      expect(isPendingTaskCancelActive(pending, 2000)).toBe(true)
      const named = handleTaskCancelConfirmTurn('water plants', ask.memory, ask.tasks, pending, 2000)
      expect(named.handled).toBe(true)
      expect(ids(named.tasks)).not.toContain('rem-water')
      expect(ids(named.tasks)).toContain('rem-mom')
      expect(named.pending).toBeUndefined()
    })
  })

  describe('F-2: tasks.ts keeps trailing ! and ? in stored prompts, N8 still matches', () => {
    it('stores "stretch!" from "set a timer for 5 minutes to stretch!"', () => {
      const turn = handleHabitatTurn({ text: 'set a timer for 5 minutes to stretch!', memory: seedMemory(), tasks: [], now: 0 })
      expect(turn.tasks.map((task) => task.prompt)).toEqual(['stretch!'])
    })

    it('stores "check the oven?" from "remind me in 20 minutes to check the oven?"', () => {
      const turn = handleHabitatTurn({
        text: 'remind me in 20 minutes to check the oven?',
        memory: seedMemory(),
        tasks: [],
        now: 0
      })
      expect(turn.tasks.map((task) => task.prompt)).toEqual(['check the oven?'])
    })

    it('still strips trailing sentence punctuation . , ; from prompts', () => {
      const turn = handleHabitatTurn({ text: 'remind me in 20 minutes to call mom.', memory: seedMemory(), tasks: [], now: 0 })
      expect(turn.tasks.map((task) => task.prompt)).toEqual(['call mom'])
    })

    it.each(['Forget about the reminder to call mom!', 'forget the reminder to call mom?', 'forget the call mom reminder!'])(
      'N8: %s still cancels only "call mom"',
      (text) => {
        const turn = handleHabitatTurn({ text, memory: seedMemory(), tasks: seedTasks(), now: 0 })
        expect(ids(turn.tasks)).not.toContain('rem-mom')
        expect(turn.tasks).toHaveLength(4)
        expect(turn.reply.toLowerCase()).toMatch(/cancelled/)
      }
    )
  })

  describe('N-1: an unanswered pending task-cancel confirm expires', () => {
    const T0 = 1_000_000

    function ask() {
      const turn = handleHabitatTurn({ text: 'forget the reminder', memory: seedMemory(), tasks: seedTasks(), now: T0 })
      expect(turn.pendingTaskCancel?.askedAt).toBe(T0)
      return turn
    }

    it('uses a 2 minute TTL', () => {
      expect(PENDING_TASK_CANCEL_TTL_MS).toBe(120_000)
    })

    it('still answers a named confirm just before the TTL', () => {
      const a = ask()
      const named = handleHabitatTurn({
        text: 'water plants',
        memory: a.memory,
        tasks: a.tasks,
        now: T0 + PENDING_TASK_CANCEL_TTL_MS - 1,
        pendingTaskCancel: a.pendingTaskCancel
      })
      expect(ids(named.tasks)).not.toContain('rem-water')
    })

    it('does not treat a late name as a confirm answer once the TTL has passed', () => {
      const a = ask()
      const late = handleHabitatTurn({
        text: 'water plants',
        memory: a.memory,
        tasks: a.tasks,
        now: T0 + PENDING_TASK_CANCEL_TTL_MS,
        pendingTaskCancel: a.pendingTaskCancel
      })
      expect(ids(late.tasks)).toEqual(ids(a.tasks))
      expect(late.memory.lastForgotten).toBeUndefined()
      expect(late.pendingTaskCancel).toBeUndefined()
    })

    it('a late "yes" on an expired single-task confirm cancels nothing', () => {
      const single: HabitatTask[] = [{ id: 'timer-oven', kind: 'timer', dueAt: 5 * 60_000, prompt: 'oven', createdAt: 0 }]
      const a = handleHabitatTurn({ text: 'forget the timer', memory: seedMemory(), tasks: single, now: T0 })
      expect(a.pendingTaskCancel?.candidates).toHaveLength(1)
      const late = handleTaskCancelConfirmTurn('yes', a.memory, a.tasks, a.pendingTaskCancel, T0 + PENDING_TASK_CANCEL_TTL_MS + 5)
      expect(late.handled).toBe(false)
      expect(late.pending).toBeUndefined()
      expect(late.tasks).toEqual(single)
      const routed = handleHabitatTurn({
        text: 'yes',
        memory: a.memory,
        tasks: a.tasks,
        now: T0 + PENDING_TASK_CANCEL_TTL_MS + 5,
        pendingTaskCancel: a.pendingTaskCancel
      })
      expect(routed.tasks).toEqual(single)
      expect(routed.memory.lastForgotten).toBeUndefined()
    })

    it('re-asking ("yes" with several candidates) restarts the TTL from the re-ask', () => {
      const a = ask()
      const reaskAt = T0 + 60_000
      const reask = handleTaskCancelConfirmTurn('yes', a.memory, a.tasks, a.pendingTaskCancel, reaskAt)
      expect(reask.handled).toBe(true)
      expect(reask.pending?.askedAt).toBe(reaskAt)
      expect(isPendingTaskCancelActive(reask.pending, reaskAt + PENDING_TASK_CANCEL_TTL_MS - 1)).toBe(true)
    })

    it('a pending confirm without askedAt (from before expiry existed) stays live', () => {
      const legacy: PendingTaskCancel = { kind: 'reminder', candidates: [seedTasks()[0]!], utterance: 'forget the reminder' }
      expect(isPendingTaskCancelActive(legacy, Number.MAX_SAFE_INTEGER)).toBe(true)
    })
  })

  describe('N-2: undo wording when nothing was added back', () => {
    it('does not say "Restored" when every forgotten task is already live', () => {
      const forgot = handleHabitatTurn({
        text: 'forget about the reminder to call mom',
        memory: seedMemory(),
        tasks: seedTasks(),
        now: 5
      })
      const liveAgain: HabitatTask[] = [
        ...forgot.tasks,
        { id: 'rem-mom', kind: 'reminder', dueAt: 10 * 60_000, prompt: 'call mom', createdAt: 0 }
      ]
      const undone = handleHabitatTurn({ text: 'undo', memory: forgot.memory, tasks: liveAgain, now: 6 })
      expect(undone.reply).not.toMatch(/restored/i)
      expect(undone.reply).toBe('There is nothing recent to restore, Operator.')
    })

    it('still says "Restored" when the task really is added back', () => {
      const forgot = handleHabitatTurn({
        text: 'forget about the reminder to call mom',
        memory: seedMemory(),
        tasks: seedTasks(),
        now: 5
      })
      const undone = handleHabitatTurn({ text: 'undo', memory: forgot.memory, tasks: forgot.tasks, now: 6 })
      expect(undone.reply).toMatch(/^Restored, Operator./)
    })
  })
})
