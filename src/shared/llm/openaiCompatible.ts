import { ToolCallAccumulator, type OpenAiToolSpec, type ParsedToolCall, type WireMessage } from './toolCalls'
import { NO_REDIRECT } from './fetchGuard'
import { parseSseTokenEntropies, type TokenEntropy } from './tokenEntropy'

export type { OpenAiToolSpec, ParsedToolCall, WireMessage } from './toolCalls'

export interface ChatTurn {
  role: 'system' | 'user' | 'assistant'
  content: string
}

export type ReasoningEffort = 'low' | 'medium' | 'high' | 'xhigh'

export interface StreamChatOptions {
  apiBaseUrl: string
  apiKey: string
  model: string
  temperature?: number
  /** OpenAI-compat `max_tokens` (see docs/LOCAL_MODEL.md). */
  maxTokens?: number
  reasoningEffort?: ReasoningEffort
  messages: (ChatTurn | WireMessage)[]
  /** G2: when non-empty, sent as `tools` (+ `tool_choice` when not `auto`). Absent = request body identical to before. */
  tools?: OpenAiToolSpec[]
  toolChoice?: 'auto' | 'none' | 'required'
  /** Backend-specific fields (e.g. local thinking switches). Never overrides model/stream/messages. */
  extraBody?: Record<string, unknown>
  /** Viz only (vizEnabled + llama.cpp). Absent = request body identical to before. Never sent with tools. */
  topLogprobs?: number
  /** Viz only: per-token entropy parsed from the same SSE lines. Never affects the yielded text. */
  onTokenEntropy?: (entropies: TokenEntropy[]) => void
  fetchImpl?: typeof fetch
  signal?: AbortSignal
}

export class LlmError extends Error {
  readonly status: number | undefined

  constructor(message: string, status?: number) {
    super(message)
    this.name = 'LlmError'
    this.status = status
  }
}

function normalizeBase(url: string): string {
  return url.replace(/\/+$/, '')
}

export function chatCompletionsUrl(apiBaseUrl: string): string {
  return `${normalizeBase(apiBaseUrl)}/chat/completions`
}

/**
 * OpenAI-compatible chat.completions body.
 * Chat completions is stateless: never send `store` or `previous_response_id`.
 * Overlay Harbor uses top-level `reasoning_effort` (xAI grok-4.6).
 * Do not send presence_penalty, frequency_penalty, or stop — reasoning models reject them.
 */
/**
 * Keys extraBody may not set (QA PQE-36 L-2). extraBody is spread first, so without this it could inject `tools` or
 * `tool_choice` (the tools guard below only sees options.tools), turn on `logprobs`/`top_logprobs` while viz is off,
 * or override request fields this function owns. Such keys are dropped from extraBody; backend switches such as
 * reasoning_effort and chat_template_kwargs still pass through.
 */
export const EXTRA_BODY_BLOCKED_KEYS: readonly string[] = [
  'tools',
  'tool_choice',
  'functions',
  'function_call',
  'logprobs',
  'top_logprobs',
  'model',
  'stream',
  'messages',
  'store',
  'previous_response_id'
]

function safeExtraBody(extra: Record<string, unknown> | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (!extra) return out
  for (const [k, v] of Object.entries(extra)) {
    // QA round 3 I-1: match case-insensitively and ignore surrounding spaces ('Tools', 'TOOLS', 'tools ').
    if (EXTRA_BODY_BLOCKED_KEYS.includes(k.trim().toLowerCase())) continue
    Object.defineProperty(out, k, { value: v, enumerable: true, writable: true, configurable: true })
  }
  return out
}

export function chatCompletionsBody(options: StreamChatOptions): Record<string, unknown> {
  const body: Record<string, unknown> = {
    ...safeExtraBody(options.extraBody),
    model: options.model,
    stream: true,
    messages: options.messages
  }
  if (options.temperature !== undefined) {
    body.temperature = options.temperature
  } else {
    body.temperature = 0.85
  }
  if (options.reasoningEffort) {
    body.reasoning_effort = options.reasoningEffort
  }
  if (options.maxTokens !== undefined) {
    body.max_tokens = options.maxTokens
  }
  if (options.tools && options.tools.length > 0) {
    body.tools = options.tools
    // `auto` is the default when tools are present; Ollama's /v1/chat/completions lists `tool_choice` as
    // unsupported (docs/api/openai-compatibility.mdx), so only send it when it differs from the default.
    if (options.toolChoice && options.toolChoice !== 'auto') body.tool_choice = options.toolChoice
  }
  // Viz opt-in. llama.cpp rejects logprobs with tools + stream (server-common.cpp:1757), so never combine them.
  const bodyHasTools = Array.isArray(body.tools) && body.tools.length > 0
  if (options.topLogprobs !== undefined && !(options.tools && options.tools.length > 0) && !bodyHasTools) {
    body.logprobs = true
    body.top_logprobs = options.topLogprobs
  }
  return body
}

/**
 * Shared request headers for every OpenAI-compatible call (chat, /models, health).
 * A missing or whitespace-only key omits Authorization entirely, so the request
 * never sends `Bearer ` (needed by keyless llama.cpp / MLX-LM / Ollama, and by
 * streamChatEvents on the tools branch).
 */
export function chatHeaders(apiKey: string): Record<string, string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (apiKey.trim()) headers.Authorization = `Bearer ${apiKey}`
  return headers
}

/**
 * Stream an OpenAI-compatible chat.completions request.
 * Yields text tokens only. UI must not block on this.
 */
export async function* streamChatCompletion(
  options: StreamChatOptions
): AsyncGenerator<string, void, unknown> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  if (typeof fetchImpl !== 'function') {
    throw new LlmError('No fetch implementation available')
  }

  const endpoint = chatCompletionsUrl(options.apiBaseUrl)
  const response = await fetchImpl(endpoint, {
    method: 'POST',
    headers: chatHeaders(options.apiKey),
    body: JSON.stringify(chatCompletionsBody(options)),
    signal: options.signal,
    ...NO_REDIRECT
  })

  if (!response.ok) {
    const body = await response.text().catch(() => '')
    throw new LlmError(
      `Vocalizer link failed (${response.status}): ${body.slice(0, 240)}`,
      response.status
    )
  }

  if (!response.body) {
    throw new LlmError('Vocalizer returned an empty body')
  }

  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let carry = ''
  let yielded = 0

  const handle = (line: string): string | null => {
    const failure = parseSseError(line)
    if (failure !== null) {
      throw new LlmError(`Vocalizer stream failed: ${failure.slice(0, 240)}`)
    }
    if (options.topLogprobs !== undefined && options.onTokenEntropy) {
      const entropies = parseSseTokenEntropies(line)
      if (entropies.length > 0) {
        try {
          options.onTokenEntropy(entropies)
        } catch {
          // Viz must never break a reply.
        }
      }
    }
    return parseSseLine(line)
  }

  while (true) {
    const { done, value } = await reader.read()
    if (done) {
      break
    }
    carry += decoder.decode(value, { stream: true })
    const lines = carry.split('\n')
    carry = lines.pop() ?? ''
    for (const line of lines) {
      const token = handle(line)
      if (token === null) {
        continue
      }
      if (token === '[DONE]') {
        if (yielded === 0) throw new LlmError('Vocalizer returned no text')
        return
      }
      yielded += 1
      yield token
    }
  }

  // The stream may end without a trailing newline or [DONE]; do not drop the last event.
  const tail = handle(carry + decoder.decode())
  if (tail !== null && tail !== '[DONE]') {
    yielded += 1
    yield tail
  }
  if (yielded === 0) {
    throw new LlmError('Vocalizer returned no text')
  }
}

/** Message of an in-stream `data: {"error": ...}` event, or null when the line is not one. */
export function parseSseError(line: string): string | null {
  const trimmed = line.trim()
  if (!trimmed.startsWith('data:')) {
    return null
  }
  try {
    const json = JSON.parse(trimmed.slice(5).trim()) as { error?: unknown }
    if (json.error === undefined || json.error === null) {
      return null
    }
    const err = json.error
    if (typeof err === 'string') return err
    const message = (err as { message?: unknown }).message
    return typeof message === 'string' ? message : 'unknown error'
  } catch {
    return null
  }
}

export type ChatEvent =
  | { type: 'text'; text: string }
  | { type: 'tool_calls'; calls: ParsedToolCall[]; finishReason: string | null }

interface SseChunk {
  text: string | null
  toolCalls: unknown
  finishReason: string | null
}

/** Structured view of one SSE line: text delta, raw `tool_calls` fragments, finish_reason. Null for non-data lines. */
export function parseSseChunk(line: string): SseChunk | '[DONE]' | null {
  const trimmed = line.trim()
  if (!trimmed.startsWith('data:')) return null
  const data = trimmed.slice(5).trim()
  if (data === '[DONE]') return '[DONE]'
  try {
    const json = JSON.parse(data) as {
      choices?: {
        delta?: { content?: string | null; tool_calls?: unknown }
        message?: { content?: string | null; tool_calls?: unknown }
        finish_reason?: string | null
      }[]
    }
    const choice = json.choices?.[0]
    // Some servers answer a streaming request with a whole `message` (llama.cpp doc sample is non-streaming).
    const part = choice?.delta ?? choice?.message
    const content = part?.content
    return {
      text: typeof content === 'string' && content.length > 0 ? content : null,
      toolCalls: part?.tool_calls ?? choice?.message?.tool_calls,
      finishReason: typeof choice?.finish_reason === 'string' ? choice.finish_reason : null
    }
  } catch {
    return null
  }
}

/**
 * Tool-aware sibling of streamChatCompletion: yields `text` events as tokens arrive, then one `tool_calls`
 * event if the model asked for tools (fragments merged by ToolCallAccumulator).
 * streamChatCompletion is intentionally left untouched so provider work on it (G1) does not conflict.
 * Headers come from the shared `chatHeaders(apiKey)` (no `Bearer ` for a keyless local server).
 */
export async function* streamChatEvents(
  options: StreamChatOptions
): AsyncGenerator<ChatEvent, void, unknown> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  if (typeof fetchImpl !== 'function') {
    throw new LlmError('No fetch implementation available')
  }
  const response = await fetchImpl(chatCompletionsUrl(options.apiBaseUrl), {
    method: 'POST',
    headers: chatHeaders(options.apiKey),
    body: JSON.stringify(chatCompletionsBody(options)),
    signal: options.signal,
    // Do not follow: a 3xx to another origin would resend this POST, which may include tool results.
    ...NO_REDIRECT
  })
  if (!response.ok) {
    const body = await response.text().catch(() => '')
    throw new LlmError(
      `Vocalizer link failed (${response.status}): ${body.slice(0, 240)}`,
      response.status
    )
  }
  if (!response.body) {
    throw new LlmError('Vocalizer returned an empty body')
  }

  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  const acc = new ToolCallAccumulator()
  let carry = ''
  let yielded = 0
  let finishReason: string | null = null
  let finished = false

  const consume = (line: string): ChatEvent[] => {
    const failure = parseSseError(line)
    if (failure !== null) {
      throw new LlmError(`Vocalizer stream failed: ${failure.slice(0, 240)}`)
    }
    const chunk = parseSseChunk(line)
    if (chunk === null) return []
    if (chunk === '[DONE]') {
      finished = true
      return []
    }
    acc.push(chunk.toolCalls)
    if (chunk.finishReason) finishReason = chunk.finishReason
    if (chunk.text === null) return []
    yielded += 1
    return [{ type: 'text', text: chunk.text }]
  }

  while (!finished) {
    const { done, value } = await reader.read()
    if (done) break
    carry += decoder.decode(value, { stream: true })
    const lines = carry.split('\n')
    carry = lines.pop() ?? ''
    for (const line of lines) {
      for (const event of consume(line)) yield event
      if (finished) break
    }
  }
  if (!finished) {
    for (const event of consume(carry + decoder.decode())) yield event
  }

  const calls = acc.finish()
  if (calls.length > 0) {
    yield { type: 'tool_calls', calls, finishReason }
    return
  }
  if (yielded === 0) throw new LlmError('Vocalizer returned no text')
}

export function parseSseLine(line: string): string | null {
  const trimmed = line.trim()
  if (trimmed.length === 0 || trimmed.startsWith(':')) {
    return null
  }
  if (!trimmed.startsWith('data:')) {
    return null
  }
  const data = trimmed.slice(5).trim()
  if (data === '[DONE]') {
    return '[DONE]'
  }
  try {
    const json = JSON.parse(data) as {
      choices?: { delta?: { content?: string | null }; finish_reason?: string | null }[]
    }
    const content = json.choices?.[0]?.delta?.content
    if (typeof content === 'string' && content.length > 0) {
      return content
    }
    return null
  } catch {
    return null
  }
}
