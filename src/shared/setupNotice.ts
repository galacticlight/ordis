/**
 * First-run setup notice: shown once, in the existing caption, when Ordis launches with no model tier
 * available (no Harbor key and no reachable local server). Two short lines, one per option.
 * The local address comes from the same constant the local tier dials, so the notice and the code cannot drift.
 */
import { LOCAL_BACKEND_BASE_URLS } from './llm/localEndpoint'

export function setupNoticeText(): string {
  const local = new URL(LOCAL_BACKEND_BASE_URLS.llamacpp).host
  return `Harbor: Settings (Cmd+,), paste xAI key.\nLocal: llama-server on ${local}.`
}

export interface SetupNoticeState {
  /** Persisted: the notice was already seen. */
  shown: boolean
  hasApiKey: boolean
  localEnabled: boolean
  /** Result of the local /models probe (false when not probed because local is disabled). */
  localReachable: boolean
}

export function shouldShowSetupNotice(state: SetupNoticeState): boolean {
  if (state.shown) return false
  if (state.hasApiKey) return false
  if (state.localEnabled && state.localReachable) return false
  return true
}

/**
 * Persist the "notice seen" flag without ever throwing: the caller runs inside setInteractive, where a disk-write
 * error must not skip the voice-gate unlock, the greeting or window focus. Returns false when the write failed
 * (the notice may then show again next launch, which fails toward showing it).
 */
export function persistSetupNoticeSeen(persist: () => void, log: (message: string, error: unknown) => void): boolean {
  try {
    persist()
    return true
  } catch (error) {
    log('Ordis: could not save the setup-notice flag', error)
    return false
  }
}
