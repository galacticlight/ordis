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
import { streamChatCompletion, type ChatTurn, type ReasoningEffort } from './openaiCompatible'
import {
  LOCAL_FIRST_TOKEN_TIMEOUT_MS,
  LOCAL_PROBE_TIMEOUT_MS,
  isLoopback,
  isLoopbackUrl,
  probeLocal,
  resolveLocalBaseUrl,
  type LocalBackend
} from './localEndpoint'

export { isLoopback } from './localEndpoint'
import { DEFAULT_LOCAL_PROFILE, LOCAL_PROFILES, thinkingOffBody, type LocalProfileId } from './localProfiles'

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
}

export const HARBOR_UNLINKED = 'no Harbor key stored'

/** Harbor has no first-token budget by default: it was unbounded before this change. */
const HARBOR_FIRST_TOKEN_TIMEOUT_MS = 0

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
  firstTokenTimeoutMs: number
}

async function* runAttempt(
  attempt: Attempt,
  options: ChainOptions,
  turnStart: number,
  skipped: TierSkip[]
): AsyncGenerator<ChainEvent, boolean, unknown> {
  const now = options.now ?? Date.now
  const controller = new AbortController()
  const outer = options.signal
  const onOuterAbort = (): void => controller.abort()
  outer?.addEventListener('abort', onOuterAbort, { once: true })
  let timer: ReturnType<typeof setTimeout> | undefined
  let timedOut = false
  const requestStart = now()
  const stream = streamChatCompletion({
    apiBaseUrl: attempt.apiBaseUrl,
    apiKey: attempt.apiKey,
    model: attempt.model,
    temperature: options.temperature,
    reasoningEffort: attempt.reasoningEffort,
    extraBody: attempt.extraBody,
    messages: options.messages,
    fetchImpl: options.fetchImpl,
    signal: controller.signal
  })
  try {
    let first: IteratorResult<string, void>
    try {
      const next = stream.next()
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
      const reason = timedOut
        ? `no first token within ${attempt.firstTokenTimeoutMs} ms`
        : error instanceof Error
          ? error.message
          : 'failed'
      skipped.push({ tier: attempt.tier, reason })
      return false
    } finally {
      if (timer) clearTimeout(timer)
    }
    if (first.done) {
      skipped.push({ tier: attempt.tier, reason: 'empty stream' })
      return false
    }
    const firstAt = now()
    yield { type: 'tier', tier: attempt.tier, provider: describeProvider(attempt.tier, attempt.apiBaseUrl), model: attempt.model, skipped: [...skipped] }
    yield {
      type: 'firstToken',
      tier: attempt.tier,
      msFromRequest: firstAt - requestStart,
      msFromTurn: firstAt - turnStart
    }
    yield { type: 'token', value: first.value }
    // From here on text is visible: errors propagate to the caller's fault path.
    for await (const token of stream) {
      yield { type: 'token', value: token }
    }
    return true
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
      } else {
        const profile = LOCAL_PROFILES[options.local.profile ?? DEFAULT_LOCAL_PROFILE]
        const model = pickLocalModel(options.local.model, profile.models[options.local.backend], probe.models)
        if (!model) {
          skipped.push({ tier: 'local', reason: 'no local model configured or listed' })
        } else {
          const done = yield* runAttempt(
            {
              tier: 'local',
              apiBaseUrl: baseUrl,
              apiKey: '',
              model,
              extraBody: profile.disableThinking ? thinkingOffBody(options.local.backend) : undefined,
              firstTokenTimeoutMs: options.local.firstTokenTimeoutMs ?? LOCAL_FIRST_TOKEN_TIMEOUT_MS
            },
            options,
            turnStart,
            skipped
          )
          if (done) return
        }
      }
    }
  }

  if (options.harbor.apiKey.trim() && options.harbor.apiBaseUrl.trim()) {
    const done = yield* runAttempt(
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
    if (done) return
  } else {
    skipped.push({ tier: 'harbor', reason: HARBOR_UNLINKED })
  }

  yield { type: 'tier', tier: 'offline', provider: describeProvider('offline'), skipped: [...skipped] }
}
