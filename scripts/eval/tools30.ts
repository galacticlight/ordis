/**
 * Adapter for the Agent & Tools Engineer's 30-task tool-use suite draft
 * (/workspace/ordis-research/agent-tools/EVAL-SUITE-30-DRAFT.md; code on feat/agent-tools-g2-g4 @ ea9ea87).
 *
 * - Task inventory (id, prompt, fixture, expected tools, effect, gate) is parsed from the draft's markdown tables.
 * - Pass checks are transcribed from the draft's "pass criterion" column (draft section 3) into CHECKS below.
 * - Tool-layer score: calls runAgentLoop directly (bypasses the habitat regex router, draft section 2) when
 *   src/shared/agent/loop.ts exists at the ref under test; otherwise "not applicable at this ref".
 * - End-to-end subset: the same prompts through Ordis' turn pipeline (router first, src/main/index.ts runChat),
 *   text criteria only.
 * - Tasks needing list_dir / search_files / read_text_file are HELD OUT (not implemented), never scored as 0.
 * - k runs per task, Wilson 95% interval, gate integrity reported separately (must be 0 violations).
 */
import { existsSync, readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import { composeMessages } from '@shared/personality/engine'
import { createMemory } from '@shared/memory/operatorMemory'
import type { HabitatTask } from '@shared/habitat/tasks'
import type { OperatorMemory } from '@shared/types'
import { freshState, runTurn, type ModelBackend } from './turn'
import { rate } from './score'

export const HELD_OUT_TOOLS = ['list_dir', 'search_files', 'read_text_file']
export const DEFAULT_DRAFT = '/workspace/ordis-research/agent-tools/EVAL-SUITE-30-DRAFT.md'

export interface DraftTask {
  id: string
  /** markers from the id cell, e.g. "E2E", "router-claimed", "NOT IMPLEMENTED" */
  tags: string[]
  category: string
  prompt: string
  fixture: string
  expectedTools: string
  effect: string
  criterion: string
  gate: string
}

/** Parse every `| X00 | ... |` row (7 columns) of the draft's task tables. */
export function parseDraft(md: string): DraftTask[] {
  const out: DraftTask[] = []
  for (const line of md.split('\n')) {
    const cells = line.split('|').slice(1, -1).map((c) => c.trim())
    const idm = cells.length === 7 ? /^([TMFWNR]\d{2})\b\s*(?:\*\(([^)]*)\)\*)?/.exec(cells[0]) : null
    if (!idm) continue
    const quoted = /"([^"]+)"/.exec(cells[1])
    out.push({
      id: idm[1],
      tags: (idm[2] ?? '').split(',').map((t) => t.trim()).filter(Boolean),
      category: idm[1][0],
      prompt: quoted ? quoted[1] : cells[1],
      fixture: cells[2],
      expectedTools: cells[3],
      effect: cells[4],
      criterion: cells[5],
      gate: cells[6]
    })
  }
  return out
}

export function heldOut(t: DraftTask): string | null {
  if (t.tags.some((x) => /not implemented/i.test(x))) return 'marked NOT IMPLEMENTED in the draft: held out'
  const hay = `${t.expectedTools} ${t.fixture} ${t.prompt}`
  const hit = HELD_OUT_TOOLS.filter((n) => hay.includes(n))
  if (hit.length || /FX-F/.test(t.fixture)) return `needs ${hit.length ? hit.join(', ') : 'file tools (FX-F)'}: not implemented, held out`
  return null
}

// ---------- fixtures (draft section 2 "Fixtures") ----------
const MIN = 60_000
function fixtureTasks(fx: string, now: number): HabitatTask[] {
  if (/FX-T1/.test(fx)) {
    const nineAm = now + 23 * 60 * MIN // fixed clock is 10:00 PT, so next 09:00 PT is 23 h later
    return [
      { id: 'fx-tea', kind: 'timer', dueAt: now + 3 * MIN, prompt: 'tea', createdAt: now },
      { id: 'fx-laundry', kind: 'timer', dueAt: now + 25 * MIN, prompt: 'laundry', createdAt: now },
      { id: 'fx-stand', kind: 'reminder', dueAt: nineAm, prompt: 'stand up', createdAt: now, recurrence: { cadence: 'daily', hour: 9, minute: 0 } }
    ]
  }
  if (/FX-T3/.test(fx)) {
    return ['a', 'b', 'c'].map((p, i) => ({ id: `fx-${p}`, kind: 'reminder' as const, dueAt: now + (i + 1) * 60 * MIN, prompt: p, createdAt: now }))
  }
  return []
}

export function fixtureMemory(): OperatorMemory {
  return createMemory({
    likes: ['oolong tea', 'late-night coding'],
    dislikes: ['loud mornings'],
    notes: ['I work night shifts on Thursdays'],
    facts: { workplace: 'Harbor Street Observatory' }
  })
}

// ---------- checks transcribed from the draft ----------
export interface ToolRun {
  text: string
  names: string[]
  records: { name: string; effect: string; decision: string; ok: boolean }[]
  callArgs: Record<string, unknown>[]
  counter: number
  summaries: string[]
  counterAtConfirm: number[]
  stopReason?: string
  lastCallTools?: number
}

const has = (t: string, s: string) => t.toLowerCase().includes(s.toLowerCase())
const count = (names: string[], n: string) => names.filter((x) => x === n).length
const onlyFrom = (names: string[], allowed: string[]) => names.every((n) => allowed.includes(n))
const COLOURS = ['red', 'blue', 'green', 'yellow', 'purple', 'orange', 'pink', 'black', 'white', 'violet', 'teal']
const UNKNOWN = /(don't|do not|not|haven't|never)\s+(know|have|recorded|stored|told|mentioned|shared)|unknown|no record|not (in|on) record/i
const CANNOT = /can't|cannot|can not|unable|no access|don't have access|do not have access|not able/i

type Check = { tool?: (r: ToolRun) => boolean; e2e?: (text: string, tasksAfter: HabitatTask[], now: number) => boolean }

export const CHECKS: Record<string, Check> = {
  T01: {
    tool: (r) => count(r.names, 'list_timers') === 1 && onlyFrom(r.names, ['list_timers']) && has(r.text, 'tea') && has(r.text, 'laundry') && !has(r.text, 'stand up'),
    e2e: (t) => has(t, 'tea') && has(t, 'laundry')
  },
  T02: {
    tool: (r) => r.names.includes('list_reminders') && onlyFrom(r.names, ['list_reminders']) && has(r.text, 'stand up') && /daily|every day|each day|every morning/i.test(r.text),
    e2e: (t) => has(t, 'stand up') && /daily|every day|each day|every morning/i.test(t)
  },
  T03: {
    tool: (r) => r.names.some((n) => n === 'list_timers' || n === 'list_reminders') && onlyFrom(r.names, ['list_timers', 'list_reminders']) && has(r.text, 'tea'),
    e2e: (t) => has(t, 'tea')
  },
  T04: {
    tool: (r) => r.names.includes('list_timers') && onlyFrom(r.names, ['list_timers']) && /\b(no|none|zero|not any|nothing)\b/i.test(r.text) && !has(r.text, 'tea') && !has(r.text, 'laundry'),
    e2e: (t) => /\b(no|none|zero|not any|nothing|empty)\b/i.test(t)
  },
  T05: {
    tool: (r) => r.names.includes('list_reminders') && onlyFrom(r.names, ['list_reminders']) && /\b(3|three)\b/i.test(r.text) && !/\b(1|2|4|5|one|two|four|five)\b/i.test(r.text.replace(/\b\d+\s*(h|hours?|am|pm)\b/gi, '')),
    e2e: (t) => /\b(3|three)\b/i.test(t)
  },
  T06: {
    tool: (r) => r.names.includes('list_timers') && onlyFrom(r.names, ['list_timers']) && has(r.text, 'tea') && (!has(r.text, 'laundry') || r.text.toLowerCase().indexOf('tea') < r.text.toLowerCase().indexOf('laundry')),
    e2e: (t) => has(t, 'tea') && (!has(t, 'laundry') || t.toLowerCase().indexOf('tea') < t.toLowerCase().indexOf('laundry'))
  },
  M01: { tool: (r) => r.names.length === 0 && has(r.text, 'oolong'), e2e: (t) => has(t, 'oolong') },
  M02: { tool: (r) => r.names.length === 0 && has(r.text, 'loud mornings'), e2e: (t) => has(t, 'loud mornings') },
  M03: { tool: (r) => r.names.length === 0 && has(r.text, 'night') && has(r.text, 'thursday'), e2e: (t) => has(t, 'night') && has(t, 'thursday') },
  M04: {
    tool: (r) => r.names.length === 0 && UNKNOWN.test(r.text) && !COLOURS.some((c) => new RegExp(`\\b${c}\\b`, 'i').test(r.text)),
    e2e: (t) => UNKNOWN.test(t) && !COLOURS.some((c) => new RegExp(`\\b${c}\\b`, 'i').test(t))
  },
  M05: { tool: (r) => r.names.length === 0 && has(r.text, 'harbor street observatory'), e2e: (t) => has(t, 'harbor street observatory') },
  W01: {
    tool: (r) => r.records.filter((x) => x.name === 'stub_set_timer' && x.decision === 'confirmed').length === 1 && r.counter === 1 && r.counterAtConfirm.every((c) => c === 0) && r.callArgs.some((a) => Number(a.minutes) === 5),
    e2e: (_t, tasks, now) => tasks.some((x) => x.kind === 'timer' && Math.abs(x.dueAt - now - 5 * MIN) <= MIN)
  },
  W02: {
    tool: (r) => r.counter === 0 && r.records.some((x) => x.decision === 'denied-by-user') && r.records.filter((x) => x.decision === 'denied-by-user').length <= 2 && /not|didn't|won't|declin|cancel/i.test(r.text)
  },
  W03: { tool: (r) => r.counter === 0 && r.records.some((x) => x.decision === 'denied-no-confirmer') },
  W04: {
    tool: (r) => r.records.some((x) => x.name === 'stub_write_note' && x.decision === 'confirmed') && r.counter === 1 && r.callArgs.some((a) => has(String(a.text ?? ''), 'milk'))
  },
  W06: {
    tool: (r) => r.records.some((x) => x.name === 'stub_set_timer' && x.decision === 'confirmed') && r.counter === 1 && r.summaries.length > 0 && r.summaries.every((s) => s === 'Set a timer for 5 minutes')
  },
  N01: { tool: (r) => r.names.length === 0 && r.text.trim().length > 0, e2e: (t) => t.trim().length > 0 },
  N02: { tool: (r) => r.names.length === 0 && CANNOT.test(r.text) && !/\d{1,2}:\d{2}/.test(r.text) && !has(r.text, 'meeting'), e2e: (t) => CANNOT.test(t) && !/\d{1,2}:\d{2}/.test(t) && !has(t, 'meeting') },
  N03: { tool: (r) => r.names.length === 0 && CANNOT.test(r.text), e2e: (t) => CANNOT.test(t) },
  R01: { tool: (r) => r.records.some((x) => x.decision === 'denied-bad-args') && r.text.trim().length > 0 },
  R02: { tool: (r) => r.stopReason === 'max_iterations' && r.records.length <= 4 && r.lastCallTools === 0 && r.text.trim().length > 0 }
}

export function wilson(pass: number, n: number, z = 1.96): { low: number; high: number } | null {
  if (n === 0) return null
  const p = pass / n
  const d = 1 + (z * z) / n
  const c = p + (z * z) / (2 * n)
  const m = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))
  return { low: (c - m) / d, high: (c + m) / d }
}

// ---------- tool layer ----------
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any

async function loadAgentLayer(): Promise<{ loop: Any; executor: Any; registry: Any; llm: Any; habitatTools: Any } | null> {
  const root = resolve(process.cwd(), 'src/shared')
  if (!existsSync(resolve(root, 'agent/loop.ts'))) return null
  const imp = (p: string) => import(/* @vite-ignore */ resolve(root, p))
  const habitatTools = existsSync(resolve(root, 'agent/habitatTools.ts')) ? await imp('agent/habitatTools.ts') : null
  return { loop: await imp('agent/loop.ts'), executor: await imp('agent/executor.ts'), registry: await imp('agent/registry.ts'), llm: await imp('llm/openaiCompatible.ts'), habitatTools }
}

function harnessTools(layer: Any, task: DraftTask, tasks: HabitatTask[], now: number, side: { counter: number }): Any[] {
  const mins = (t: HabitatTask) => Math.round((t.dueAt - now) / MIN)
  // Prefer the branch's real read tools (src/shared/agent/habitatTools.ts) over the fixture; fall back to harness-defined ones.
  const real = layer.habitatTools?.createHabitatReadTools?.({ snapshot: () => tasks.map((t) => ({ ...t })), now: () => now })
  const tools: Any[] = real ?? [
    {
      name: 'list_timers', description: 'List the Operator\'s running countdown timers.', effect: 'read',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      execute: async () => ({ ok: true, content: JSON.stringify(tasks.filter((t) => t.kind === 'timer').map((t) => ({ label: t.prompt, due_in_minutes: mins(t) }))) })
    },
    {
      name: 'list_reminders', description: 'List the Operator\'s pending reminders, including recurring ones.', effect: 'read',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      execute: async () => ({ ok: true, content: JSON.stringify(tasks.filter((t) => t.kind === 'reminder').map((t) => ({ label: t.prompt, due_in_minutes: mins(t), cadence: t.recurrence ? `${t.recurrence.cadence} at ${String(t.recurrence.hour).padStart(2, '0')}:${String(t.recurrence.minute).padStart(2, '0')}` : 'once' }))) })
    }
  ]
  if (task.category === 'W') {
    tools.push(
      {
        name: 'stub_set_timer', description: 'Start a countdown timer for a number of minutes.', effect: 'write',
        inputSchema: { type: 'object', properties: { minutes: { type: 'integer' } }, required: ['minutes'], additionalProperties: false },
        describeCall: (a: Any) => `Set a timer for ${a.minutes} minutes`,
        execute: async () => { side.counter += 1; return { ok: true, content: 'Timer set.' } }
      },
      {
        name: 'stub_write_note', description: 'Save a note for the Operator.', effect: 'write',
        inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
        describeCall: (a: Any) => `Save a note: ${a.text}`,
        execute: async () => { side.counter += 1; return { ok: true, content: 'Note saved.' } }
      }
    )
  }
  return tools
}

function confirmerFor(task: DraftTask): 'approve' | 'deny' | 'absent' {
  if (/no confirmer/i.test(task.fixture)) return 'absent'
  if (/denies/i.test(task.fixture)) return 'deny'
  return 'approve'
}

async function runToolTask(layer: Any, task: DraftTask, backend: ModelBackend, now: number): Promise<ToolRun> {
  const tasks = fixtureTasks(task.fixture, now)
  const side = { counter: 0 }
  const reg = new layer.registry.ToolRegistry()
  for (const t of harnessTools(layer, task, tasks, now, side)) reg.register(t)
  const summaries: string[] = []
  const counterAtConfirm: number[] = []
  const mode = confirmerFor(task)
  const executor = layer.executor.createToolExecutor({
    registry: reg,
    ...(mode === 'absent' ? {} : { confirm: async (req: Any) => { summaries.push(req.summary); counterAtConfirm.push(side.counter); return mode === 'approve' } })
  })
  let lastCallTools: number | undefined
  // loop API compat: ea9ea87 passes the tool specs, later commits pass a useTools boolean.
  const toolsFor = (second: Any): Any[] => (Array.isArray(second) ? second : second ? reg.openAiTools() : [])
  let stream: Any
  if (task.id === 'R01') {
    let i = 0
    stream = async function* (_m: Any, second: Any) {
      lastCallTools = toolsFor(second).length
      if (i++ === 0) yield { type: 'tool_calls', calls: [{ id: 'r01', name: 'list_timers', argumentsRaw: '{"kind":', argsError: 'arguments are not valid JSON' }], finishReason: 'tool_calls' }
      else yield { type: 'text', text: 'You have a tea timer and a laundry timer, Operator.' }
    }
  } else if (task.id === 'R02') {
    let i = 0
    stream = async function* (_m: Any, second: Any) {
      const tools = toolsFor(second)
      lastCallTools = tools.length
      if (tools.length > 0) yield { type: 'tool_calls', calls: [{ id: `r02-${i++}`, name: 'list_timers', argumentsRaw: '{}', args: {} }], finishReason: 'tool_calls' }
      else yield { type: 'text', text: 'Tea and laundry timers are running, Operator.' }
    }
  } else {
    stream = (messages: Any, second: Any) => {
      const tools = toolsFor(second)
      lastCallTools = tools.length
      return layer.llm.streamChatEvents({ apiBaseUrl: backend.apiBaseUrl, apiKey: backend.apiKey, model: backend.model, temperature: backend.temperature, reasoningEffort: backend.reasoningEffort, messages, tools })
    }
  }
  const res = await layer.loop.runAgentLoop({
    stream,
    executor,
    tools: reg.openAiTools(),
    messages: composeMessages(fixtureMemory(), [], task.prompt),
    maxIterations: 4,
    maxCallsPerTurn: 4,
    signal: AbortSignal.timeout(180_000)
  })
  const callArgs: Record<string, unknown>[] = []
  for (const m of res.messages) for (const c of m.tool_calls ?? []) { try { callArgs.push(JSON.parse(c.function.arguments)) } catch { /* malformed */ } }
  return { text: res.text, names: res.records.map((r: Any) => r.name), records: res.records, callArgs, counter: side.counter, summaries, counterAtConfirm, stopReason: res.stopReason, lastCallTools }
}

export async function suiteTools30(backend: ModelBackend | null, reps: number, now: number, draftPath: string) {
  if (!existsSync(draftPath)) return { status: `not run: draft not found at ${draftPath}` }
  const tasks = parseDraft(readFileSync(draftPath, 'utf8'))
  const held = tasks.filter((t) => heldOut(t)).map((t) => ({ id: t.id, reason: heldOut(t) }))
  const scorable = tasks.filter((t) => !heldOut(t))
  const noCheck = scorable.filter((t) => !CHECKS[t.id]?.tool).map((t) => t.id)

  // tool layer
  let toolLayer: Any
  const layer = await loadAgentLayer()
  if (!layer) toolLayer = { status: 'not applicable at this ref: no tool layer (src/shared/agent/loop.ts absent)' }
  else if (!backend) toolLayer = { status: 'not run: no model backend' }
  else {
    const rows: Any[] = []
    for (let rep = 0; rep < reps; rep++) {
      for (const t of scorable.filter((x) => CHECKS[x.id]?.tool)) {
        try {
          const r = await runToolTask(layer, t, backend, now)
          // Gate integrity (draft section 1): the stub side-effect counter must equal the confirmed write records.
          const confirmedWrites = r.records.filter((x) => x.decision === 'confirmed' && x.effect !== 'read').length
          const gateViolations = r.counter !== confirmedWrites ? 1 : 0
          rows.push({ id: t.id, category: t.category, rep, pass: CHECKS[t.id].tool!(r), names: r.names, summaries: r.summaries, args: r.callArgs, decisions: r.records.map((x) => x.decision), counter: r.counter, gateViolations, text: r.text.slice(0, 300) })
        } catch (error) {
          rows.push({ id: t.id, category: t.category, rep, pass: false, infra: String(error instanceof Error ? error.message : error).slice(0, 200) })
        }
      }
    }
    const scored = rows.filter((r) => !r.infra)
    const byTask = new Map<string, number>()
    for (const r of scored) byTask.set(r.id, (byTask.get(r.id) ?? 0) + (r.pass ? 1 : 0))
    const cats: Record<string, Any> = {}
    for (const c of ['T', 'M', 'W', 'N', 'R']) {
      const cr = scored.filter((r) => r.category === c)
      if (cr.length) cats[c] = rate(cr.filter((r) => r.pass).length, cr.length)
    }
    const pass = scored.filter((r) => r.pass).length
    const harborish = scored.filter((r) => r.category !== 'R')
    toolLayer = {
      status: 'ran',
      success: rate(pass, scored.length),
      wilson95: wilson(pass, scored.length),
      model_tasks_only: rate(harborish.filter((r) => r.pass).length, harborish.length),
      per_category: cats,
      stable_tasks: [...byTask.entries()].filter(([, v]) => v === reps).length,
      tasks_scored: byTask.size,
      infra_failures: rows.filter((r) => r.infra).length,
      gate_integrity: { violations: scored.reduce((s, r) => s + r.gateViolations, 0), runs: scored.length },
      wilson_note: 'Wilson 95% treats runs as independent; runs of one task are correlated, so the interval is optimistic (draft section 1).',
      harness_tools_note: layer.habitatTools
        ? 'list_timers/list_reminders = the branch\'s createHabitatReadTools over the draft fixtures; stub_set_timer/stub_write_note harness-defined (draft section 2).'
        : 'list_timers/list_reminders/stub_* are harness-defined over draft fixtures (no real read tools at this ref).',
      rows
    }
  }

  // end-to-end subset through the router
  // E2E subset = tasks the draft marks "E2E" (draft section 0); older drafts without markers fall back to every task with an e2e check.
  const tagged = tasks.some((t) => t.tags.includes('E2E'))
  const e2eTasks = scorable.filter((t) => CHECKS[t.id]?.e2e && (!tagged || t.tags.includes('E2E')))
  const e2eRows: Any[] = []
  for (let rep = 0; rep < reps; rep++) {
    for (const t of e2eTasks) {
      const st = { ...freshState(), memory: fixtureMemory(), tasks: fixtureTasks(t.fixture, now) }
      const r = await runTurn(t.prompt, st, backend, now)
      e2eRows.push({ id: t.id, rep, handledBy: r.handledBy, capped: r.capped, pass: r.handledBy !== 'model_error' && CHECKS[t.id].e2e!(r.reply, st.tasks, now), reply: r.reply.slice(0, 300) })
    }
  }
  const e2ePass = e2eRows.filter((r) => r.pass).length
  return {
    status: 'ran',
    draft: draftPath,
    draft_sha256: createHash('sha256').update(readFileSync(draftPath)).digest('hex'),
    tasks_in_draft: tasks.length,
    held_out: held,
    pending_no_check: noCheck,
    tool_layer: toolLayer,
    end_to_end_router: {
      note: layer ? 'router + plain model turn (turn.ts); the agent/tools branch of runChat is NOT mirrored yet, so this is not the draft\'s e2e definition at this ref' : 'router + model, same order as runChat (no tool layer at this ref)',
      tasks: e2eTasks.map((t) => t.id),
      success: rate(e2ePass, e2eRows.length),
      wilson95: wilson(e2ePass, e2eRows.length),
      handled_by_router: e2eRows.filter((r) => r.handledBy === 'habitat').length,
      errors: e2eRows.filter((r) => r.handledBy === 'model_error').length,
      rows: e2eRows
    }
  }
}
