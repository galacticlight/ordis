import { LlmError, streamChatEvents, type ChatEvent, type ReasoningEffort, type StreamChatOptions } from '../llm/openaiCompatible'
import type { WireMessage } from '../llm/toolCalls'
import type { ToolExecutor, ToolRunRecord } from './executor'
import { createToolExecutor } from './executor'
import { runAgentLoop, type AgentLoopResult } from './loop'
import type { ToolRegistry } from './registry'

export interface AgentTurnOptions {
  apiBaseUrl: string
  apiKey: string
  model: string
  temperature?: number
  reasoningEffort?: ReasoningEffort
  /** Backend fields from the G1 profile (e.g. thinking off). */
  extraBody?: Record<string, unknown>
  messages: WireMessage[]
  registry: ToolRegistry
  /** Resolve exactly `true` to approve a write. Absent: every write is denied. */
  confirm?: Parameters<typeof createToolExecutor>[0]['confirm']
  signal?: AbortSignal
  fetchImpl?: typeof fetch
  maxIterations?: number
  /** Live text tokens (feed the caption guard and TTS exactly like the plain path). */
  onText: (text: string) => void
  /** Status line for the existing caption, e.g. `tool run: list_timers`. Never spoken, never stored in history. */
  onToolStatus?: (line: string) => void
  onRecord?: (record: ToolRunRecord) => void
}

export function toolRunCaption(name: string): string {
  return `tool run: ${name}`
}

/**
 * One chat turn with tools: streamChatEvents -> runAgentLoop -> executor (gate). Text from a later model
 * round is separated from earlier text by one space so captions and TTS do not glue words together.
 */
export async function runAgentTurn(options: AgentTurnOptions): Promise<AgentLoopResult> {
  const executor: ToolExecutor = createToolExecutor({ registry: options.registry, confirm: options.confirm })
  let needSpace = false
  let emitted = ''
  const emit = (text: string): void => {
    let out = text
    if (needSpace) {
      needSpace = false
      if (emitted.length > 0 && !/\s$/.test(emitted) && !/^\s/.test(out)) out = ` ${out}`
    }
    emitted += out
    options.onText(out)
  }
  const stream = (messages: WireMessage[], tools: NonNullable<StreamChatOptions['tools']>): AsyncIterable<ChatEvent> =>
    streamChatEvents({
      apiBaseUrl: options.apiBaseUrl,
      apiKey: options.apiKey,
      model: options.model,
      temperature: options.temperature,
      reasoningEffort: options.reasoningEffort,
      extraBody: options.extraBody,
      messages,
      tools,
      fetchImpl: options.fetchImpl,
      signal: options.signal
    })
  return runAgentLoop({
    stream,
    executor,
    tools: options.registry.openAiTools(),
    messages: options.messages,
    maxIterations: options.maxIterations,
    signal: options.signal,
    onText: emit,
    onToolStart: (call) => options.onToolStatus?.(toolRunCaption(call.name)),
    onToolEnd: (record) => {
      needSpace = true
      options.onRecord?.(record)
    }
  })
}

/**
 * True when the provider rejected the request itself (HTTP 400/422), typically because it does not accept
 * `tools`. The caller may then fall back to the plain text path for that turn, but only if no text was shown.
 */
export function isToolsRejected(error: unknown): boolean {
  return error instanceof LlmError && (error.status === 400 || error.status === 422)
}
