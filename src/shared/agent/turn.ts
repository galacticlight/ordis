import {
  HARBOR_UNLINKED,
  streamWithFallback,
  type ChainEvent,
  type ChainOptions,
  type ProviderDescriptor,
  type ProviderTier
} from '../llm/chain'
import { LlmError, streamChatEvents, type ChatEvent, type ChatTurn } from '../llm/openaiCompatible'
import { DEFAULT_LOCAL_PROFILE, LOCAL_PROFILES, profileMaxTokens, tokenCapFromEnv } from '../llm/localProfiles'
import type { ParsedToolCall, WireMessage } from '../llm/toolCalls'
import { createToolExecutor, type ToolExecutor, type ToolRunRecord } from './executor'
import { runAgentLoop, type AgentLoopResult } from './loop'
import type { ToolRegistry } from './registry'
import { messagesForTier } from '../llm/localOnly'

export interface AgentTurnOptions {
  /** Tier configuration and transport for the G1 chain (local first, Harbor only with a key, then canned). */
  chain: Omit<ChainOptions, 'messages' | 'stream'>
  messages: WireMessage[]
  /** Registry for a provider. Called per attempted tier for the tool specs, and once for the pinned tier for execution. */
  buildRegistry: (provider: ProviderDescriptor) => ToolRegistry
  /** Resolve exactly `true` to approve a write. Absent: every write is denied. */
  confirm?: Parameters<typeof createToolExecutor>[0]['confirm']
  maxIterations?: number
  /** Live text tokens (feed the caption guard and TTS exactly like the plain path). */
  onText: (text: string) => void
  /** Status line for the existing caption, e.g. `tool run: list_timers`. Never spoken, never stored in history. */
  onToolStatus?: (line: string) => void
  onRecord?: (record: ToolRunRecord) => void
  /** `tier` and `firstToken` events from the chain (status line, latency marks). */
  onChainEvent?: (event: Extract<ChainEvent, { type: 'tier' | 'firstToken' }>) => void
}

export interface AgentTurnResult extends AgentLoopResult {
  /** Tier that produced output. `offline` = no model answered; the caller renders the canned reply. null = never reached. */
  tier: ProviderTier | null
  provider: ProviderDescriptor | null
  /** Why a linked Harbor failed, if it did (same meaning as the plain path's `harborFault`). */
  harborFault: string | null
}

export function toolRunCaption(name: string): string {
  return `tool run: ${name}`
}

/**
 * One chat turn with tools, selected through the G1 chain (`streamWithFallback` with an injected stream):
 * - round 1 may land on any tier; the chain applies its rules (local first, Harbor only with a stored key, then canned;
 *   no fallback once output, including tool_calls, has started);
 * - the tier that produced round-1 output is PINNED: later rounds are only allowed on that tier, because they carry tool
 *   results (possibly file contents from a loopback provider). If the pinned tier is gone the turn fails; it never
 *   continues on another provider;
 * - tool specs are chosen per attempted provider (`buildRegistry(request.provider)`), so file tools are never offered to
 *   a non-loopback provider; execution uses the registry of the pinned provider.
 * `headers` and `provider` from the chain request are NOT spread into the request: streamChatEvents only reads the
 * StreamChatOptions fields it needs, and the body is built from named fields only.
 */
export async function runAgentTurn(options: AgentTurnOptions): Promise<AgentTurnResult> {
  const state: { tier: ProviderTier | null; provider: ProviderDescriptor | null; harborFault: string | null } = {
    tier: null,
    provider: null,
    harborFault: null
  }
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

  const stream = (messages: WireMessage[], useTools: boolean): AsyncIterable<ChatEvent> =>
    (async function* (): AsyncGenerator<ChatEvent> {
      const pinned = state.tier === 'local' || state.tier === 'harbor' ? state.tier : null
      const chain: Omit<ChainOptions, 'messages' | 'stream'> = {
        ...options.chain,
        // Pin later rounds to the tier that answered round 1 using only the chain's own config.
        local: pinned === 'harbor' ? { ...options.chain.local, enabled: false } : options.chain.local,
        harbor: pinned === 'local' ? { ...options.chain.harbor, apiKey: '' } : options.chain.harbor
      }
      // Final tool-less round produces a spoken answer: apply the spoken-turn cap (512) unless an explicit
      // per-turn maxTokens or ORDIS_MAX_TOKENS override was supplied. Tool rounds keep the tool cap (2048).
      const spokenCap =
        !useTools && chain.maxTokens === undefined && tokenCapFromEnv(process.env.ORDIS_MAX_TOKENS) === undefined
          ? profileMaxTokens(LOCAL_PROFILES[chain.local.profile ?? DEFAULT_LOCAL_PROFILE], 'chat')
          : undefined
      for await (const event of streamWithFallback({
        ...chain,
        ...(spokenCap !== undefined ? { maxTokens: spokenCap } : {}),
        messages: messages as ChatTurn[], // placeholder: the injected stream below sends `messages` itself
        stream: (request) => {
          // eslint-disable-next-line @typescript-eslint/no-unused-vars
          const { headers: _headers, provider, ...rest } = request
          const specs = useTools ? options.buildRegistry(provider).openAiTools() : []
          // Harbor never receives local-only turns (file-derived replies from earlier turns); see localOnly.ts.
          return streamChatEvents({ ...rest, messages: messagesForTier(provider.tier, messages), tools: specs })
        }
      })) {
        if (event.type === 'tier') {
          if (pinned && event.tier !== pinned) {
            throw new LlmError(`Provider ${pinned} was lost mid-turn; not continuing on ${event.tier} with tool results`)
          }
          if (!pinned && event.tier === 'offline') {
            state.tier = 'offline'
            state.provider = event.provider
            state.harborFault = event.skipped.find((s) => s.tier === 'harbor' && s.reason !== HARBOR_UNLINKED)?.reason ?? null
            options.onChainEvent?.(event)
            return
          }
          if (!pinned) {
            state.tier = event.tier
            state.provider = event.provider
            state.harborFault = event.skipped.find((s) => s.tier === 'harbor' && s.reason !== HARBOR_UNLINKED)?.reason ?? null
            options.onChainEvent?.(event)
          }
          continue
        }
        if (event.type === 'firstToken') {
          if (!pinned) options.onChainEvent?.(event)
          continue
        }
        if (event.type === 'token') yield { type: 'text', text: event.value }
        else yield { type: 'tool_calls', calls: event.calls as ParsedToolCall[], finishReason: event.finishReason }
      }
    })()

  let executor: ToolExecutor | null = null
  const lazyExecutor: ToolExecutor = {
    run: (call, ctx) => {
      if (!state.provider || state.tier === 'offline') throw new LlmError('No provider is pinned for this turn')
      executor ??= createToolExecutor({ registry: options.buildRegistry(state.provider), confirm: options.confirm })
      return executor.run(call, ctx)
    }
  }

  const result = await runAgentLoop({
    stream,
    executor: lazyExecutor,
    messages: options.messages,
    maxIterations: options.maxIterations,
    signal: options.chain.signal,
    onText: emit,
    onToolStart: (call) => options.onToolStatus?.(toolRunCaption(call.name)),
    onToolEnd: (record) => {
      needSpace = true
      options.onRecord?.(record)
    }
  })
  return { ...result, tier: state.tier, provider: state.provider, harborFault: state.harborFault }
}
