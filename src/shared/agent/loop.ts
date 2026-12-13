import type { ChatEvent } from '../llm/openaiCompatible'
import type { ParsedToolCall, WireMessage } from '../llm/toolCalls'
import { ToolMarkupFilter } from '../llm/toolMarkup'
import type { ToolExecutor, ToolRunRecord } from './executor'

export interface AgentLoopOptions {
  /** One model round. `useTools` is false only for the final tool-less call; the stream decides which specs to send. */
  stream: (messages: WireMessage[], useTools: boolean) => AsyncIterable<ChatEvent>
  executor: ToolExecutor
  messages: WireMessage[]
  /** Model round trips that may carry `tools`. After that one final tool-less call forces a text answer. */
  maxIterations?: number
  /** Tool calls executed per model turn; extra calls get an error result (never silently dropped). */
  maxCallsPerTurn?: number
  signal?: AbortSignal
  onText?: (text: string) => void
  onToolStart?: (call: ParsedToolCall) => void
  onToolEnd?: (record: ToolRunRecord) => void
}

export interface AgentLoopResult {
  text: string
  messages: WireMessage[]
  records: ToolRunRecord[]
  iterations: number
  stopReason: 'final' | 'max_iterations' | 'aborted'
}

export const DEFAULT_MAX_ITERATIONS = 4
export const DEFAULT_MAX_CALLS_PER_TURN = 4

export async function runAgentLoop(options: AgentLoopOptions): Promise<AgentLoopResult> {
  const maxIterations = options.maxIterations ?? DEFAULT_MAX_ITERATIONS
  const maxCalls = options.maxCallsPerTurn ?? DEFAULT_MAX_CALLS_PER_TURN
  const messages = [...options.messages]
  const records: ToolRunRecord[] = []
  let iterations = 0

  const turn = async (useTools: boolean): Promise<{ text: string; calls: ParsedToolCall[] }> => {
    let text = ''
    let calls: ParsedToolCall[] = []
    // Raw `<tool_call>{...}</tool_call>` that a small model writes into the text is dropped here (never run, never shown,
    // never spoken, never replayed to the model). Only the structured `tool_calls` channel executes tools.
    const markup = new ToolMarkupFilter()
    const take = (chunk: string): void => {
      if (chunk.length === 0) return
      text += chunk
      options.onText?.(chunk)
    }
    for await (const event of options.stream(messages, useTools)) {
      if (event.type === 'text') take(markup.push(event.text))
      else calls = event.calls
    }
    take(markup.flush())
    return { text, calls }
  }

  while (iterations < maxIterations) {
    if (options.signal?.aborted) return { text: '', messages, records, iterations, stopReason: 'aborted' }
    iterations += 1
    const { text, calls } = await turn(true)
    if (calls.length === 0) return { text, messages, records, iterations, stopReason: 'final' }

    messages.push({
      role: 'assistant',
      content: text.length > 0 ? text : null,
      tool_calls: calls.map((c) => ({
        id: c.id,
        type: 'function',
        function: { name: c.name, arguments: c.argumentsRaw || '{}' }
      }))
    })
    for (const [i, call] of calls.entries()) {
      if (options.signal?.aborted) return { text, messages, records, iterations, stopReason: 'aborted' }
      if (i >= maxCalls) {
        messages.push({ role: 'tool', tool_call_id: call.id, content: 'Error: too many tool calls in one turn; not run.' })
        continue
      }
      options.onToolStart?.(call)
      const outcome = await options.executor.run(call, { signal: options.signal })
      records.push(outcome.record)
      options.onToolEnd?.(outcome.record)
      messages.push({ role: 'tool', tool_call_id: call.id, content: outcome.content })
    }
  }

  // Budget spent: one last call without tools so the user still gets a spoken answer.
  const final = await turn(false)
  return { text: final.text, messages, records, iterations, stopReason: 'max_iterations' }
}
