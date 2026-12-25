/**
 * Keyless local OpenAI-compatible endpoint (gap G1).
 *
 * Privacy rule: the local tier may only ever talk to a loopback host. A non-loopback
 * URL is refused before any request is made, so this module adds no off-machine traffic.
 *
 * Default ports (docs saved under ordis-research/local-inference/refs):
 * - llama.cpp `llama-server`: Ordis dials 9931 and docs/LOCAL_MODEL.md starts the server with `--port 9931`.
 *   Upstream's own default became 9931 only in llama.cpp PR #30159 (2026-10-09); older builds default to 8080,
 *   so the explicit flag is required for those (common/common.h:653, tools/server/README.md:195 on master).
 * - MLX-LM `mlx_lm.server`: port 8080 on localhost (mlx_lm/SERVER.md:23)
 * - Ollama OpenAI compatibility: http://localhost:11434/v1 (docs/api/openai-compatibility.mdx:51)
 */

import { isLocalProfileId, type LocalProfileId } from './localProfiles'
import { LOCAL_REDIRECT_ERROR, NO_REDIRECT, isRedirectFailure } from './fetchGuard'

export type LocalBackend = 'llamacpp' | 'mlx' | 'ollama'

export const LOCAL_BACKEND_BASE_URLS: Record<LocalBackend, string> = {
  llamacpp: 'http://127.0.0.1:9931/v1',
  mlx: 'http://127.0.0.1:8080/v1',
  ollama: 'http://127.0.0.1:11434/v1'
}

/** Probe budget. Loopback connect-refused returns in well under this; a hung server falls back fast. */
export const LOCAL_PROBE_TIMEOUT_MS = 400
/** Budget for the first streamed token from the local model before falling back (covers prompt eval). */
export const LOCAL_FIRST_TOKEN_TIMEOUT_MS = 15000

/**
 * Backends whose streamed /v1/chat/completions returns per-token logprobs (viz only).
 * llama.cpp: yes, except with tools + stream (tools/server/server-common.cpp:1756-1763).
 * Ollama: no ("Logprobs" unchecked in docs/api/openai-compatibility.mdx). MLX-LM: not verified, so off.
 */
export function supportsTokenLogprobs(backend: LocalBackend): boolean {
  return backend === 'llamacpp'
}

export function isLocalBackend(value: unknown): value is LocalBackend {
  return value === 'llamacpp' || value === 'mlx' || value === 'ollama'
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '[::1]', '::1'])

/**
 * Rewrite the literal hostname `localhost` to `127.0.0.1`. No DNS or hosts-file lookup:
 * only the exact hostname string `localhost` is changed (not localhost.evil.com).
 */
export function canonicalizeLoopbackUrl(url: string): string {
  try {
    const parsed = new URL(url)
    if (parsed.hostname !== 'localhost') return url
    parsed.hostname = '127.0.0.1'
    return parsed.href.replace(/\/+$/, '')
  } catch {
    return url
  }
}

/** True only for http(s) URLs whose host is loopback after canonicalization. */
export function isLoopbackUrl(url: string): boolean {
  try {
    const parsed = new URL(canonicalizeLoopbackUrl(url))
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
    if (parsed.username || parsed.password) return false
    return LOOPBACK_HOSTS.has(parsed.hostname)
  } catch {
    return false
  }
}

/** Same check as isLoopbackUrl, named for the agent/tools seam (register file tools only when true). */
export function isLoopback(baseUrl: string): boolean {
  return isLoopbackUrl(baseUrl)
}

/** Configured base URL wins; empty means the backend default. */
export function resolveLocalBaseUrl(backend: LocalBackend, configured: string): string {
  const trimmed = configured.trim()
  return canonicalizeLoopbackUrl((trimmed || LOCAL_BACKEND_BASE_URLS[backend]).replace(/\/+$/, ''))
}

export interface LocalProbe {
  ok: boolean
  models: string[]
  error?: string
  /** True when the /models probe was refused because the server issued a redirect. */
  redirect?: boolean
}

/**
 * GET {base}/models on loopback only, no Authorization header, hard timeout.
 * Returns the advertised model ids so an empty `localModel` setting can use the loaded model.
 */
export async function probeLocal(
  baseUrl: string,
  options: { timeoutMs?: number; fetchImpl?: typeof fetch } = {}
): Promise<LocalProbe> {
  const canonical = canonicalizeLoopbackUrl(baseUrl.replace(/\/+$/, ''))
  if (!isLoopbackUrl(canonical)) {
    return { ok: false, models: [], error: 'local endpoint is not loopback; refused' }
  }
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? LOCAL_PROBE_TIMEOUT_MS)
  try {
    const response = await fetchImpl(`${canonical}/models`, { signal: controller.signal, ...NO_REDIRECT })
    if (!response.ok) return { ok: false, models: [], error: `local health ${response.status}` }
    const json = (await response.json().catch(() => ({}))) as { data?: { id?: unknown }[] }
    const models = (json.data ?? []).map((row) => row.id).filter((id): id is string => typeof id === 'string')
    return { ok: true, models }
  } catch (error) {
    if (isRedirectFailure(error)) return { ok: false, models: [], error: LOCAL_REDIRECT_ERROR, redirect: true }
    if (controller.signal.aborted) return { ok: false, models: [], error: 'local probe timed out' }
    return { ok: false, models: [], error: error instanceof Error ? error.message : 'local unreachable' }
  } finally {
    clearTimeout(timer)
  }
}

export interface LocalSettingsFields {
  localEnabled: boolean
  localBackend: LocalBackend
  localProfile: LocalProfileId
  localBaseUrl: string
  localModel: string
}

/** Coerce persisted/env/IPC values; unknown types fall back to defaults. Loopback is enforced at call time. */
export function normalizeLocalSettings(
  raw: Partial<Record<keyof LocalSettingsFields, unknown>>,
  defaults: LocalSettingsFields
): LocalSettingsFields {
  return {
    localEnabled: typeof raw.localEnabled === 'boolean' ? raw.localEnabled : defaults.localEnabled,
    localBackend: isLocalBackend(raw.localBackend) ? raw.localBackend : defaults.localBackend,
    localProfile: isLocalProfileId(raw.localProfile) ? raw.localProfile : defaults.localProfile,
    localBaseUrl: typeof raw.localBaseUrl === 'string' ? raw.localBaseUrl.trim() : defaults.localBaseUrl,
    localModel: typeof raw.localModel === 'string' ? raw.localModel.trim() : defaults.localModel
  }
}

/** Env overrides: ORDIS_LOCAL=0|false disables; ORDIS_LOCAL_PROFILE, ORDIS_LOCAL_BACKEND, ORDIS_LOCAL_BASE_URL, ORDIS_LOCAL_MODEL. */
export function localSettingsFromEnv(
  env: Record<string, string | undefined>,
  defaults: LocalSettingsFields
): LocalSettingsFields {
  const flag = env.ORDIS_LOCAL?.trim().toLowerCase()
  return normalizeLocalSettings(
    {
      localEnabled: flag === undefined || flag === '' ? undefined : !(flag === '0' || flag === 'false' || flag === 'off'),
      localBackend: env.ORDIS_LOCAL_BACKEND?.trim() || undefined,
      localProfile: env.ORDIS_LOCAL_PROFILE?.trim() || undefined,
      localBaseUrl: env.ORDIS_LOCAL_BASE_URL,
      localModel: env.ORDIS_LOCAL_MODEL
    },
    defaults
  )
}
