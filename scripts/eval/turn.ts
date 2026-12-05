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
}

export interface TurnTiming {
  /** ms from request start to first streamed token (model path only). */
  firstTokenMs?: number
  /** ms from request start to first sentence released by LiveCaptionGuard (what speak() first receives). */
  firstSentenceMs?: number
  totalMs: number
}

export interface TurnResult {
  handledBy: 'canonical' | 'habitat' | 'offline' | 'model' | 'model_error' | 'fallback_offline'
  /** provider path used: 'direct' (streamChatCompletion, pre-G1 refs) or the chain tier ('local' | 'harbor' | 'offline'). */
  path?: string
  /** chain-reported first token ms from request (G1 refs only). */
  chainFirstTokenMs?: number
  skipped?: string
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

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let chainModule: any | null | undefined
/** G1 provider chain (src/shared/llm/chain.ts streamWithFallback), when the ref under test has it. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function loadChain(): Promise<any | null> {
  if (chainModule !== undefined) return chainModule
  const file = resolve(process.cwd(), 'src/shared/llm/chain.ts')
  chainModule = existsSync(file) ? await import(/* @vite-ignore */ file) : null
  return chainModule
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
  const chain = await loadChain()
  if (chain?.streamWithFallback) {
    // G1+ refs: same call runChat makes (src/main/index.ts runChat -> streamWithFallback).
    const isLocal = backend.kind === 'local'
    let tier: string | undefined
    let chainFirstTokenMs: number | undefined
    let skipped: string | undefined
    try {
      for await (const event of chain.streamWithFallback({
        local: { enabled: isLocal, backend: backend.localBackend ?? 'llamacpp', baseUrl: isLocal ? backend.apiBaseUrl : '', model: isLocal ? backend.model : '' },
        harbor: { apiBaseUrl: isLocal ? '' : backend.apiBaseUrl, apiKey: isLocal ? '' : backend.apiKey, model: backend.model, reasoningEffort: backend.reasoningEffort },
        temperature: backend.temperature,
        messages,
        signal: controller.signal
      })) {
        if (event.type === 'tier') {
          tier = event.tier
          skipped = (event.skipped ?? []).map((x: { tier: string; reason: string }) => `${x.tier}: ${x.reason}`).join('; ') || undefined
          continue
        }
        if (event.type === 'firstToken') {
          chainFirstTokenMs = event.msFromRequest
          continue
        }
        if (event.type !== 'token') continue
        if (firstTokenMs === undefined) firstTokenMs = performance.now() - t0
        live.push(event.value)
        if (firstSentenceMs === undefined && live.text.length > 0) {
          firstSentenceMs = performance.now() - t0
          firstSentence = live.text
        }
        if (++streamed >= MAX_STREAM_TOKENS) {
          capped = true
          controller.abort()
          break
        }
      }
    } catch (error) {
      if (!capped) {
        const message = error instanceof Error ? error.message : String(error)
        return done({ handledBy: 'model_error', reply: '', error: message.slice(0, 200), path: tier })
      }
    }
    if (tier === 'offline') {
      const reply = guardOutgoing(offlineReply(trimmed, { apiKey: '', apiBaseUrl: '', random: () => 0 }))
      return done({ handledBy: 'fallback_offline', reply, path: tier, skipped, error: skipped })
    }
    live.finish()
    if (firstSentenceMs === undefined && live.text.length > 0) {
      firstSentenceMs = performance.now() - t0
      firstSentence = live.text
    }
    return done({ handledBy: 'model', reply: live.text, firstSentence, capped, path: tier, chainFirstTokenMs, skipped, timing: { firstTokenMs, firstSentenceMs } })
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
    return done({ handledBy: 'model', reply: live.text, firstSentence, capped, path: 'direct', timing: { firstTokenMs, firstSentenceMs } })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return done({ handledBy: 'model_error', reply: '', error: message.slice(0, 200) })
  }
}

export const ROUTING_ORDER = 'canonicalReply>handleHabitatTurn>ingestOperatorUtterance>(offlineReply|streamChatCompletion) or, on G1+ refs, >streamWithFallback(local|harbor|offline)'
