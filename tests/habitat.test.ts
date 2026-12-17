import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createMemory, forgetFromUtterance, ingestOperatorUtterance, isForgetQuery, recallSpeech } from '@shared/memory/operatorMemory'
import { isClean } from '@shared/personality/traps'
import {
  advanceRecurringTask,
  createTaskClock,
  formatFireLine,
  formatFoundryReply,
  formatStatusReply,
  formatStewardInventory,
  handleHabitatTurn,
  isHelpQuery,
  isStatusQuery,
  isSnoozeQuery,
  isRescheduleQuery,
  isRenameQuery,
  MAX_PENDING_TASKS,
  MAX_SNOOZE_MS,
  MORNING_HOUR,
  nextClockDue,
  nextRecurrenceDue,
  parseSchedule,
  takeDue,
  playbackAllowed,
  reminderFireSteps,
  type HabitatTask
} from '@shared/habitat/tasks'

const root = process.cwd()
const emptyKey = { apiKey: '', apiBaseUrl: '' }

describe('unharbored habitat tasks', () => {
  it('persists remember, timer, and reminder with an empty api key', () => {
    expect(emptyKey.apiKey).toBe('')
    const remember = handleHabitatTurn({
      text: 'remember that I like tea',
      memory: createMemory(),
      tasks: [],
      now: 0
    })
    expect(remember.handled).toBe(true)
    expect(remember.memory.likes).toContain('tea')
    expect(isClean(remember.reply)).toBe(true)
    expect(remember.reply).toMatch(/Operator/)

    const timer = handleHabitatTurn({
      text: 'timer 5 minutes',
      memory: remember.memory,
      tasks: [],
      now: 1_000,
      id: () => 'timer-1'
    })
    expect(timer.handled).toBe(true)
    expect(timer.tasks).toHaveLength(1)
    expect(timer.tasks[0]?.kind).toBe('timer')
    expect(timer.tasks[0]?.dueAt).toBe(1_000 + 5 * 60_000)

    const reminder = handleHabitatTurn({
      text: 'remind me in 10 minutes to stretch',
      memory: remember.memory,
      tasks: timer.tasks,
      now: 1_000,
      id: () => 'rem-1'
    })
    expect(reminder.handled).toBe(true)
    expect(reminder.tasks).toHaveLength(2)
    expect(reminder.tasks[1]?.kind).toBe('reminder')
    expect(reminder.tasks[1]?.prompt.toLowerCase()).toContain('stretch')
    expect(reminder.tasks[1]?.dueAt).toBe(1_000 + 10 * 60_000)
  })

  it('lists the foundry and cancels a named reminder with an empty api key', () => {
    expect(emptyKey.apiKey).toBe('')
    const memory = createMemory()
    const pending: HabitatTask[] = [
      { id: 'timer-1', kind: 'timer', dueAt: 5 * 60_000, prompt: '', createdAt: 0 },
      { id: 'rem-1', kind: 'reminder', dueAt: 10 * 60_000, prompt: 'stretch', createdAt: 0 },
      { id: 'rem-2', kind: 'reminder', dueAt: 15 * 60_000, prompt: 'tea', createdAt: 0 }
    ]
    const foundry = handleHabitatTurn({
      text: "what's on the foundry",
      memory,
      tasks: pending,
      now: 0
    })
    expect(foundry.handled).toBe(true)
    expect(foundry.tasks).toHaveLength(3)
    expect(foundry.reply).toMatch(/Operator/)
    expect(foundry.reply).toMatch(/Ordis/)
    expect(foundry.reply.toLowerCase()).toContain('foundry')
    expect(foundry.reply.toLowerCase()).toContain('stretch')
    expect(foundry.reply.toLowerCase()).toContain('tea')
    expect(foundry.reply.toLowerCase()).toContain('timer')
    expect(isClean(foundry.reply)).toBe(true)

    const timers = handleHabitatTurn({
      text: 'what timers',
      memory,
      tasks: pending,
      now: 0
    })
    expect(timers.handled).toBe(true)
    expect(timers.tasks).toHaveLength(3)
    expect(timers.reply.toLowerCase()).toContain('timer')
    expect(timers.reply.toLowerCase()).not.toContain('stretch')
    expect(isClean(timers.reply)).toBe(true)

    const reminders = handleHabitatTurn({
      text: 'list reminders',
      memory,
      tasks: pending,
      now: 0
    })
    expect(reminders.handled).toBe(true)
    expect(reminders.reply.toLowerCase()).toContain('stretch')
    expect(reminders.reply.toLowerCase()).toContain('tea')
    expect(isClean(reminders.reply)).toBe(true)

    const empty = handleHabitatTurn({
      text: "what's on the foundry",
      memory,
      tasks: [],
      now: 0
    })
    expect(empty.handled).toBe(true)
    expect(empty.tasks).toHaveLength(0)
    expect(empty.reply.toLowerCase()).toMatch(/quiet|no pending/)
    expect(empty.reply).toMatch(/Operator/)
    expect(isClean(empty.reply)).toBe(true)

    const named = handleHabitatTurn({
      text: 'cancel the stretch reminder',
      memory,
      tasks: pending,
      now: 0
    })
    expect(named.handled).toBe(true)
    expect(named.tasks.map((task) => task.id)).toEqual(['timer-1', 'rem-2'])
    expect(named.reply).toMatch(/Operator/)
    expect(named.reply.toLowerCase()).toContain('cancel')
    expect(isClean(named.reply)).toBe(true)

    const allTimers = handleHabitatTurn({
      text: 'cancel all timers',
      memory,
      tasks: named.tasks,
      now: 0
    })
    expect(allTimers.handled).toBe(true)
    expect(allTimers.tasks).toEqual([{ id: 'rem-2', kind: 'reminder', dueAt: 15 * 60_000, prompt: 'tea', createdAt: 0 }])
    expect(isClean(allTimers.reply)).toBe(true)

    const yaml = readFileSync(join(root, 'personality/ordis.v1.yaml'), 'utf8')
    expect(yaml).toMatch(/list_tasks/)
    expect(yaml).toMatch(/on the foundry/)
    expect(yaml).toMatch(/list what is on the foundry/)
    expect(yaml).toMatch(/cancel a named one/)

    const spelled = handleHabitatTurn({
      text: 'what is on the foundry',
      memory,
      tasks: pending,
      now: 0
    })
    expect(spelled.handled).toBe(true)
    expect(spelled.reply.toLowerCase()).toContain('stretch')
    expect(isClean(spelled.reply)).toBe(true)
  })

  it('reports pending timer status for soonest and named with an empty api key', () => {
    expect(emptyKey.apiKey).toBe('')
    const memory = createMemory()
    const pending: HabitatTask[] = [
      { id: 'timer-1', kind: 'timer', dueAt: 5 * 60_000, prompt: '', createdAt: 0 },
      { id: 'rem-1', kind: 'reminder', dueAt: 10 * 60_000, prompt: 'stretch', createdAt: 0 },
      { id: 'rem-2', kind: 'reminder', dueAt: 15 * 60_000, prompt: 'tea', createdAt: 0 }
    ]

    expect(isStatusQuery('how long left on the timer')).toBe(true)
    expect(isStatusQuery('when is the stretch reminder')).toBe(true)
    expect(isStatusQuery('timer status')).toBe(true)
    expect(isStatusQuery("what's left on the foundry")).toBe(true)
    expect(isStatusQuery('status')).toBe(false)
    expect(isStatusQuery("what's on the foundry")).toBe(false)

    const soonest = handleHabitatTurn({
      text: 'how long left on the timer',
      memory,
      tasks: pending,
      now: 0
    })
    expect(soonest.handled).toBe(true)
    expect(soonest.tasks).toHaveLength(3)
    expect(soonest.reply).toMatch(/Operator/)
    expect(soonest.reply.toLowerCase()).toContain('timer')
    expect(soonest.reply.toLowerCase()).toMatch(/5 minutes|in 5 minute/)
    expect(soonest.reply.toLowerCase()).not.toContain('stretch')
    expect(isClean(soonest.reply)).toBe(true)

    const foundryLeft = handleHabitatTurn({
      text: "what's left on the foundry",
      memory,
      tasks: pending,
      now: 0
    })
    expect(foundryLeft.handled).toBe(true)
    expect(foundryLeft.reply.toLowerCase()).toContain('timer')
    expect(foundryLeft.reply.toLowerCase()).toMatch(/5 minutes|in 5 minute/)
    expect(isClean(foundryLeft.reply)).toBe(true)

    const named = handleHabitatTurn({
      text: 'when is the stretch reminder',
      memory,
      tasks: pending,
      now: 0
    })
    expect(named.handled).toBe(true)
    expect(named.tasks).toHaveLength(3)
    expect(named.reply).toMatch(/Operator/)
    expect(named.reply.toLowerCase()).toContain('stretch')
    expect(named.reply.toLowerCase()).toContain('reminder')
    expect(named.reply.toLowerCase()).toMatch(/10 minutes|in 10 minute/)
    expect(named.reply.toLowerCase()).not.toContain('tea')
    expect(isClean(named.reply)).toBe(true)

    const timerStatus = handleHabitatTurn({
      text: 'timer status',
      memory,
      tasks: pending,
      now: 0
    })
    expect(timerStatus.handled).toBe(true)
    expect(timerStatus.reply.toLowerCase()).toContain('timer')
    expect(timerStatus.reply.toLowerCase()).toMatch(/5 minutes|in 5 minute/)
    expect(isClean(timerStatus.reply)).toBe(true)

    const empty = handleHabitatTurn({
      text: 'timer status',
      memory,
      tasks: [],
      now: 0
    })
    expect(empty.handled).toBe(true)
    expect(empty.reply.toLowerCase()).toMatch(/no pending|quiet/)
    expect(empty.reply).toMatch(/Operator/)
    expect(isClean(empty.reply)).toBe(true)

    const miss = handleHabitatTurn({
      text: 'when is the coffee reminder',
      memory,
      tasks: pending,
      now: 0
    })
    expect(miss.handled).toBe(true)
    expect(miss.tasks).toHaveLength(3)
    expect(miss.reply.toLowerCase()).toMatch(/no pending/)
    expect(isClean(miss.reply)).toBe(true)

    const yaml = readFileSync(join(root, 'personality/ordis.v1.yaml'), 'utf8')
    expect(yaml).toMatch(/task_status/)
    expect(yaml).toMatch(/how long is left/)
    expect(yaml).toMatch(/timer status/)
  })

  it('snoozes named and soonest pending tasks with an empty api key', () => {
    expect(emptyKey.apiKey).toBe('')
    const memory = createMemory()
    const pending: HabitatTask[] = [
      { id: 'timer-1', kind: 'timer', dueAt: 5 * 60_000, prompt: '', createdAt: 0 },
      { id: 'rem-1', kind: 'reminder', dueAt: 10 * 60_000, prompt: 'stretch', createdAt: 0 },
      { id: 'rem-2', kind: 'reminder', dueAt: 15 * 60_000, prompt: 'tea', createdAt: 0 }
    ]

    expect(isSnoozeQuery('snooze the timer 5 minutes')).toBe(true)
    expect(isSnoozeQuery('postpone the stretch reminder 10 minutes')).toBe(true)
    expect(isSnoozeQuery('push the reminder back 2 minutes')).toBe(true)
    expect(isSnoozeQuery('snooze the timer')).toBe(false)
    expect(isSnoozeQuery('cancel the timer')).toBe(false)

    const named = handleHabitatTurn({
      text: 'postpone the stretch reminder 10 minutes',
      memory,
      tasks: pending,
      now: 0
    })
    expect(named.handled).toBe(true)
    expect(named.tasks.find((task) => task.id === 'rem-1')?.dueAt).toBe(20 * 60_000)
    expect(named.tasks.find((task) => task.id === 'rem-2')?.dueAt).toBe(15 * 60_000)
    expect(named.tasks.find((task) => task.id === 'timer-1')?.dueAt).toBe(5 * 60_000)
    expect(named.reply).toMatch(/Operator/)
    expect(named.reply.toLowerCase()).toMatch(/postpon|snooz/)
    expect(named.reply.toLowerCase()).toContain('stretch')
    expect(named.reply.toLowerCase()).toMatch(/20 minutes|in 20 minute/)
    expect(named.reply.toLowerCase()).not.toContain('tea')
    expect(isClean(named.reply)).toBe(true)

    const soonest = handleHabitatTurn({
      text: 'snooze the timer 5 minutes',
      memory,
      tasks: named.tasks,
      now: 0
    })
    expect(soonest.handled).toBe(true)
    expect(soonest.tasks.find((task) => task.id === 'timer-1')?.dueAt).toBe(10 * 60_000)
    expect(soonest.reply).toMatch(/Operator/)
    expect(soonest.reply.toLowerCase()).toContain('timer')
    expect(soonest.reply.toLowerCase()).toMatch(/10 minutes|in 10 minute/)
    expect(isClean(soonest.reply)).toBe(true)

    const push = handleHabitatTurn({
      text: 'push the reminder back 2 minutes',
      memory,
      tasks: soonest.tasks,
      now: 0
    })
    expect(push.handled).toBe(true)
    expect(push.tasks.find((task) => task.id === 'rem-2')?.dueAt).toBe(17 * 60_000)
    expect(push.tasks.find((task) => task.id === 'rem-1')?.dueAt).toBe(20 * 60_000)
    expect(push.reply.toLowerCase()).toContain('tea')
    expect(push.reply.toLowerCase()).toMatch(/17 minutes|in 17 minute/)
    expect(isClean(push.reply)).toBe(true)

    const empty = handleHabitatTurn({
      text: 'snooze the timer 5 minutes',
      memory,
      tasks: [],
      now: 0
    })
    expect(empty.handled).toBe(true)
    expect(empty.tasks).toHaveLength(0)
    expect(empty.reply.toLowerCase()).toMatch(/no pending/)
    expect(empty.reply).toMatch(/Operator/)
    expect(isClean(empty.reply)).toBe(true)

    const miss = handleHabitatTurn({
      text: 'postpone the coffee reminder 5 minutes',
      memory,
      tasks: pending,
      now: 0
    })
    expect(miss.handled).toBe(true)
    expect(miss.tasks).toHaveLength(3)
    expect(miss.reply.toLowerCase()).toMatch(/no pending/)
    expect(isClean(miss.reply)).toBe(true)

    const capped = handleHabitatTurn({
      text: 'snooze the timer 48 hours',
      memory,
      tasks: pending,
      now: 0
    })
    expect(capped.handled).toBe(true)
    expect(capped.tasks.find((task) => task.id === 'timer-1')?.dueAt).toBe(5 * 60_000 + MAX_SNOOZE_MS)
    expect(capped.reply.toLowerCase()).toMatch(/day|capped|24/)
    expect(isClean(capped.reply)).toBe(true)

    const yaml = readFileSync(join(root, 'personality/ordis.v1.yaml'), 'utf8')
    expect(yaml).toMatch(/snooze_task/)
    expect(yaml).toMatch(/postpone or snooze/)
    expect(yaml).toMatch(/push (?:the )?(?:.+ )?back|snooze/)
  })

  it('reschedules named pending tasks to a clock time with an empty api key', () => {
    expect(emptyKey.apiKey).toBe('')
    const memory = createMemory()
    const now = Date.parse('2026-08-29T02:35:00.000Z')
    const due3pm = nextClockDue(15, 0, now)
    const due530 = nextClockDue(17, 30, now)
    const pending: HabitatTask[] = [
      { id: 'timer-1', kind: 'timer', dueAt: now + 5 * 60_000, prompt: '', createdAt: now },
      { id: 'rem-1', kind: 'reminder', dueAt: now + 10 * 60_000, prompt: 'stretch', createdAt: now },
      { id: 'rem-2', kind: 'reminder', dueAt: now + 15 * 60_000, prompt: 'tea', createdAt: now }
    ]

    expect(isRescheduleQuery('move the stretch reminder to 3pm')).toBe(true)
    expect(isRescheduleQuery('reschedule the timer for 5:30 pm')).toBe(true)
    expect(isRescheduleQuery('set the stretch reminder to 3pm')).toBe(true)
    expect(isRescheduleQuery('remind me at 3pm to stretch')).toBe(false)
    expect(isRescheduleQuery('set a reminder at 3pm')).toBe(false)
    expect(isRescheduleQuery('snooze the timer 5 minutes')).toBe(false)

    const named = handleHabitatTurn({
      text: 'move the stretch reminder to 3pm',
      memory,
      tasks: pending,
      now
    })
    expect(named.handled).toBe(true)
    expect(named.tasks.find((task) => task.id === 'rem-1')?.dueAt).toBe(due3pm)
    expect(named.tasks.find((task) => task.id === 'rem-2')?.dueAt).toBe(now + 15 * 60_000)
    expect(named.tasks.find((task) => task.id === 'timer-1')?.dueAt).toBe(now + 5 * 60_000)
    expect(named.reply).toMatch(/Operator/)
    expect(named.reply.toLowerCase()).toMatch(/reschedul|moved|now due/)
    expect(named.reply.toLowerCase()).toContain('stretch')
    expect(named.reply.toLowerCase()).toMatch(/3\s*pm|at 3pm/)
    expect(named.reply.toLowerCase()).not.toContain('tea')
    expect(isClean(named.reply)).toBe(true)

    const setNamed = handleHabitatTurn({
      text: 'set the stretch reminder to 3pm',
      memory,
      tasks: pending,
      now
    })
    expect(setNamed.handled).toBe(true)
    expect(setNamed.tasks.find((task) => task.id === 'rem-1')?.dueAt).toBe(due3pm)
    expect(isClean(setNamed.reply)).toBe(true)

    const soonest = handleHabitatTurn({
      text: 'reschedule the timer for 5:30 pm',
      memory,
      tasks: pending,
      now
    })
    expect(soonest.handled).toBe(true)
    expect(soonest.tasks.find((task) => task.id === 'timer-1')?.dueAt).toBe(due530)
    expect(soonest.tasks.find((task) => task.id === 'rem-1')?.dueAt).toBe(now + 10 * 60_000)
    expect(soonest.reply).toMatch(/Operator/)
    expect(soonest.reply.toLowerCase()).toContain('timer')
    expect(soonest.reply.toLowerCase()).toMatch(/5:30\s*pm|at 5:30pm/)
    expect(isClean(soonest.reply)).toBe(true)

    const miss = handleHabitatTurn({
      text: 'move the coffee reminder to 3pm',
      memory,
      tasks: pending,
      now
    })
    expect(miss.handled).toBe(true)
    expect(miss.tasks).toHaveLength(3)
    expect(miss.tasks.find((task) => task.id === 'rem-1')?.dueAt).toBe(now + 10 * 60_000)
    expect(miss.reply.toLowerCase()).toMatch(/no pending/)
    expect(miss.reply).toMatch(/Operator/)
    expect(isClean(miss.reply)).toBe(true)

    const create = handleHabitatTurn({
      text: 'remind me at 3pm to stretch',
      memory,
      tasks: [],
      now,
      id: () => 'new-1'
    })
    expect(create.handled).toBe(true)
    expect(create.tasks).toHaveLength(1)
    expect(create.tasks[0]?.dueAt).toBe(due3pm)
    expect(create.tasks[0]?.prompt.toLowerCase()).toContain('stretch')
    expect(isClean(create.reply)).toBe(true)

    const yaml = readFileSync(join(root, 'personality/ordis.v1.yaml'), 'utf8')
    expect(yaml).toMatch(/reschedule_task/)
    expect(yaml).toMatch(/reschedule a named one to a clock time/)
    expect(yaml).toMatch(/move|reschedule/)
  })

  it('renames named and soonest pending tasks with an empty api key', () => {
    expect(emptyKey.apiKey).toBe('')
    const memory = createMemory()
    const pending: HabitatTask[] = [
      { id: 'timer-1', kind: 'timer', dueAt: 5 * 60_000, prompt: '', createdAt: 0 },
      { id: 'rem-1', kind: 'reminder', dueAt: 10 * 60_000, prompt: 'stretch', createdAt: 0 },
      { id: 'rem-2', kind: 'reminder', dueAt: 15 * 60_000, prompt: 'tea', createdAt: 0 }
    ]

    expect(isRenameQuery('rename the stretch reminder to yoga')).toBe(true)
    expect(isRenameQuery('call the timer focus')).toBe(true)
    expect(isRenameQuery('rename stretch to yoga')).toBe(true)
    expect(isRenameQuery('snooze the timer 5 minutes')).toBe(false)
    expect(isRenameQuery('cancel the timer')).toBe(false)

    const named = handleHabitatTurn({
      text: 'rename the stretch reminder to yoga',
      memory,
      tasks: pending,
      now: 0
    })
    expect(named.handled).toBe(true)
    expect(named.tasks.find((task) => task.id === 'rem-1')?.prompt).toBe('yoga')
    expect(named.tasks.find((task) => task.id === 'rem-2')?.prompt).toBe('tea')
    expect(named.tasks.find((task) => task.id === 'timer-1')?.prompt).toBe('')
    expect(named.tasks.find((task) => task.id === 'rem-1')?.dueAt).toBe(10 * 60_000)
    expect(named.reply).toMatch(/Operator/)
    expect(named.reply.toLowerCase()).toMatch(/renam/)
    expect(named.reply.toLowerCase()).toContain('yoga')
    expect(named.reply.toLowerCase()).toContain('reminder')
    expect(named.reply.toLowerCase()).not.toContain('tea')
    expect(isClean(named.reply)).toBe(true)

    const callTimer = handleHabitatTurn({
      text: 'call the timer focus',
      memory,
      tasks: named.tasks,
      now: 0
    })
    expect(callTimer.handled).toBe(true)
    expect(callTimer.tasks.find((task) => task.id === 'timer-1')?.prompt).toBe('focus')
    expect(callTimer.reply).toMatch(/Operator/)
    expect(callTimer.reply.toLowerCase()).toContain('focus')
    expect(callTimer.reply.toLowerCase()).toContain('timer')
    expect(isClean(callTimer.reply)).toBe(true)

    const bareRename = handleHabitatTurn({
      text: 'rename stretch to yoga',
      memory,
      tasks: pending,
      now: 0
    })
    expect(bareRename.handled).toBe(true)
    expect(bareRename.tasks.find((task) => task.id === 'rem-1')?.prompt).toBe('yoga')
    expect(bareRename.reply.toLowerCase()).toContain('yoga')
    expect(isClean(bareRename.reply)).toBe(true)

    const miss = handleHabitatTurn({
      text: 'rename the coffee reminder to latte',
      memory,
      tasks: pending,
      now: 0
    })
    expect(miss.handled).toBe(true)
    expect(miss.tasks).toHaveLength(3)
    expect(miss.tasks.find((task) => task.id === 'rem-1')?.prompt).toBe('stretch')
    expect(miss.reply.toLowerCase()).toMatch(/no pending/)
    expect(miss.reply).toMatch(/Operator/)
    expect(isClean(miss.reply)).toBe(true)

    const empty = handleHabitatTurn({
      text: 'call the timer focus',
      memory,
      tasks: [],
      now: 0
    })
    expect(empty.handled).toBe(true)
    expect(empty.tasks).toHaveLength(0)
    expect(empty.reply.toLowerCase()).toMatch(/no pending/)
    expect(empty.reply).toMatch(/Operator/)
    expect(isClean(empty.reply)).toBe(true)

    const yaml = readFileSync(join(root, 'personality/ordis.v1.yaml'), 'utf8')
    expect(yaml).toMatch(/rename_task/)
    expect(yaml).toMatch(/rename a named one/)
    expect(yaml).toMatch(/rename .+ to|call (?:the )?(?:timer|reminder)/)
  })


  it('refuses a duplicate named reminder already on the foundry with an empty api key', () => {
    expect(emptyKey.apiKey).toBe('')
    const memory = createMemory()
    const first = handleHabitatTurn({
      text: 'remind me in 10 minutes to stretch',
      memory,
      tasks: [],
      now: 0,
      id: () => 'rem-1'
    })
    expect(first.handled).toBe(true)
    expect(first.tasks).toHaveLength(1)
    expect(first.tasks[0]?.kind).toBe('reminder')
    expect(first.tasks[0]?.prompt.toLowerCase()).toContain('stretch')
    expect(first.reply).toMatch(/Operator/)
    expect(isClean(first.reply)).toBe(true)

    const second = handleHabitatTurn({
      text: 'remind me in 10 minutes to stretch',
      memory,
      tasks: first.tasks,
      now: 60_000,
      id: () => 'rem-2'
    })
    expect(second.handled).toBe(true)
    expect(second.tasks).toHaveLength(1)
    expect(second.tasks).toEqual(first.tasks)
    expect(second.reply.toLowerCase()).toMatch(/already/)
    expect(second.reply.toLowerCase()).toContain('foundry')
    expect(second.reply.toLowerCase()).toContain('stretch')
    expect(second.reply).toMatch(/Operator/)
    expect(second.reply.toLowerCase()).toMatch(/9 minutes|in 9 minute/)
    expect(isClean(second.reply)).toBe(true)

    const unnamed = handleHabitatTurn({
      text: 'timer 5 minutes',
      memory,
      tasks: [],
      now: 0,
      id: () => 'timer-1'
    })
    expect(unnamed.handled).toBe(true)
    expect(unnamed.tasks).toHaveLength(1)
    expect(unnamed.tasks[0]?.prompt).toBe('')

    const stacked = handleHabitatTurn({
      text: 'timer 5 minutes',
      memory,
      tasks: unnamed.tasks,
      now: 0,
      id: () => 'timer-2'
    })
    expect(stacked.handled).toBe(true)
    expect(stacked.tasks).toHaveLength(2)
    expect(stacked.tasks.every((task) => task.prompt === '')).toBe(true)

    const yaml = readFileSync(join(root, 'personality/ordis.v1.yaml'), 'utf8')
    expect(yaml).toMatch(/skip a duplicate named one already on the foundry/)
  })

  it('schedules every-morning recurring reminders, lists next fire, advances on fire, and cancels with an empty api key', () => {
    expect(emptyKey.apiKey).toBe('')
    const memory = createMemory()
    // Mon 8:00am PT — today's morning slot is not strictly after now, so next is Tue 8am PT.
    const now = Date.parse('2026-08-31T15:00:00.000Z')
    const created = handleHabitatTurn({
      text: 'every morning remind me to stretch',
      memory,
      tasks: [],
      now,
      id: () => 'rec-1'
    })
    expect(created.handled).toBe(true)
    expect(created.tasks).toHaveLength(1)
    expect(created.tasks[0]?.kind).toBe('reminder')
    expect(created.tasks[0]?.prompt.toLowerCase()).toContain('stretch')
    expect(created.tasks[0]?.recurrence).toEqual({
      cadence: 'daily',
      hour: MORNING_HOUR,
      minute: 0
    })
    const nextMorning = nextRecurrenceDue(
      { cadence: 'daily', hour: MORNING_HOUR, minute: 0 },
      now
    )
    expect(created.tasks[0]?.dueAt).toBe(nextMorning)
    expect(created.reply.toLowerCase()).toMatch(/recurr|every morning/)
    expect(created.reply).toMatch(/Operator/)
    expect(isClean(created.reply)).toBe(true)

    const listed = handleHabitatTurn({
      text: "what's on the foundry",
      memory,
      tasks: created.tasks,
      now
    })
    expect(listed.handled).toBe(true)
    expect(listed.tasks).toHaveLength(1)
    expect(listed.reply.toLowerCase()).toContain('stretch')
    expect(listed.reply.toLowerCase()).toMatch(/next|every morning|recurr/)
    expect(isClean(listed.reply)).toBe(true)

    const weekday = handleHabitatTurn({
      text: 'every weekday at 9am remind me to hydrate',
      memory,
      tasks: [],
      now,
      id: () => 'rec-wd'
    })
    expect(weekday.handled).toBe(true)
    expect(weekday.tasks[0]?.recurrence).toEqual({ cadence: 'weekdays', hour: 9, minute: 0 })
    expect(weekday.tasks[0]?.dueAt).toBe(
      nextRecurrenceDue({ cadence: 'weekdays', hour: 9, minute: 0 }, now)
    )
    expect(weekday.reply.toLowerCase()).toMatch(/weekday|recurr/)
    expect(isClean(weekday.reply)).toBe(true)

    const dup = handleHabitatTurn({
      text: 'every morning remind me to stretch',
      memory,
      tasks: created.tasks,
      now: now + 60_000,
      id: () => 'rec-2'
    })
    expect(dup.handled).toBe(true)
    expect(dup.tasks).toHaveLength(1)
    expect(dup.tasks).toEqual(created.tasks)
    expect(dup.reply.toLowerCase()).toMatch(/already/)
    expect(isClean(dup.reply)).toBe(true)

    vi.useFakeTimers()
    vi.setSystemTime(created.tasks[0]!.dueAt)
    const fired: HabitatTask[] = []
    let persisted: HabitatTask[] = []
    const clock = createTaskClock({
      now: () => Date.now(),
      setTimeout,
      clearTimeout: (id) => {
        clearTimeout(id as ReturnType<typeof setTimeout>)
      },
      persist: (tasks) => {
        persisted = tasks
      },
      onFire: (task) => fired.push(task)
    })
    clock.replace(created.tasks)
    expect(fired).toHaveLength(0)
    vi.advanceTimersByTime(0)
    expect(fired).toHaveLength(1)
    expect(fired[0]?.prompt.toLowerCase()).toContain('stretch')
    expect(fired[0]?.recurrence?.cadence).toBe('daily')
    expect(clock.snapshot()).toHaveLength(1)
    expect(persisted).toHaveLength(1)
    const advancedDue = nextRecurrenceDue(
      { cadence: 'daily', hour: MORNING_HOUR, minute: 0 },
      created.tasks[0]!.dueAt
    )
    expect(clock.snapshot()[0]?.dueAt).toBe(advancedDue)
    expect(clock.snapshot()[0]?.dueAt).toBeGreaterThan(created.tasks[0]!.dueAt)
    expect(advanceRecurringTask(created.tasks[0]!, created.tasks[0]!.dueAt).dueAt).toBe(
      advancedDue
    )
    const pendingAfterFire = clock.snapshot()
    clock.stop()
    vi.useRealTimers()

    const cleared = handleHabitatTurn({
      text: 'cancel the stretch reminder',
      memory,
      tasks: pendingAfterFire,
      now: advancedDue
    })
    expect(cleared.handled).toBe(true)
    expect(cleared.tasks).toHaveLength(0)
    expect(cleared.reply.toLowerCase()).toContain('cancel')
    expect(isClean(cleared.reply)).toBe(true)

    const yaml = readFileSync(join(root, 'personality/ordis.v1.yaml'), 'utf8')
    expect(yaml).toMatch(/recurring_reminder/)
    expect(yaml).toMatch(/every morning|weekday/)
    expect(yaml).toMatch(/set a recurring reminder every morning or weekday/)
  })

  it('forgets a matching like and misses calmly with an empty api key', () => {
    expect(emptyKey.apiKey).toBe('')
    const remembered = handleHabitatTurn({
      text: 'remember that I like tea',
      memory: createMemory(),
      tasks: [],
      now: 0
    })
    expect(remembered.memory.likes).toContain('tea')

    const forgot = handleHabitatTurn({
      text: 'forget that I like tea',
      memory: remembered.memory,
      tasks: [],
      now: 0
    })
    expect(forgot.handled).toBe(true)
    expect(forgot.memory.likes).not.toContain('tea')
    expect(forgot.reply).toMatch(/Operator/)
    expect(forgot.reply.toLowerCase()).toMatch(/forgotten|released|clear/)
    expect(isClean(forgot.reply)).toBe(true)

    const foundry = handleHabitatTurn({
      text: "don't forget the foundry is loud",
      memory: createMemory(),
      tasks: [],
      now: 0
    })
    const clearFoundry = handleHabitatTurn({
      text: "don't remember the foundry is loud",
      memory: foundry.memory,
      tasks: [],
      now: 0
    })
    expect(clearFoundry.handled).toBe(true)
    expect(clearFoundry.memory.notes.some((note) => /foundry is loud/.test(note))).toBe(false)
    expect(isClean(clearFoundry.reply)).toBe(true)

    const nights = handleHabitatTurn({
      text: 'note that I work nights',
      memory: createMemory(),
      tasks: [],
      now: 0
    })
    const clearNights = handleHabitatTurn({
      text: 'clear the note about nights',
      memory: nights.memory,
      tasks: [],
      now: 0
    })
    expect(clearNights.handled).toBe(true)
    expect(clearNights.memory.facts.work).toBeUndefined()
    expect(isClean(clearNights.reply)).toBe(true)

    const miss = handleHabitatTurn({
      text: 'forget that I like coffee',
      memory: createMemory(),
      tasks: [],
      now: 0
    })
    expect(miss.handled).toBe(true)
    expect(miss.memory.likes).toEqual([])
    expect(miss.reply).toMatch(/Operator/)
    expect(miss.reply.toLowerCase()).toMatch(/no matching|holds no/)
    expect(isClean(miss.reply)).toBe(true)

    const yaml = readFileSync(join(root, 'personality/ordis.v1.yaml'), 'utf8')
    expect(yaml).toMatch(/id: forget/)
    expect(yaml).toMatch(/forget a matching note/)
    expect(yaml).toMatch(/matching habitat note/)
  })

  it('is wired in main before the Harbor apiKey check', () => {
    const main = readFileSync(join(root, 'src/main/index.ts'), 'utf8')
    const run = main.match(/async function runChat[\s\S]*?\nfunction trayIcon/)?.[0] ?? ''
    expect(run).toContain('handleHabitatTurn')
    expect(run.indexOf('handleHabitatTurn')).toBeLessThan(run.indexOf('settings.apiKey.trim()'))
    expect(run).toContain('habitatClock.replace')
    expect(main).toContain('habitatClock.restore(loadTasks())')
  })
})

describe('operator memory from parsed text', () => {
  it('writes likes, notes, and facts from remember / note / don\'t forget', () => {
    let memory = createMemory()
    memory = ingestOperatorUtterance(memory, 'remember that I like tea')
    expect(memory.likes).toContain('tea')
    memory = ingestOperatorUtterance(memory, 'note that I work nights')
    expect(memory.facts.work).toBe('nights')
    memory = ingestOperatorUtterance(memory, "don't forget the foundry is loud")
    expect(memory.notes.some((note) => note.includes('foundry is loud'))).toBe(true)
    const recall = handleHabitatTurn({
      text: 'what do you remember',
      memory,
      tasks: [],
      now: 0
    })
    expect(recall.handled).toBe(true)
    expect(recall.reply).toMatch(/Operator/)
    expect(recall.reply.toLowerCase()).toContain('tea')
    expect(recall.reply.toLowerCase()).toContain('nights')
    expect(recall.reply.toLowerCase()).toContain('foundry')
    expect(recall.reply.trim().startsWith('{')).toBe(false)
    expect(isClean(recall.reply)).toBe(true)
    const about = handleHabitatTurn({
      text: 'what do you know about me',
      memory,
      tasks: [],
      now: 0
    })
    expect(about.handled).toBe(true)
    expect(about.reply.toLowerCase()).toContain('tea')
    expect(ingestOperatorUtterance(memory, 'what do you remember about me').notes).toEqual(memory.notes)
  })

  it('weaves recall instead of dumping json', () => {
    const memory = ingestOperatorUtterance(createMemory(), 'remember that I like tea')
    const woven = recallSpeech(memory, false)
    expect(woven).not.toContain('"likes"')
    expect(woven).toMatch(/Operator/)
    expect(woven.toLowerCase()).toContain('tea')
  })
})

describe('timer fire path', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('takeDue splits on dueAt and formatFireLine is caption-ready', () => {
    const task: HabitatTask = {
      id: 't1',
      kind: 'timer',
      dueAt: 5_000,
      prompt: 'stretch',
      createdAt: 0
    }
    expect(takeDue([task], 4_999).due).toHaveLength(0)
    expect(takeDue([task], 5_000).due).toEqual([task])
    const line = formatFireLine(task)
    expect(line).toMatch(/Operator/)
    expect(line.toLowerCase()).toContain('stretch')
    expect(isClean(line)).toBe(true)
  })

  it('invokes onFire (speak/caption stand-in) when the mock clock reaches dueAt', () => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
    const fired: HabitatTask[] = []
    const clock = createTaskClock({
      now: () => Date.now(),
      setTimeout,
      clearTimeout: (id) => {
        clearTimeout(id as ReturnType<typeof setTimeout>)
      },
      persist: () => undefined,
      onFire: (task) => fired.push(task)
    })
    clock.replace([
      { id: 'a', kind: 'timer', dueAt: 5_000, prompt: 'stretch', createdAt: 0 }
    ])
    expect(fired).toHaveLength(0)
    vi.advanceTimersByTime(4_999)
    expect(fired).toHaveLength(0)
    vi.advanceTimersByTime(1)
    expect(fired).toHaveLength(1)
    expect(fired[0]?.prompt).toBe('stretch')
    expect(formatFireLine(fired[0]!)).toMatch(/Operator/)
    expect(clock.snapshot()).toHaveLength(0)
    const main = readFileSync(join(root, 'src/main/index.ts'), 'utf8')
    expect(main).toContain('formatFireLine')
    expect(main).toContain("sendOverlay('ordis:chunk'")
    expect(main).toContain('captionAndSpeak')
  })

  it('resync after sleep fires timers whose wall-clock due time passed while timers were paused', () => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
    const fired: string[] = []
    let persisted: HabitatTask[] = []
    const clock = createTaskClock({
      now: () => Date.now(),
      setTimeout,
      clearTimeout: (id) => {
        clearTimeout(id as ReturnType<typeof setTimeout>)
      },
      persist: (tasks) => {
        persisted = tasks
      },
      onFire: (task) => fired.push(task.id)
    })
    const day = 24 * 3_600_000
    clock.replace([
      { id: 'once', kind: 'reminder', dueAt: 60_000, prompt: 'tea', createdAt: 0 },
      { id: 'later', kind: 'timer', dueAt: 2 * day, prompt: '', createdAt: 0 },
      {
        id: 'daily',
        kind: 'reminder',
        dueAt: 3_600_000,
        prompt: 'stretch',
        createdAt: 0,
        recurrence: { cadence: 'daily', hour: MORNING_HOUR, minute: 0 }
      }
    ])
    // Wall clock jumps eight hours while the timer clock is paused (sleep): nothing fires on its own.
    vi.setSystemTime(8 * 3_600_000)
    vi.advanceTimersByTime(1_000)
    expect(fired).toEqual([])
    clock.resync()
    expect(fired.sort()).toEqual(['daily', 'once'])
    expect(clock.snapshot().map((t) => t.id).sort()).toEqual(['daily', 'later'])
    expect(clock.snapshot().find((t) => t.id === 'daily')!.dueAt).toBeGreaterThan(8 * 3_600_000)
    expect(persisted.map((t) => t.id).sort()).toEqual(['daily', 'later'])
    // A second resync with nothing overdue is a no-op.
    clock.resync()
    expect(fired).toHaveLength(2)
    clock.stop()
    vi.useRealTimers()
    const main = readFileSync(join(root, 'src/main/index.ts'), 'utf8')
    expect(main).toContain("powerMonitor.on('resume', () => habitatClock.resync())")
  })

  it('restores overdue timers on ready and fires them', () => {
    vi.useFakeTimers()
    vi.setSystemTime(10_000)
    const fired: HabitatTask[] = []
    const clock = createTaskClock({
      now: () => Date.now(),
      setTimeout,
      clearTimeout: (id) => {
        clearTimeout(id as ReturnType<typeof setTimeout>)
      },
      persist: () => undefined,
      onFire: (task) => fired.push(task)
    })
    clock.restore([{ id: 'late', kind: 'reminder', dueAt: 5_000, prompt: 'tea', createdAt: 0 }])
    expect(fired).toHaveLength(1)
    expect(fired[0]?.prompt).toBe('tea')
    expect(clock.snapshot()).toHaveLength(0)
  })

  it('parses relative durations, clock forms, and cancel', () => {
    expect(parseSchedule('set a timer for 90 seconds', 0)?.dueAt).toBe(90_000)
    expect(parseSchedule('in 20 minutes', 0)?.dueAt).toBe(20 * 60_000)
    const now = Date.parse('2026-08-29T02:35:00.000Z')
    const due = nextClockDue(15, 0, now)
    expect(new Date(due).toISOString()).toBe('2026-08-29T22:00:00.000Z')
    const at = parseSchedule('remind me at 3pm to stretch', now)
    expect(at?.kind).toBe('reminder')
    expect(at?.dueAt).toBe(due)
    expect(at?.prompt.toLowerCase()).toContain('stretch')
    const scheduled = handleHabitatTurn({
      text: 'timer 5 minutes',
      memory: createMemory(),
      tasks: [],
      now: 0,
      id: () => 'c1'
    })
    const cancelled = handleHabitatTurn({
      text: 'cancel the timer',
      memory: createMemory(),
      tasks: scheduled.tasks,
      now: 0
    })
    expect(cancelled.handled).toBe(true)
    expect(cancelled.tasks).toHaveLength(0)
    const never = handleHabitatTurn({
      text: 'never mind the reminder',
      memory: createMemory(),
      tasks: [{ id: 'r', kind: 'reminder', dueAt: 9_000, prompt: 'stretch', createdAt: 0 }],
      now: 0
    })
    expect(never.tasks).toHaveLength(0)
    const cap: HabitatTask[] = Array.from({ length: MAX_PENDING_TASKS }, (_, i) => ({
      id: `cap-${i}`,
      kind: 'timer' as const,
      dueAt: 1_000 + i,
      prompt: '',
      createdAt: 0
    }))
    const full = handleHabitatTurn({
      text: 'timer 5 minutes',
      memory: createMemory(),
      tasks: cap,
      now: 0
    })
    expect(full.tasks).toHaveLength(MAX_PENDING_TASKS)
    expect(full.reply.toLowerCase()).toContain('twenty')
  })
})


describe("regex router: don't let me forget is a reminder, not a memory forget", () => {
  it('schedules "don\'t let me forget to call mom in 30 minutes" as a reminder', () => {
    const memory = createMemory({ likes: ['tea'], facts: { birthday: 'March 1' } })
    const turn = handleHabitatTurn({
      text: "don't let me forget to call mom in 30 minutes",
      memory,
      tasks: [],
      now: 0,
      id: () => 'r1'
    })
    expect(turn.handled).toBe(true)
    expect(turn.tasks).toHaveLength(1)
    expect(turn.tasks[0]?.kind).toBe('reminder')
    expect(turn.tasks[0]?.prompt).toBe('call mom')
    expect(turn.tasks[0]?.dueAt).toBe(30 * 60_000)
    expect(turn.memory.likes).toContain('tea')
    expect(turn.memory.facts.birthday).toBe('March 1')
    expect(turn.reply.toLowerCase()).toMatch(/reminder/)
  })

  it('accepts "do not let me forget" with a duration', () => {
    const turn = handleHabitatTurn({
      text: 'do not let me forget to call mom in 30 minutes',
      memory: createMemory(),
      tasks: [],
      now: 0,
      id: () => 'r2'
    })
    expect(turn.handled).toBe(true)
    expect(turn.tasks[0]?.kind).toBe('reminder')
    expect(turn.tasks[0]?.prompt).toBe('call mom')
    expect(turn.tasks[0]?.dueAt).toBe(30 * 60_000)
  })

  it('accepts "don\'t let me forget X at 5pm" as a clock reminder', () => {
    const now = Date.parse('2026-08-29T02:35:00.000Z')
    const due = nextClockDue(17, 0, now)
    const turn = handleHabitatTurn({
      text: "don't let me forget to call mom at 5pm",
      memory: createMemory(),
      tasks: [],
      now,
      id: () => 'r3'
    })
    expect(turn.handled).toBe(true)
    expect(turn.tasks[0]?.kind).toBe('reminder')
    expect(turn.tasks[0]?.prompt).toBe('call mom')
    expect(turn.tasks[0]?.dueAt).toBe(due)
  })

  it('still forgets "forget that I like tea"', () => {
    const memory = ingestOperatorUtterance(createMemory(), 'remember that I like tea')
    expect(memory.likes).toContain('tea')
    const turn = handleHabitatTurn({
      text: 'forget that I like tea',
      memory,
      tasks: [],
      now: 0
    })
    expect(turn.handled).toBe(true)
    expect(turn.tasks).toEqual([])
    expect(turn.memory.likes).not.toContain('tea')
    expect(turn.reply.toLowerCase()).toMatch(/forgotten|released|clear/)
  })

  it('still forgets "forget my birthday"', () => {
    const memory = createMemory({ facts: { birthday: 'March 1' } })
    const turn = handleHabitatTurn({
      text: 'forget my birthday',
      memory,
      tasks: [],
      now: 0
    })
    expect(turn.handled).toBe(true)
    expect(turn.tasks).toEqual([])
    expect(turn.memory.facts.birthday).toBeUndefined()
    expect(turn.reply.toLowerCase()).toMatch(/forgotten|released|clear/)
  })

  it('schedules curly-apostrophe and apostrophe-less "dont let me forget" as reminders', () => {
    for (const text of [
      'don’t let me forget to call mom in 30 minutes',
      'dont let me forget to call mom in 30 minutes'
    ]) {
      const turn = handleHabitatTurn({
        text,
        memory: createMemory({ likes: ['tea'] }),
        tasks: [],
        now: 0,
        id: () => 'r-curly'
      })
      expect(turn.handled, text).toBe(true)
      expect(turn.tasks[0]?.kind, text).toBe('reminder')
      expect(turn.tasks[0]?.prompt, text).toBe('call mom')
      expect(turn.tasks[0]?.dueAt, text).toBe(30 * 60_000)
      expect(turn.memory.likes, text).toEqual(['tea'])
    }
  })

  it('does not forget, and does not handle, untimed "don\'t let me forget the keys" (falls through to the model)', () => {
    const memory = createMemory({ likes: ['tea'], facts: { birthday: 'March 1' }, notes: ['dock at dusk'] })
    const turn = handleHabitatTurn({
      text: "don't let me forget the keys",
      memory,
      tasks: [],
      now: 0
    })
    expect(isForgetQuery("don't let me forget the keys")).toBe(false)
    expect(turn.handled).toBe(false)
    expect(turn.tasks).toEqual([])
    expect(turn.memory.likes).toEqual(['tea'])
    expect(turn.memory.facts.birthday).toBe('March 1')
    expect(turn.memory.notes).toEqual(['dock at dusk'])
    expect(turn.reply).toBe('')
  })

  it('saves "don\'t let me forget that I like tea" (no time) via the remember path; never deletes', () => {
    const memory = createMemory({ likes: ['quiet'], facts: { birthday: 'March 1' } })
    const turn = handleHabitatTurn({
      text: "don't let me forget that I like tea",
      memory,
      tasks: [],
      now: 0
    })
    expect(isForgetQuery("don't let me forget that I like tea")).toBe(false)
    expect(turn.handled).toBe(true)
    expect(turn.tasks).toEqual([])
    expect(turn.memory.likes).toEqual(['quiet', 'tea'])
    expect(turn.memory.facts.birthday).toBe('March 1')
  })

  it('never routes "don\'t let me forget" variants through the forget/delete path (FL-1: no confirm, but also no delete)', () => {
    const seed = (): ReturnType<typeof createMemory> =>
      createMemory({ likes: ['tea'], facts: { birthday: 'March 1' }, notes: ['dock at dusk'] })
    const variants = [
      "don't let me forget to call mom in 30 minutes",
      'do not let me forget to call mom in 30 minutes',
      "don't let me forget to call mom at 5pm",
      'don’t let me forget to call mom in 30 minutes',
      'dont let me forget to call mom in 30 minutes',
      "don't let me forget the keys",
      "don't let me forget that I like tea"
    ]
    for (const text of variants) {
      expect(isForgetQuery(text), text).toBe(false)
      const memory = seed()
      const turn = handleHabitatTurn({ text, memory, tasks: [], now: 0, id: () => 'fl1' })
      expect(turn.memory.likes, text).toContain('tea')
      expect(turn.memory.facts.birthday, text).toBe('March 1')
      expect(turn.memory.notes, text).toEqual(['dock at dusk'])
      const forgotten = forgetFromUtterance(memory, text)
      // Even if someone called forgetFromUtterance directly, the query is not a forget phrase.
      // The router must not have applied a delete: likes still include tea.
      expect(forgotten.removed.some((item) => item === 'tea' || item === 'March 1' || item === 'dock at dusk'), text).toBe(
        false
      )
    }
  })
})

describe('regex router: trailing text labels a timer', () => {
  it('uses "check the oven" as the label for "in 20 minutes check the oven"', () => {
    const turn = handleHabitatTurn({
      text: 'in 20 minutes check the oven',
      memory: createMemory(),
      tasks: [],
      now: 0,
      id: () => 't1'
    })
    expect(turn.handled).toBe(true)
    expect(turn.tasks).toHaveLength(1)
    expect(turn.tasks[0]?.kind).toBe('timer')
    expect(turn.tasks[0]?.prompt).toBe('check the oven')
    expect(turn.tasks[0]?.dueAt).toBe(20 * 60_000)
  })

  it('leaves "set a timer for 20 minutes" unlabeled, as before', () => {
    const parsed = parseSchedule('set a timer for 20 minutes', 0)
    expect(parsed).not.toBeNull()
    expect(parsed?.kind).toBe('timer')
    expect(parsed?.prompt).toBe('')
    expect(parsed?.dueAt).toBe(20 * 60_000)
    const bare = parseSchedule('set a timer for 90 seconds', 0)
    expect(bare?.prompt).toBe('')
    expect(bare?.dueAt).toBe(90_000)
  })

  it('labels "in 5 min check the oven" and "in an hour check the oven"', () => {
    const short = handleHabitatTurn({
      text: 'in 5 min check the oven',
      memory: createMemory(),
      tasks: [],
      now: 0,
      id: () => 't-min'
    })
    expect(short.handled).toBe(true)
    expect(short.tasks[0]?.kind).toBe('timer')
    expect(short.tasks[0]?.prompt).toBe('check the oven')
    expect(short.tasks[0]?.dueAt).toBe(5 * 60_000)

    const hour = handleHabitatTurn({
      text: 'in an hour check the oven',
      memory: createMemory(),
      tasks: [],
      now: 0,
      id: () => 't-hour'
    })
    expect(hour.handled).toBe(true)
    expect(hour.tasks[0]?.kind).toBe('timer')
    expect(hour.tasks[0]?.prompt).toBe('check the oven')
    expect(hour.tasks[0]?.dueAt).toBe(60 * 60_000)
  })
})

describe('regex router: bare preposition+when stays unlabeled (QA F-1)', () => {
  it('gives an empty prompt for "in 20 minutes", "for 20 minutes", and "at 5pm"', () => {
    const in20 = parseSchedule('in 20 minutes', 0)
    expect(in20?.kind).toBe('timer')
    expect(in20?.prompt).toBe('')
    expect(in20?.dueAt).toBe(20 * 60_000)

    const for20 = parseSchedule('for 20 minutes', 0)
    expect(for20?.kind).toBe('timer')
    expect(for20?.prompt).toBe('')
    expect(for20?.dueAt).toBe(20 * 60_000)

    const now = Date.parse('2026-08-29T02:35:00.000Z')
    const at = parseSchedule('at 5pm', now)
    expect(at?.kind).toBe('reminder')
    expect(at?.prompt).toBe('')
  })

  it('list, status, and fire speech have no stray leftover preposition', () => {
    const turn = handleHabitatTurn({
      text: 'in 20 minutes',
      memory: createMemory(),
      tasks: [],
      now: 0,
      id: () => 'bare-in'
    })
    expect(turn.handled).toBe(true)
    expect(turn.tasks).toHaveLength(1)
    const task = turn.tasks[0]
    expect(task?.prompt).toBe('')
    expect(task).toBeDefined()
    if (!task) return

    const list = formatFoundryReply([task], 0)
    expect(list.toLowerCase()).not.toContain('a timer to in')
    expect(list.toLowerCase()).toContain('a timer in 20 minutes')

    const status = formatStatusReply(task, 0)
    expect(status.toLowerCase()).not.toContain('the in timer')
    expect(status.toLowerCase()).toContain('the soonest timer')

    const fire = formatFireLine(task)
    expect(fire).toBe('Operator, the timer is complete.')
    expect(fire.toLowerCase()).not.toMatch(/complete\. in/)

    const forTurn = handleHabitatTurn({
      text: 'for 20 minutes',
      memory: createMemory(),
      tasks: [],
      now: 0,
      id: () => 'bare-for'
    })
    expect(forTurn.tasks[0]?.prompt).toBe('')
    const forTask = forTurn.tasks[0]
    expect(forTask).toBeDefined()
    if (!forTask) return
    expect(formatFoundryReply([forTask], 0).toLowerCase()).not.toContain('a timer to for')
    expect(formatStatusReply(forTask, 0).toLowerCase()).not.toContain('the for timer')
    expect(formatFireLine(forTask)).toBe('Operator, the timer is complete.')

    const atNow = Date.parse('2026-08-29T02:35:00.000Z')
    const atTurn = handleHabitatTurn({
      text: 'at 5pm',
      memory: createMemory(),
      tasks: [],
      now: atNow,
      id: () => 'bare-at'
    })
    expect(atTurn.tasks[0]?.prompt).toBe('')
    const atTask = atTurn.tasks[0]
    expect(atTask).toBeDefined()
    if (!atTask) return
    expect(formatFoundryReply([atTask], atNow).toLowerCase()).not.toContain('a reminder to at')
    expect(formatStatusReply(atTask, atNow).toLowerCase()).not.toContain('the at reminder')
    expect(formatFireLine(atTask)).toBe('Operator, a reminder from Ordis.')
  })
})

describe('regex router: reminder list, cancel, and snooze still work', () => {
  const mom: HabitatTask[] = [
    { id: 'rem-mom', kind: 'reminder', dueAt: 10 * 60_000, prompt: 'call mom', createdAt: 0 },
    { id: 'timer-1', kind: 'timer', dueAt: 5 * 60_000, prompt: '', createdAt: 0 }
  ]

  it('lists a pending "call mom" reminder', () => {
    const turn = handleHabitatTurn({
      text: 'list reminders',
      memory: createMemory(),
      tasks: mom,
      now: 0
    })
    expect(turn.handled).toBe(true)
    expect(turn.tasks).toHaveLength(2)
    expect(turn.reply.toLowerCase()).toContain('call mom')
  })

  it('cancels the named "call mom" reminder', () => {
    const turn = handleHabitatTurn({
      text: 'cancel the call mom reminder',
      memory: createMemory(),
      tasks: mom,
      now: 0
    })
    expect(turn.handled).toBe(true)
    expect(turn.tasks.map((task) => task.id)).toEqual(['timer-1'])
  })

  it('snoozes the named "call mom" reminder', () => {
    const turn = handleHabitatTurn({
      text: 'snooze the call mom reminder 5 minutes',
      memory: createMemory(),
      tasks: mom,
      now: 0
    })
    expect(turn.handled).toBe(true)
    expect(turn.tasks.find((task) => task.id === 'rem-mom')?.dueAt).toBe(15 * 60_000)
    expect(turn.tasks.find((task) => task.id === 'timer-1')?.dueAt).toBe(5 * 60_000)
  })
})

describe('forget-delete safety: "forget about the reminder to call mom" (QA F-2)', () => {
  it('cancels the named reminder and does not delete likes, facts, or a same-named note', () => {
    const memory = createMemory({ likes: ['tea'], facts: { birthday: 'March 1' }, notes: ['call mom', 'dock at dusk'] })
    expect(isForgetQuery('forget about the reminder to call mom')).toBe(false)
    const turn = handleHabitatTurn({
      text: 'forget about the reminder to call mom',
      memory,
      tasks: [{ id: 'rem-mom', kind: 'reminder', dueAt: 10 * 60_000, prompt: 'call mom', createdAt: 0 }],
      now: 0
    })
    expect(turn.handled).toBe(true)
    expect(turn.memory.likes).toEqual(['tea'])
    expect(turn.memory.facts.birthday).toBe('March 1')
    expect(turn.memory.notes).toEqual(['call mom', 'dock at dusk'])
    expect(turn.tasks).toEqual([])
    expect(turn.reply.toLowerCase()).toMatch(/cancel/)
  })

  it('does not treat the phrase as a memory delete even if called directly', () => {
    const memory = createMemory({ likes: ['tea'], notes: ['call mom'] })
    const result = forgetFromUtterance(memory, 'forget about the reminder to call mom')
    expect(result.removed).toEqual([])
    expect(result.disposition).toBe('none')
    expect(result.memory.notes).toEqual(['call mom'])
    expect(result.memory.likes).toEqual(['tea'])
  })
})

describe('due reminder playback gate', () => {
  it('wakes and focuses before speak, gates on sticky voiceGate, and allows click-through playback after unlock', () => {
    expect(playbackAllowed({ interactive: false, clickThrough: true })).toBe(false)
    expect(playbackAllowed({ interactive: true, clickThrough: false })).toBe(true)
    expect(reminderFireSteps()).toEqual(['persist', 'due', 'wake-overlay', 'focus-composer', 'speak'])
    const main = readFileSync(join(root, 'src/main/index.ts'), 'utf8')
    const fireAt = main.indexOf('onFire:')
    const speakAt = main.indexOf('captionAndSpeak(formatFireLine')
    const wakeAt = main.indexOf('setInteractive(true, { skipGreeting: true })')
    expect(wakeAt).toBeGreaterThan(fireAt)
    expect(speakAt).toBeGreaterThan(wakeAt)
    // Item 5: speech is gated by sticky voiceGate (pre-wake silence), NOT by !interactive / click-through.
    expect(main).not.toContain('overlay is click-through')
    expect(main).toContain('speechGateDecision')
    expect(main).toContain('autoplay-policy')
    expect(main).toContain('startOsPlayback')
    const speak = main.match(/function speak\([^)]*\): void \{[\s\S]*?\n\}/)?.[0] ?? ''
    expect(speak).toContain('speechGateOpen()')
    expect(speak).not.toContain('if (!interactive)')
    expect(main).not.toMatch(/speak\(idleChatter/)
    expect(main).not.toMatch(/\bidleChatter\s*\(/)
    const overlay = readFileSync(join(root, 'src/renderer/src/overlay.ts'), 'utf8')
    expect(overlay).toContain('promptInput.focus')
    const store = readFileSync(join(root, 'src/main/store.ts'), 'utf8')
    expect(store).toContain('tasks.json')
    expect(store).toContain('memory.json')
    expect(overlay).not.toContain('tasks.json')
    expect(overlay).not.toContain('memory.json')
    expect(overlay).not.toMatch(/localStorage/)
  })
})


describe('mute / unmute steward TTS', () => {
  it('mutes and unmutes with an empty api key without clearing memory', () => {
    expect(emptyKey.apiKey).toBe('')
    const remembered = handleHabitatTurn({
      text: 'remember that I like tea',
      memory: createMemory(),
      tasks: [],
      now: 0,
      voiceOutEnabled: true
    })
    expect(remembered.memory.likes).toContain('tea')

    const muted = handleHabitatTurn({
      text: 'mute yourself',
      memory: remembered.memory,
      tasks: [],
      now: 1,
      voiceOutEnabled: true
    })
    expect(muted.handled).toBe(true)
    expect(muted.voiceOutEnabled).toBe(false)
    expect(muted.memory.likes).toContain('tea')
    expect(muted.tasks).toEqual([])
    expect(isClean(muted.reply)).toBe(true)
    expect(muted.reply).toMatch(/Muted/)

    const again = handleHabitatTurn({
      text: 'be quiet',
      memory: muted.memory,
      tasks: [],
      now: 2,
      voiceOutEnabled: false
    })
    expect(again.voiceOutEnabled).toBe(false)
    expect(again.reply).toMatch(/already muted/)

    const unmuted = handleHabitatTurn({
      text: 'unmute',
      memory: muted.memory,
      tasks: [],
      now: 3,
      voiceOutEnabled: false
    })
    expect(unmuted.handled).toBe(true)
    expect(unmuted.voiceOutEnabled).toBe(true)
    expect(unmuted.memory.likes).toContain('tea')
    expect(unmuted.reply).toMatch(/Voice restored|speak again/i)
  })

  it('wires mute through main speak gate and Settings label', () => {
    const main = readFileSync(join(root, 'src/main/index.ts'), 'utf8')
    expect(main).toContain('voiceOutEnabled: settings.voiceOutEnabled')
    expect(main).toContain('habitat.voiceOutEnabled')
    expect(main).toMatch(/if \(!canSpeak\(voiceGate\) \|\| !settings\.voiceOutEnabled/)
    const html = readFileSync(join(root, 'src/renderer/settings.html'), 'utf8')
    expect(html).toMatch(/id="voiceOutEnabled"[^>]*checked/)
    expect(html).toMatch(/Steward TTS \(uncheck to mute\)/)
    expect(html).toMatch(/Mute never clears Harbor/)
  })
})


describe('steward inventory precept', () => {
  it('answers what can you do with foundry, memory, mute, and Harbor status without a key', () => {
    expect(emptyKey.apiKey).toBe('')
    expect(isHelpQuery('what can you do')).toBe(true)
    const memory = createMemory({ likes: ['tea'], notes: ['dock at dusk'] })
    const tasks = [
      { id: 'rem-1', kind: 'reminder' as const, dueAt: 10_000, prompt: 'stretch', createdAt: 0 }
    ]
    const help = handleHabitatTurn({
      text: 'what can you do',
      memory,
      tasks,
      now: 1_000,
      voiceOutEnabled: false,
      hasApiKey: false
    })
    expect(help.handled).toBe(true)
    expect(help.memory).toEqual(memory)
    expect(help.tasks).toEqual(tasks)
    expect(isClean(help.reply)).toBe(true)
    expect(help.reply).toMatch(/Steward inventory/)
    expect(help.reply).toMatch(/Foundry: 1 pending/)
    expect(help.reply).toMatch(/Memory:.*like/i)
    expect(help.reply).toMatch(/Voice: muted/)
    expect(help.reply).toMatch(/Speaking from local precepts/)
    expect(help.reply).not.toMatch(/sk-|xai-|api[_-]?key/i)

    const linked = formatStewardInventory({
      tasks: [],
      memory: createMemory(),
      voiceOutEnabled: true,
      hasApiKey: true
    })
    expect(linked).toMatch(/Foundry: empty/)
    expect(linked).toMatch(/Voice: unmuted/)
    expect(linked).toMatch(/Harbor linked/)
    expect(linked).not.toMatch(/sk-|xai-/i)

    const main = readFileSync(join(root, 'src/main/index.ts'), 'utf8')
    expect(main).toContain('hasApiKey: Boolean(settings.apiKey.trim())')
  })
})
