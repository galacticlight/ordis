import { NO_REDIRECT } from './fetchGuard'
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
  reasoningEffort?: ReasoningEffort
  messages: ChatTurn[]
  /** Backend-specific fields (e.g. local thinking switches). Never overrides model/stream/messages. */
  extraBody?: Record<string, unknown>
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
export function chatCompletionsBody(options: StreamChatOptions): Record<string, unknown> {
  const body: Record<string, unknown> = {
    ...(options.extraBody ?? {}),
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
