/**
 * Local model profiles (G13). Model choice is config, never hardcoded at call sites:
 * settings.localProfile picks a profile; settings.localModel (if set) overrides it.
 *
 * m1-16gb is the shipped default, picked by the trade study in docs/LOCAL_MODEL.md
 * (scripts/localTradeStudy.mjs) under the RAM budget in scripts/localRamBudget.mjs.
 * m5pro-64gb is a placeholder: no model is chosen until the hardware arrives and is measured.
 */
import type { LocalBackend } from './localEndpoint'

export type LocalProfileId = 'm1-16gb' | 'm5pro-64gb'

export interface LocalProfile {
  id: LocalProfileId
  label: string
  /** false = not tuned or measured on the target hardware yet. */
  tuned: boolean
  /** Preferred model id per backend; '' = use whatever the local server lists first. */
  models: Record<LocalBackend, string>
  /** Ask the server to skip thinking so the first visible token is not delayed by hidden reasoning. */
  disableThinking: boolean
  /** Generation cap for spoken/plain chat turns (OpenAI-compat `max_tokens`). */
  maxTokensChat: number
  /** Generation cap for tool-call turns, which need more room for JSON arguments. */
  maxTokensTool: number
}

/** Spoken companion replies are short; this also bounds TTS time. */
export const DEFAULT_MAX_TOKENS_CHAT = 512
/** Tool-call JSON and arguments need more room than a spoken line. */
export const DEFAULT_MAX_TOKENS_TOOL = 2048

/** Inclusive upper bound for ORDIS_MAX_TOKENS and per-turn maxTokens overrides. */
export const TOKEN_CAP_MAX = 32768

/**
 * Accepts only a finite integer in 1..32768. NaN, 0, negatives, decimals,
 * empty, non-numeric, and values above TOKEN_CAP_MAX are rejected (undefined).
 */
export function parseTokenCap(value: unknown): number | undefined {
  if (typeof value === 'number') {
    if (!Number.isInteger(value) || value < 1 || value > TOKEN_CAP_MAX) return undefined
    return value
  }
  if (typeof value === 'string') {
    const text = value.trim()
    if (!/^[+]?\d+$/.test(text)) return undefined
    const n = Number(text)
    if (!Number.isInteger(n) || n < 1 || n > TOKEN_CAP_MAX) return undefined
    return n
  }
  return undefined
}

let warnedInvalidEnvCap = false

/** Parse ORDIS_MAX_TOKENS. Invalid values are ignored; at most one console warning per process. */
export function tokenCapFromEnv(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === '') return undefined
  const parsed = parseTokenCap(raw)
  if (parsed !== undefined) return parsed
  if (!warnedInvalidEnvCap) {
    warnedInvalidEnvCap = true
    console.warn(
      `ORDIS_MAX_TOKENS=${JSON.stringify(raw)} is not a finite integer in 1..${TOKEN_CAP_MAX}; using the profile default`
    )
  }
  return undefined
}

/** Test-only: reset the one-shot env warning. */
export function resetTokenCapEnvWarning(): void {
  warnedInvalidEnvCap = false
}

export function profileMaxTokens(profile: LocalProfile, kind: 'chat' | 'tool'): number {
  return kind === 'tool' ? profile.maxTokensTool : profile.maxTokensChat
}

export const LOCAL_PROFILES: Record<LocalProfileId, LocalProfile> = {
  'm1-16gb': {
    id: 'm1-16gb',
    label: 'Mac Mini M1 16 GB: Qwen3.5-4B, 4-bit',
    tuned: false,
    models: {
      llamacpp: 'ggml-org/Qwen3.5-4B-GGUF',
      mlx: 'mlx-community/Qwen3.5-4B-MLX-4bit',
      ollama: 'qwen3.5:4b'
    },
    // Qwen3.5 thinks by default (huggingface.co/Qwen/Qwen3.5-4B model card).
    disableThinking: true,
    maxTokensChat: DEFAULT_MAX_TOKENS_CHAT,
    maxTokensTool: DEFAULT_MAX_TOKENS_TOOL
  },
  'm5pro-64gb': {
    id: 'm5pro-64gb',
    label: 'Mac Mini M5 Pro 64 GB: untuned placeholder (server default model)',
    tuned: false,
    models: { llamacpp: '', mlx: '', ollama: '' },
    disableThinking: true,
    maxTokensChat: DEFAULT_MAX_TOKENS_CHAT,
    maxTokensTool: DEFAULT_MAX_TOKENS_TOOL
  }
}

export const DEFAULT_LOCAL_PROFILE: LocalProfileId = 'm1-16gb'

export function isLocalProfileId(value: unknown): value is LocalProfileId {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(LOCAL_PROFILES, value)
}

/**
 * Extra request fields that turn thinking off, per backend:
 * - llama.cpp: `chat_template_kwargs: {enable_thinking: false}` (tools/server/README.md:1471)
 * - Ollama: `reasoning_effort: "none"` requests thinking off (docs/api/openai-compatibility.mdx:253)
 * - MLX-LM: same template kwarg as llama.cpp; support in mlx_lm.server is UNVERIFIED (not in SERVER.md).
 */
export function thinkingOffBody(backend: LocalBackend): Record<string, unknown> {
  if (backend === 'ollama') return { reasoning_effort: 'none' }
  return { chat_template_kwargs: { enable_thinking: false } }
}
