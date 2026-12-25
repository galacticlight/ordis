/**
 * Provider fallback chain (gap G1): local keyless model -> Harbor (xAI) -> canned offline precepts.
 *
 * - Local is tried first only when enabled and its URL is loopback; a fast /models probe gates it.
 * - Harbor is tried only when a key and base URL are stored (same rule as before this change),
 *   so no new off-machine call is introduced: an unlinked Ordis never leaves the Mac.
 * - A tier that fails or stays silent past its first-token budget is skipped before any text is
 *   shown. A failure after text has streamed is rethrown so the caller's existing fault path runs.
 * - `offline` is yielded as a tier with no tokens; the caller renders its canned precept reply.
 * - First-token timing is reported as an event only; nothing is sent anywhere (no telemetry).
 */
import { chatHeaders, LlmError, streamChatCompletion, type ChatTurn, type ReasoningEffort, type StreamChatOptions } from './openaiCompatible'
import { LOCAL_REDIRECT_BLOCKED, LOCAL_REDIRECT_ERROR, isRedirectFailure } from './fetchGuard'
import {
  LOCAL_FIRST_TOKEN_TIMEOUT_MS,
  LOCAL_PROBE_TIMEOUT_MS,
  isLoopback,
  isLoopbackUrl,
  probeLocal,
  resolveLocalBaseUrl,
  type LocalBackend,
  supportsTokenLogprobs
} from './localEndpoint'

export { isLoopback } from './localEndpoint'
export { LOCAL_REDIRECT_BLOCKED, LOCAL_REDIRECT_ERROR, isRedirectFailure } from './fetchGuard'
import { checkApiBaseUrl } from './apiBaseUrl'
import { messagesForTier } from './localOnly'
import { VIZ_TOP_LOGPROBS, type TokenEntropy } from './tokenEntropy'
import { DEFAULT_LOCAL_PROFILE, LOCAL_PROFILES, parseTokenCap, profileMaxTokens, thinkingOffBody, tokenCapFromEnv, type LocalProfileId } from './localProfiles'

export type ProviderTier = 'local' | 'harbor' | 'offline'

/** Active provider after the chain has chosen a tier. File tools should register only when `loopback` is true. */
export interface ProviderDescriptor {
  tier: ProviderTier
  loopback: boolean
}

/**
 * Offline is always loopback (no model sees the turn). Local is loopback only if its URL is
 * (the chain refuses a non-loopback local URL before calling). Harbor follows its configured base URL.
 */
export function describeProvider(tier: ProviderTier, baseUrl = ''): ProviderDescriptor {
  if (tier === 'offline') return { tier, loopback: true }
  return { tier, loopback: isLoopback(baseUrl) }
}

export interface TierSkip {
  tier: Exclude<ProviderTier, 'offline'>
  reason: string
}

export type ChainEvent =
  | { type: 'tier'; tier: ProviderTier; provider: ProviderDescriptor; model?: string; skipped: TierSkip[] }
  | { type: 'firstToken'; tier: Exclude<ProviderTier, 'offline'>; msFromRequest: number; msFromTurn: number }
  | { type: 'token'; value: string }
  /** Pass-through of streamChatEvents' tool_calls shape (ea9ea87). */
  | { type: 'tool_calls'; calls: unknown; finishReason: string | null }

/**
 * One tier attempt. Extends StreamChatOptions so a tools caller can pass the object to streamChatEvents.
 * `headers` is chatHeaders(apiKey) (no Authorization when the key is empty). Extra fields (headers,
 * provider) are not part of the JSON body; the default stream must not change the body vs 8f28e31.
 */
export interface ChainStreamRequest extends StreamChatOptions {
  headers: Record<string, string>
  provider: ProviderDescriptor
}

/** Per-tier stream. Defaults to streamChatCompletion (string tokens). */
export type ChainStream = (request: ChainStreamRequest) => AsyncIterable<unknown>

export interface LocalTierConfig {
  enabled: boolean
  backend: LocalBackend
  /** Empty = backend default on 127.0.0.1. Must be loopback. */
  baseUrl: string
  /** Explicit override; empty = profile model if listed, else the server's first listed id. */
  model: string
  /** RAM-tier profile; defaults to the 16 GB M1 profile. */
  profile?: LocalProfileId
  probeTimeoutMs?: number
  firstTokenTimeoutMs?: number
}

export interface HarborTierConfig {
  apiBaseUrl: string
  apiKey: string
  model: string
  reasoningEffort?: ReasoningEffort
  /** Milliseconds to wait for the first token; default HARBOR_FIRST_TOKEN_TIMEOUT_MS, 0 = unbounded. */
  firstTokenTimeoutMs?: number
}

export interface ChainOptions {
  local: LocalTierConfig
  harbor: HarborTierConfig
  temperature: number
  messages: ChatTurn[]
  signal?: AbortSignal
  fetchImpl?: typeof fetch
  now?: () => number
  /**
   * Injectable per-tier stream. Omitted, or set to streamChatCompletion, is a chat turn (chat cap).
   * Any other injected stream is treated as a tool turn (tool cap). Override with `maxTokens`.
   * A tools caller passes `(request) => streamChatEvents({ ...request, tools })`.
   */
  stream?: ChainStream
  /** Overrides the profile cap (and ORDIS_MAX_TOKENS) for this turn. */
  maxTokens?: number
  /**
   * Neural Context Visualizer opt-in (default off). Only when true, and only on the local llama.cpp tier,
   * the request adds logprobs/top_logprobs (never Harbor, Ollama or MLX; never with tools).
   */
  vizEnabled?: boolean
  /** Per-token entropy sink for the viz tap; called only when vizEnabled took effect. */
  onTokenEntropy?: (entropies: TokenEntropy[]) => void
}

/** Chat cap when `stream` is omitted or is streamChatCompletion; tool cap for any other injected stream. */
export function resolveMaxTokens(options: Pick<ChainOptions, 'local' | 'stream' | 'maxTokens'>): number {
  const explicit = parseTokenCap(options.maxTokens)
  if (explicit !== undefined) return explicit
  const fromEnv = tokenCapFromEnv(process.env.ORDIS_MAX_TOKENS)
  if (fromEnv !== undefined) return fromEnv
  const profile = LOCAL_PROFILES[options.local.profile ?? DEFAULT_LOCAL_PROFILE]
  const toolTurn = typeof options.stream === 'function' && options.stream !== streamChatCompletion
  return profileMaxTokens(profile, toolTurn ? 'tool' : 'chat')
}

export const HARBOR_UNLINKED = 'no Harbor key stored'
export const HARBOR_BASE_URL_REFUSED = 'Harbor base URL refused'

/**
 * Budget for Harbor's first streamed token before the chain gives up and falls back to the canned
 * offline reply. It was 0 (unbounded) before: a blackholed or stalled network left the overlay on
 * "thinking" until the caller cancelled. Assumption: 30 s covers a remote reasoning model's time to
 * first token at reasoning_effort "low" on a slow DSL link; twice the local budget because Harbor
 * adds network latency. Tune from measurement. Override per turn with HarborTierConfig.firstTokenTimeoutMs;
 * 0 restores the old unbounded wait.
 */
export const HARBOR_FIRST_TOKEN_TIMEOUT_MS = 30000

class FirstTokenTimeout extends Error {
  constructor(ms: number) {
    super(`no first token within ${ms} ms`)
    this.name = 'FirstTokenTimeout'
  }
}

function abortedError(): Error {
  const error = new Error('aborted')
  error.name = 'AbortError'
  return error
}

interface Attempt {
  tier: Exclude<ProviderTier, 'offline'>
  apiBaseUrl: string
  apiKey: string
  model: string
  reasoningEffort?: ReasoningEffort
  extraBody?: Record<string, unknown>
  topLogprobs?: number
  firstTokenTimeoutMs: number
}

function tokenFrom(item: unknown): string | undefined {
  if (typeof item === 'string') return item
  if (item !== null && typeof item === 'object' && (item as { type?: unknown }).type === 'text') {
    const text = (item as { text?: unknown }).text
    if (typeof text === 'string') return text
  }
  return undefined
}

export const TOOL_CALL_TRUNCATED = 'tool call was truncated (finish_reason=length); not executed'
export const TOOL_CALL_BAD_ARGS = 'tool call arguments were not valid JSON; not executed'

function toChainEvent(item: unknown): ChainEvent {
  const token = tokenFrom(item)
  if (token !== undefined) return { type: 'token', value: token }
  const event = item as ChainEvent
  if (event && event.type === 'tool_calls') {
    const calls = Array.isArray(event.calls) ? event.calls : []
    const truncated = event.finishReason === 'length'
    const badArgs = calls.some(
      (call) => call !== null && typeof call === 'object' && typeof (call as { argsError?: unknown }).argsError === 'string'
    )
    if (truncated || badArgs) {
      throw new LlmError(truncated ? TOOL_CALL_TRUNCATED : TOOL_CALL_BAD_ARGS)
    }
  }
  return event
}

async function* runAttempt(
  attempt: Attempt,
  options: ChainOptions,
  turnStart: number,
  skipped: TierSkip[]
): AsyncGenerator<ChainEvent, 'ok' | 'skip' | 'halt', unknown> {
  const now = options.now ?? Date.now
  const controller = new AbortController()
  const outer = options.signal
  const onOuterAbort = (): void => controller.abort()
  outer?.addEventListener('abort', onOuterAbort, { once: true })
  let timer: ReturnType<typeof setTimeout> | undefined
  let timedOut = false
  const requestStart = now()
  const request: ChainStreamRequest = {
    apiBaseUrl: attempt.apiBaseUrl,
    apiKey: attempt.apiKey,
    model: attempt.model,
    temperature: options.temperature,
    maxTokens: resolveMaxTokens(options),
    reasoningEffort: attempt.reasoningEffort,
    extraBody: attempt.extraBody,
    // Harbor never receives local-only turns (file-derived replies); see localOnly.ts.
    messages: messagesForTier(attempt.tier, options.messages),
    fetchImpl: options.fetchImpl,
    signal: controller.signal,
    headers: chatHeaders(attempt.apiKey),
    provider: describeProvider(attempt.tier, attempt.apiBaseUrl),
    // Spread only when set, so a viz-off request object (and its JSON body) is unchanged.
    ...(attempt.topLogprobs !== undefined ? { topLogprobs: attempt.topLogprobs, onTokenEntropy: options.onTokenEntropy } : {})
  }
  const iterator = (options.stream ?? streamChatCompletion)(request)[Symbol.asyncIterator]()
  try {
    let first: IteratorResult<unknown>
    try {
      const next = iterator.next()
      if (attempt.firstTokenTimeoutMs > 0) {
        const deadline = new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true
            controller.abort()
            reject(new FirstTokenTimeout(attempt.firstTokenTimeoutMs))
          }, attempt.firstTokenTimeoutMs)
        })
        next.catch(() => undefined)
        first = await Promise.race([next, deadline])
      } else {
        first = await next
      }
    } catch (error) {
      if (outer?.aborted) throw abortedError()
      if (isRedirectFailure(error) && attempt.tier === 'local') {
        skipped.push({ tier: 'local', reason: LOCAL_REDIRECT_ERROR })
        void iterator.return?.(undefined).catch(() => undefined)
        return 'halt'
      }
      const reason = timedOut
        ? `no first token within ${attempt.firstTokenTimeoutMs} ms`
        : error instanceof Error
          ? error.message
          : 'failed'
      skipped.push({ tier: attempt.tier, reason })
      // Do not await return(): a stream that ignores abort could hang and block fallback.
      void iterator.return?.(undefined).catch(() => undefined)
      return 'skip'
    } finally {
      if (timer) clearTimeout(timer)
    }
    if (first.done) {
      skipped.push({ tier: attempt.tier, reason: 'empty stream' })
      return 'skip'
    }
    const firstAt = now()
    yield { type: 'tier', tier: attempt.tier, provider: request.provider, model: attempt.model, skipped: [...skipped] }
    yield {
      type: 'firstToken',
      tier: attempt.tier,
      msFromRequest: firstAt - requestStart,
      msFromTurn: firstAt - turnStart
    }
    yield toChainEvent(first.value)
    // From here on output is visible: errors propagate to the caller's fault path.
    while (true) {
      const next = await iterator.next()
      if (next.done) break
      yield toChainEvent(next.value)
    }
    return 'ok'
  } finally {
    outer?.removeEventListener('abort', onOuterAbort)
  }
}

/** Explicit setting > profile model when the server lists it > first listed id > profile model as-is. */
export function pickLocalModel(explicit: string, profileModel: string, listed: string[]): string {
  if (explicit.trim()) return explicit.trim()
  if (profileModel && listed.includes(profileModel)) return profileModel
  return listed[0] ?? profileModel
}

export async function* streamWithFallback(options: ChainOptions): AsyncGenerator<ChainEvent, void, unknown> {
  const now = options.now ?? Date.now
  const turnStart = now()
  const skipped: TierSkip[] = []

  if (options.local.enabled) {
    const baseUrl = resolveLocalBaseUrl(options.local.backend, options.local.baseUrl)
    if (!isLoopbackUrl(baseUrl)) {
      skipped.push({ tier: 'local', reason: 'local endpoint is not loopback; refused' })
    } else {
      const probe = await probeLocal(baseUrl, {
        timeoutMs: options.local.probeTimeoutMs ?? LOCAL_PROBE_TIMEOUT_MS,
        fetchImpl: options.fetchImpl
      })
      if (options.signal?.aborted) throw abortedError()
      if (!probe.ok) {
        skipped.push({ tier: 'local', reason: probe.error ?? 'local unreachable' })
        if (probe.redirect || probe.error === LOCAL_REDIRECT_ERROR) {
          skipped.push({ tier: 'harbor', reason: LOCAL_REDIRECT_BLOCKED })
          yield { type: 'tier', tier: 'offline', provider: describeProvider('offline'), skipped: [...skipped] }
          return
        }
      } else {
        const profile = LOCAL_PROFILES[options.local.profile ?? DEFAULT_LOCAL_PROFILE]
        const model = pickLocalModel(options.local.model, profile.models[options.local.backend], probe.models)
        if (!model) {
          skipped.push({ tier: 'local', reason: 'no local model configured or listed' })
        } else {
          const outcome = yield* runAttempt(
            {
              tier: 'local',
              apiBaseUrl: baseUrl,
              apiKey: '',
              model,
              extraBody: profile.disableThinking ? thinkingOffBody(options.local.backend) : undefined,
              ...(options.vizEnabled === true && supportsTokenLogprobs(options.local.backend) ? { topLogprobs: VIZ_TOP_LOGPROBS } : {}),
              firstTokenTimeoutMs: options.local.firstTokenTimeoutMs ?? LOCAL_FIRST_TOKEN_TIMEOUT_MS
            },
            options,
            turnStart,
            skipped
          )
          if (outcome === 'ok') return
          if (outcome === 'halt') {
            skipped.push({ tier: 'harbor', reason: LOCAL_REDIRECT_BLOCKED })
            yield { type: 'tier', tier: 'offline', provider: describeProvider('offline'), skipped: [...skipped] }
            return
          }
        }
      }
    }
  }

  const harborBase = options.harbor.apiKey.trim() && options.harbor.apiBaseUrl.trim() ? checkApiBaseUrl(options.harbor.apiBaseUrl) : null
  if (harborBase && !harborBase.ok) {
    // Use-time check: the key is never sent to a base URL that fails validation, whatever stored it.
    skipped.push({ tier: 'harbor', reason: `${HARBOR_BASE_URL_REFUSED}: ${harborBase.reason}` })
  } else if (harborBase) {
    const outcome = yield* runAttempt(
      {
        tier: 'harbor',
        apiBaseUrl: options.harbor.apiBaseUrl,
        apiKey: options.harbor.apiKey,
        model: options.harbor.model,
        reasoningEffort: options.harbor.reasoningEffort,
        firstTokenTimeoutMs: options.harbor.firstTokenTimeoutMs ?? HARBOR_FIRST_TOKEN_TIMEOUT_MS
      },
      options,
      turnStart,
      skipped
    )
    if (outcome === 'ok') return
  } else {
    skipped.push({ tier: 'harbor', reason: HARBOR_UNLINKED })
  }

  yield { type: 'tier', tier: 'offline', provider: describeProvider('offline'), skipped: [...skipped] }
}
