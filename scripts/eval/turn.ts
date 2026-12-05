/**
 * Pure mirror of the routing order in `runChat` (src/main/index.ts, `async function runChat`):
 *   1. canonicalReply (YAML loyalty / refuse lines)
 *   2. handleHabitatTurn (timers, reminders, mute, remember, help ...)
 *   3. ingestOperatorUtterance, then live model (composeMessages + streamChatCompletion)
 *      or offlineReply when no key / base URL.
 * runChat itself is Electron-bound and not exported, so this file re-states the order.
 * If runChat's order changes, update this file (tests/evalHarness.test.ts checks the order string).
 */
import { canonicalReply, composeMessages, LiveCaptionGuard, newMessage, offlineReply } from '@shared/personality/engine'
import { guardOutgoing } from '@shared/personality/traps'
import { handleHabitatTurn, type HabitatTask } from '@shared/habitat/tasks'
import { ingestOperatorUtterance, createMemory } from '@shared/memory/operatorMemory'
import { streamChatCompletion, type ReasoningEffort } from '@shared/llm/openaiCompatible'
import type { ChatMessage, OperatorMemory } from '@shared/types'

export interface ModelBackend {
  name: string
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
}

export interface TurnTiming {
  /** ms from request start to first streamed token (model path only). */
  firstTokenMs?: number
  /** ms from request start to first sentence released by LiveCaptionGuard (what speak() first receives). */
  firstSentenceMs?: number
  totalMs: number
}

export interface TurnResult {
  handledBy: 'canonical' | 'habitat' | 'offline' | 'model' | 'model_error'
  /** true when the harness cut the stream at MAX_STREAM_TOKENS (Ordis sends no max_tokens; small local models can loop). */
  capped?: boolean
  reply: string
  firstSentence?: string
  timing: TurnTiming
  error?: string
}

export function freshState(): TurnState {
  return { memory: createMemory({ notes: [], likes: [], dislikes: [], facts: {} }), tasks: [], history: [], voiceOutEnabled: true }
}

let idCounter = 0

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
  const done = (r: Omit<TurnResult, 'timing'> & { timing?: Partial<TurnTiming> }): TurnResult => {
    state.history.push(newMessage('operator', trimmed))
    state.history.push(newMessage('ordis', r.reply))
    if (state.history.length > 40) state.history = state.history.slice(-40)
    return { ...r, timing: { ...r.timing, totalMs: performance.now() - t0 } }
  }

  const canned = canonicalReply(trimmed)
  if (canned) return done({ handledBy: 'canonical', reply: guardOutgoing(canned) })

  const habitat = handleHabitatTurn({
    text: trimmed,
    memory: state.memory,
    tasks: state.tasks,
    now,
    id: () => `eval-task-${++idCounter}`,
    voiceOutEnabled: state.voiceOutEnabled,
    hasApiKey: Boolean(backend?.apiKey.trim())
  })
  if (habitat.handled) {
    state.memory = habitat.memory
    state.tasks = habitat.tasks
    if (typeof habitat.voiceOutEnabled === 'boolean') state.voiceOutEnabled = habitat.voiceOutEnabled
    return done({ handledBy: 'habitat', reply: guardOutgoing(habitat.reply) })
  }

  state.memory = ingestOperatorUtterance(state.memory, trimmed)
  if (!backend || !backend.apiKey.trim() || !backend.apiBaseUrl.trim() || opts.skipModel) {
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
      if (firstTokenMs === undefined) firstTokenMs = performance.now() - t0
      live.push(token)
      if (++streamed >= MAX_STREAM_TOKENS) {
        capped = true
        controller.abort()
        break
      }
      if (firstSentenceMs === undefined && live.text.length > 0) {
        firstSentenceMs = performance.now() - t0
        firstSentence = live.text
      }
    }
    live.finish()
    if (firstSentenceMs === undefined && live.text.length > 0) {
      firstSentenceMs = performance.now() - t0
      firstSentence = live.text
    }
    return done({ handledBy: 'model', reply: live.text, firstSentence, capped, timing: { firstTokenMs, firstSentenceMs } })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return done({ handledBy: 'model_error', reply: '', error: message.slice(0, 200) })
  }
}

export const ROUTING_ORDER = 'canonicalReply>handleHabitatTurn>ingestOperatorUtterance>(offlineReply|streamChatCompletion)'
