import {
  describeProvider,
  pickLocalModel,
  type ProviderDescriptor
} from '../llm/chain'
import {
  LOCAL_PROBE_TIMEOUT_MS,
  isLoopbackUrl,
  probeLocal,
  resolveLocalBaseUrl,
  type LocalBackend
} from '../llm/localEndpoint'
import { DEFAULT_LOCAL_PROFILE, LOCAL_PROFILES, thinkingOffBody, type LocalProfileId } from '../llm/localProfiles'
import type { ReasoningEffort } from '../llm/openaiCompatible'

export interface AgentProviderSettings {
  localEnabled: boolean
  localBackend: LocalBackend
  localProfile: LocalProfileId
  localBaseUrl: string
  localModel: string
  apiBaseUrl: string
  apiKey: string
  model: string
}

export interface AgentProviderTarget {
  apiBaseUrl: string
  apiKey: string
  model: string
  reasoningEffort?: ReasoningEffort
  extraBody?: Record<string, unknown>
  provider: ProviderDescriptor
}

/**
 * Picks ONE provider for a tool turn with the same rules as the G1 chain (`streamWithFallback`): local first
 * (enabled, loopback, /models probe ok, a model resolved), else Harbor when a key and base URL are stored, else
 * null (offline: the caller runs the normal chain path, which renders the canned precept).
 * The chain itself is text-only, so the tool loop cannot run inside it; this reuses its exported helpers instead of
 * changing it. Differences: no first-token timeout and no mid-turn local->Harbor fallback here. The caller falls
 * back to the chain for the whole turn if the agent turn fails before any text is shown.
 */
export async function resolveAgentProvider(
  settings: AgentProviderSettings,
  harborReasoningEffort?: ReasoningEffort,
  fetchImpl?: typeof fetch
): Promise<AgentProviderTarget | null> {
  if (settings.localEnabled) {
    const baseUrl = resolveLocalBaseUrl(settings.localBackend, settings.localBaseUrl)
    if (isLoopbackUrl(baseUrl)) {
      const probe = await probeLocal(baseUrl, { timeoutMs: LOCAL_PROBE_TIMEOUT_MS, fetchImpl })
      if (probe.ok) {
        const profile = LOCAL_PROFILES[settings.localProfile ?? DEFAULT_LOCAL_PROFILE]
        const model = pickLocalModel(settings.localModel, profile.models[settings.localBackend], probe.models)
        if (model) {
          return {
            apiBaseUrl: baseUrl,
            apiKey: '',
            model,
            extraBody: profile.disableThinking ? thinkingOffBody(settings.localBackend) : undefined,
            provider: describeProvider('local', baseUrl)
          }
        }
      }
    }
  }
  if (settings.apiKey.trim() && settings.apiBaseUrl.trim()) {
    return {
      apiBaseUrl: settings.apiBaseUrl,
      apiKey: settings.apiKey,
      model: settings.model,
      reasoningEffort: harborReasoningEffort,
      provider: describeProvider('harbor', settings.apiBaseUrl)
    }
  }
  return null
}
