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
    disableThinking: true
  },
  'm5pro-64gb': {
    id: 'm5pro-64gb',
    label: 'Mac Mini M5 Pro 64 GB: untuned placeholder (server default model)',
    tuned: false,
    models: { llamacpp: '', mlx: '', ollama: '' },
    disableThinking: true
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
