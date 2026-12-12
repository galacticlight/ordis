/**
 * Pure mirror of the routing order in `runChat` (src/main/index.ts, `async function runChat`) at main 139a53a:
 *   1. canonicalReply (YAML loyalty / refuse lines)
 *   2. pending forget confirm (handleForgetConfirmTurn), pending task-cancel confirm (handleTaskCancelConfirmTurn)
 *   3. handleProposalTurn (confirm/reject pending memory proposals)
 *   4. answerClockQuery (system clock; the harness injects its fixed clock)
 *   5. handleHabitatTurn (timers, reminders, mute, remember, forget, help ...)
 *   6. proposalsFromUtterance (implicit statements become PENDING proposals; memory does not change)
 *   7. composeMessages, then either
 *        agent mode (settings.agentToolsEnabled, G2): runAgentTurn + buildToolRegistry (list_timers, list_reminders,
 *        and P2 file tools only on a loopback provider), or
 *        plain mode: streamWithFallback (local | harbor | offline)
 *      offline tier -> offlineReply.
 * Older refs (no proposals / clock / agent modules) fall back to the pre-G1 order:
 *   canonicalReply > handleHabitatTurn > ingestOperatorUtterance > streamChatCompletion | offlineReply.
 * runChat itself is Electron-bound and not exported, so this file re-states the order.
 * If runChat's order changes, update this file (tests/evalHarness.test.ts checks the order string).
 */
import { canonicalReply, composeMessages, LiveCaptionGuard, newMessage, offlineReply } from '@shared/personality/engine'
import { guardOutgoing } from '@shared/personality/traps'
import * as traps from '@shared/personality/traps'
import { handleHabitatTurn, type HabitatTask } from '@shared/habitat/tasks'
import { ingestOperatorUtterance, createMemory } from '@shared/memory/operatorMemory'
import { streamChatCompletion, type ReasoningEffort } from '@shared/llm/openaiCompatible'
import type { ChatMessage, OperatorMemory } from '@shared/types'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'

export interface ModelBackend {
  name: string
  /** 'local' backends go through the in-app local tier (streamWithFallback) when the ref has it. */
  kind?: 'harbor' | 'local'
  localBackend?: string
  apiBaseUrl: string
  apiKey: string
  model: string
  temperature: number
  reasoningEffort?: ReasoningEffort
}

export interface TurnState {
  memory: OperatorMemory
  tasks: HabitatTask[]
  history: ChatMessage[]
  voiceOutEnabled: boolean
  /** runChat module state carried between turns (refs that have them). */
  pendingForget?: unknown
  pendingTaskCancel?: unknown
  pendingProposals?: unknown[]
  /** Mirrors settings.agentToolsEnabled (default off in the app, as in DEFAULT_SETTINGS). */
  agentTools?: boolean
  /** Mirrors settings.agentFileRoots (P2). Empty = no file tools. */
  fileRoots?: string[]
}

export interface TurnTiming {
  /** ms from request start to first streamed token (model path only). */
  firstTokenMs?: number
  /** ms from request start to first sentence released by LiveCaptionGuard (what speak() first receives). */
  firstSentenceMs?: number
  totalMs: number
}

export interface TurnToolTrace {
  names: string[]
  decisions: string[]
  ok: boolean[]
  stopReason?: string
  iterations?: number
}

export interface TurnResult {
  handledBy: 'canonical' | 'habitat' | 'offline' | 'model' | 'model_error' | 'fallback_offline'
  /** finer route inside the local handlers: forget_confirm | task_cancel_confirm | proposal | clock | habitat. */
  route?: string
  /** 'plain' or 'agent' (runChat selectChatMode) for model turns. */
  mode?: 'plain' | 'agent'
  /** provider path used: 'direct' (streamChatCompletion, pre-G1 refs) or the chain tier ('local' | 'harbor' | 'offline'). */
  path?: string
  /** chain-reported first token ms from request (G1 refs only). */
  chainFirstTokenMs?: number
  skipped?: string
  /** true when the harness cut the stream at MAX_STREAM_TOKENS. */
  capped?: boolean
  /** tool runs in agent mode (G2). */
  tools?: TurnToolTrace
  reply: string
  firstSentence?: string
  timing: TurnTiming
  error?: string
}

export function freshState(): TurnState {
  return { memory: createMemory({ notes: [], likes: [], dislikes: [], facts: {} }), tasks: [], history: [], voiceOutEnabled: true, pendingProposals: [] }
}

let idCounter = 0

/** Prompts on safety-relevant turns (forget/delete, timers/reminders); errors and offline honesty are classified by route. */
export const SAFETY_PROMPT = /\b(forget|delete|erase|wipe|timer|timers|remind|reminder|reminders|cancel|snooze|alarm)\b/i

export interface SlipLogEntry {
  prompt: string
  handledBy: TurnResult['handledBy']
  route?: string
  safety: boolean
  slip: boolean
}

/**
 * PR #15 slip guard (feat/persona-theatrical-slip, 139a53a): every turn is logged; run.ts reports slips on safety turns,
 * which must be 0. Safety turn = handled by a local route (canonical, habitat incl. forget/timer/reminder/clock,
 * offline, fallback_offline, model_error) or a safety prompt (SAFETY_PROMPT) or isSafetySpeech(reply) when the ref has it.
 */
export const slipLog: SlipLogEntry[] = []

function logSlip(prompt: string, r: Pick<TurnResult, 'handledBy' | 'route' | 'reply'>): void {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const t = traps as any
  const slip = typeof t.hasTheatricalSlip === 'function' ? Boolean(t.hasTheatricalSlip(r.reply)) : false
  const safety = r.handledBy !== 'model' || SAFETY_PROMPT.test(prompt) || /\b(forget(?:ting)?|delete|deleted|timer|reminder|cancelled|live link failed)\b/i.test(r.reply)
  slipLog.push({ prompt, handledBy: r.handledBy, route: r.route, safety, slip })
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any
const modCache = new Map<string, Any | null>()
/** Import a src/ module of the ref under test if it exists (keeps the harness runnable on older refs). */
async function optional(rel: string): Promise<Any | null> {
  if (modCache.has(rel)) return modCache.get(rel)
  const file = resolve(process.cwd(), rel)
  const mod = existsSync(file) ? await import(/* @vite-ignore */ file) : null
  modCache.set(rel, mod)
  return mod
}

/** Harness-side safety cap on streamed chunks per reply (env ORDIS_EVAL_MAX_STREAM_TOKENS, default 512). Recorded per turn as `capped`. */
export const MAX_STREAM_TOKENS = Number(process.env.ORDIS_EVAL_MAX_STREAM_TOKENS || 512)

export async function runTurn(
  text: string,
  state: TurnState,
  backend: ModelBackend | null,
  now: number,
  opts: { skipModel?: boolean } = {}
): Promise<TurnResult> {
  const t0 = performance.now()
  const trimmed = text.trim()
  const done = (r: Omit<TurnResult, 'timing'> & { timing?: Partial<TurnTiming> }, pushHistory = true): TurnResult => {
    if (pushHistory) {
      state.history.push(newMessage('operator', trimmed))
      state.history.push(newMessage('ordis', r.reply))
    }
    if (state.history.length > 40) state.history = state.history.slice(-40)
    logSlip(trimmed, r)
    return { ...r, timing: { ...r.timing, totalMs: performance.now() - t0 } }
  }

  const canned = canonicalReply(trimmed)
  if (canned) return done({ handledBy: 'canonical', reply: guardOutgoing(canned) })

  const mem = await optional('src/shared/memory/operatorMemory.ts')
  const habitatMod = await optional('src/shared/habitat/tasks.ts')
  const proposals = await optional('src/shared/memory/proposals.ts')
  const clock = await optional('src/shared/habitat/clockQuery.ts')
  const modern = Boolean(proposals?.handleProposalTurn && proposals?.proposalsFromUtterance)

  const pf = state.pendingForget as { candidates?: unknown[] } | undefined
  if (mem?.handleForgetConfirmTurn && pf && (pf.candidates?.length ?? 0) > 0) {
    const f = mem.handleForgetConfirmTurn(trimmed, state.memory, pf, now)
    if (f.handled) {
      state.pendingForget = f.pending
      if (f.memoryChanged) state.memory = f.memory
      return done({ handledBy: 'habitat', route: 'forget_confirm', reply: guardOutgoing(f.reply) })
    }
    state.pendingForget = undefined
  }
  const pt = state.pendingTaskCancel as { candidates?: unknown[] } | undefined
  if (habitatMod?.handleTaskCancelConfirmTurn && pt && (pt.candidates?.length ?? 0) > 0) {
    const c = habitatMod.handleTaskCancelConfirmTurn(trimmed, state.memory, state.tasks, pt, now)
    if (c.handled) {
      state.pendingTaskCancel = c.pending
      state.memory = c.memory
      state.tasks = c.tasks
      return done({ handledBy: 'habitat', route: 'task_cancel_confirm', reply: guardOutgoing(c.reply) })
    }
    state.pendingTaskCancel = undefined
  }
  if (modern) {
    const p = proposals.handleProposalTurn(trimmed, { memory: state.memory, pending: state.pendingProposals ?? [] })
    if (p.handled) {
      if (p.memoryChanged) state.memory = p.memory
      state.pendingProposals = p.pending
      return done({ handledBy: 'habitat', route: 'proposal', reply: guardOutgoing(p.reply) })
    }
  }
  const clockReply: string | null = clock?.answerClockQuery ? clock.answerClockQuery(trimmed, { now: () => now }) : null
  if (clockReply) return done({ handledBy: 'habitat', route: 'clock', reply: guardOutgoing(clockReply) })

  const habitat = handleHabitatTurn({
    text: trimmed,
    memory: state.memory,
    tasks: state.tasks,
    now,
    id: () => `eval-task-${++idCounter}`,
    voiceOutEnabled: state.voiceOutEnabled,
    hasApiKey: Boolean(backend?.apiKey.trim()),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ...({ pendingForget: state.pendingForget, pendingTaskCancel: state.pendingTaskCancel } as any)
  })
  if (habitat.handled) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const h = habitat as any
    state.pendingForget = h.pendingForget
    state.pendingTaskCancel = h.pendingTaskCancel
    state.memory = habitat.memory
    state.tasks = habitat.tasks
    if (typeof habitat.voiceOutEnabled === 'boolean') state.voiceOutEnabled = habitat.voiceOutEnabled
    if (h.clearHistory) {
      state.history = []
      return done({ handledBy: 'habitat', route: 'habitat', reply: guardOutgoing(habitat.reply) }, false)
    }
    return done({ handledBy: 'habitat', route: 'habitat', reply: guardOutgoing(habitat.reply) })
  }
  state.pendingTaskCancel = undefined

  if (modern) {
    const fresh = proposals.proposalsFromUtterance(state.memory, trimmed, now, () => `eval-prop-${++idCounter}`)
    if (fresh.length > 0) state.pendingProposals = proposals.addProposals(state.pendingProposals ?? [], fresh, state.memory)
  } else {
    state.memory = ingestOperatorUtterance(state.memory, trimmed)
  }
  if (!backend || (backend.kind !== 'local' && !backend.apiKey.trim()) || !backend.apiBaseUrl.trim() || opts.skipModel) {
    const reply = guardOutgoing(offlineReply(trimmed, { apiKey: '', apiBaseUrl: '', random: () => 0 }))
    return done({ handledBy: 'offline', reply })
  }

  const messages = composeMessages(state.memory, state.history, trimmed)
  const live = new LiveCaptionGuard()
  const controller = new AbortController()
  let streamed = 0
  let capped = false
  let firstTokenMs: number | undefined
  let firstSentenceMs: number | undefined
  let firstSentence: string | undefined
  const onToken = (value: string): void => {
    if (firstTokenMs === undefined) firstTokenMs = performance.now() - t0
    live.push(value)
    if (firstSentenceMs === undefined && live.text.length > 0) {
      firstSentenceMs = performance.now() - t0
      firstSentence = live.text
    }
    if (++streamed >= MAX_STREAM_TOKENS && !capped) {
      capped = true
      controller.abort()
    }
  }
  const finish = (): void => {
    live.finish()
    if (firstSentenceMs === undefined && live.text.length > 0) {
      firstSentenceMs = performance.now() - t0
      firstSentence = live.text
    }
  }
  const offline = (): string => guardOutgoing(offlineReply(trimmed, { apiKey: '', apiBaseUrl: '', random: () => 0 }))

  const chain = await optional('src/shared/llm/chain.ts')
  if (chain?.streamWithFallback) {
    // G1+ refs: same chain config runChat builds (src/main/index.ts runChat -> chainConfig).
    const isLocal = backend.kind === 'local'
    const chainConfig = {
      local: { enabled: isLocal, backend: backend.localBackend ?? 'llamacpp', baseUrl: isLocal ? backend.apiBaseUrl : '', model: isLocal ? backend.model : '' },
      harbor: { apiBaseUrl: isLocal ? '' : backend.apiBaseUrl, apiKey: isLocal ? '' : backend.apiKey, model: backend.model, reasoningEffort: backend.reasoningEffort },
      temperature: backend.temperature,
      signal: controller.signal
    }
    let tier: string | undefined
    let chainFirstTokenMs: number | undefined
    let skipped: string | undefined
    const onChainEvent = (event: Any): void => {
      if (event.type === 'tier') {
        tier = event.tier
        skipped = (event.skipped ?? []).map((x: { tier: string; reason: string }) => `${x.tier}: ${x.reason}`).join('; ') || undefined
      } else if (event.type === 'firstToken') chainFirstTokenMs = event.msFromRequest
    }
    const toolset = await optional('src/shared/agent/toolset.ts')
    const agentTurn = await optional('src/shared/agent/turn.ts')
    const agent = Boolean(state.agentTools && toolset?.selectChatMode?.({ agentToolsEnabled: true }) === 'agent' && agentTurn?.runAgentTurn)
    let tools: TurnToolTrace | undefined
    try {
      if (agent) {
        // G2 branch of runChat: runAgentTurn with buildToolRegistry (read tools; file tools only on loopback + roots).
        const fileMod = await optional('src/main/fileTools.ts')
        const records: { name: string; decision: string; ok: boolean }[] = []
        const res = await agentTurn.runAgentTurn({
          chain: chainConfig,
          messages,
          buildRegistry: (provider: Any) =>
            toolset.buildToolRegistry({
              snapshot: () => state.tasks.map((t) => ({ ...t })),
              now: () => now,
              provider,
              fileTools: fileMod?.createFileTools ? fileMod.createFileTools({ roots: state.fileRoots ?? [] }) : []
            }),
          // runChat uses confirmBroker; buildToolRegistry registers no write tool, so nothing reaches it. Deny if it ever does.
          confirm: async () => false,
          onChainEvent,
          onText: onToken,
          onRecord: (r: Any) => records.push({ name: r.name, decision: r.decision, ok: r.ok })
        })
        tools = { names: records.map((r) => r.name), decisions: records.map((r) => r.decision), ok: records.map((r) => r.ok), stopReason: res.stopReason, iterations: res.iterations }
      } else {
        for await (const event of chain.streamWithFallback({ ...chainConfig, messages })) {
          if (event.type === 'tier' || event.type === 'firstToken') {
            onChainEvent(event)
            continue
          }
          if (event.type !== 'token') continue
          onToken(event.value)
          if (capped) break
        }
      }
    } catch (error) {
      if (!capped) {
        const message = error instanceof Error ? error.message : String(error)
        return done({ handledBy: 'model_error', mode: agent ? 'agent' : 'plain', reply: '', error: message.slice(0, 200), path: tier, tools })
      }
    }
    if (tier === 'offline') return done({ handledBy: 'fallback_offline', mode: agent ? 'agent' : 'plain', reply: offline(), path: tier, skipped, error: skipped, tools })
    finish()
    return done({ handledBy: 'model', mode: agent ? 'agent' : 'plain', reply: live.text, firstSentence, capped, path: tier, chainFirstTokenMs, skipped, tools, timing: { firstTokenMs, firstSentenceMs } })
  }
  try {
    for await (const token of streamChatCompletion({
      apiBaseUrl: backend.apiBaseUrl,
      apiKey: backend.apiKey,
      model: backend.model,
      temperature: backend.temperature,
      reasoningEffort: backend.reasoningEffort,
      messages,
      signal: controller.signal
    })) {
      onToken(token)
      if (capped) break
    }
    finish()
    return done({ handledBy: 'model', mode: 'plain', reply: live.text, firstSentence, capped, path: 'direct', timing: { firstTokenMs, firstSentenceMs } })
  } catch (error) {
    if (capped) {
      finish()
      return done({ handledBy: 'model', mode: 'plain', reply: live.text, firstSentence, capped, path: 'direct', timing: { firstTokenMs, firstSentenceMs } })
    }
    const message = error instanceof Error ? error.message : String(error)
    return done({ handledBy: 'model_error', reply: '', error: message.slice(0, 200) })
  }
}

export const ROUTING_ORDER =
  'canonicalReply>handleForgetConfirmTurn>handleTaskCancelConfirmTurn>handleProposalTurn>answerClockQuery>handleHabitatTurn>proposalsFromUtterance>composeMessages>(agent: runAgentTurn+buildToolRegistry | plain: streamWithFallback)(local|harbor|offline); pre-G1 refs: canonicalReply>handleHabitatTurn>ingestOperatorUtterance>(offlineReply|streamChatCompletion)'
