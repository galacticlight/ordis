/**
 * G6 voice-in release gate.
 *
 * Voice-in (push-to-talk) is built but NOT released. The README promises "No mic"
 * (README.md, "Voice path / In"). Flipping VOICE_IN_RELEASED is the Operator's
 * decision, recorded in docs/decisions/G6-voice-in-enable.md. While it is false:
 * - the voiceInEnabled setting can never be stored or reported as true,
 * - the overlay session refuses every mic permission request,
 * - push-to-talk IPC refuses to start a capture.
 */
export const VOICE_IN_RELEASED = false as boolean

/** The only way a requested voiceInEnabled value becomes effective. */
export function effectiveVoiceIn(requested: unknown, released: boolean = VOICE_IN_RELEASED): boolean {
  return released && requested === true
}

export interface MicPermissionQuery {
  permission: string
  mediaTypes?: readonly string[]
  fromOverlay: boolean
  voiceInEnabled: boolean
  pttActive: boolean
  /** G6 phase 2: the wake-word listener is effective (released, voice-in on, wake word on). */
  wakeListening?: boolean
  released?: boolean
}

/**
 * Electron permission gate for the overlay session. Audio-only media, overlay only,
 * only while a push-to-talk hold is active or the wake-word listener is effective,
 * and only when voice-in is released and on.
 * Everything else stays denied (unchanged default: deny all).
 */
export function micPermissionAllowed(q: MicPermissionQuery): boolean {
  const released = q.released ?? VOICE_IN_RELEASED
  if (!released || !q.voiceInEnabled || !q.fromOverlay) return false
  if (!q.pttActive && q.wakeListening !== true) return false
  if (q.permission !== 'media') return false
  const types = q.mediaTypes ?? []
  if (types.length === 0) return false
  return types.every((t) => t === 'audio')
}

/**
 * G6 phase 2: continuous wake-word listening. Separate setting, default off, and forced off unless
 * voice-in itself is released and on. Same release gate: no wake listening while VOICE_IN_RELEASED is false.
 */
export function effectiveWakeWord(
  requested: unknown,
  voiceInRequested: unknown,
  released: boolean = VOICE_IN_RELEASED
): boolean {
  return effectiveVoiceIn(voiceInRequested, released) && requested === true
}
