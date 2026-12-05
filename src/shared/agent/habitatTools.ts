import { formatCadence, formatWhen, type HabitatTask } from '../habitat/tasks'
import type { ToolDefinition } from './types'

export interface HabitatToolDeps {
  /** Copy of the pending tasks, e.g. `habitatClock.snapshot()`. Read-only use. */
  snapshot: () => HabitatTask[]
  now: () => number
}

const NO_ARGS = { type: 'object', properties: {}, additionalProperties: false } as const

function line(task: HabitatTask, now: number): string {
  const label = task.prompt.trim() || (task.kind === 'timer' ? 'unnamed timer' : 'unnamed reminder')
  const when = task.recurrence ? formatCadence(task.recurrence) : formatWhen(task.dueAt, now)
  const next = task.recurrence ? `, next ${formatWhen(task.dueAt, now)}` : ''
  return `- ${label}: ${when}${next}`
}

function lister(kind: HabitatTask['kind'], deps: HabitatToolDeps): string {
  const now = deps.now()
  const items = deps
    .snapshot()
    .filter((task) => task.kind === kind)
    .sort((a, b) => a.dueAt - b.dueAt)
  if (items.length === 0) return `No ${kind}s are pending.`
  const head = `${items.length} ${kind}${items.length === 1 ? '' : 's'} pending, soonest first:`
  return [head, ...items.map((task) => line(task, now))].join('\n')
}

/** Read-only views of the habitat task list. They never mutate it (no `replace`, no persist). */
export function createHabitatReadTools(deps: HabitatToolDeps): ToolDefinition[] {
  return [
    {
      name: 'list_timers',
      title: 'List timers',
      description:
        "List the Operator's pending countdown timers, soonest first. Use only when the Operator asks what timers are running or how long is left. Does not create or change anything.",
      inputSchema: { ...NO_ARGS },
      effect: 'read',
      execute: async () => ({ ok: true, content: lister('timer', deps) })
    },
    {
      name: 'list_reminders',
      title: 'List reminders',
      description:
        "List the Operator's pending reminders, including recurring ones, soonest first. Use only when the Operator asks what reminders are set. Does not create or change anything.",
      inputSchema: { ...NO_ARGS },
      effect: 'read',
      execute: async () => ({ ok: true, content: lister('reminder', deps) })
    }
  ]
}
