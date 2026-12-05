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
  released?: boolean
}

/**
 * Electron permission gate for the overlay session. Audio-only media, overlay only,
 * only while a push-to-talk hold is active, and only when voice-in is released and on.
 * Everything else stays denied (unchanged default: deny all).
 */
export function micPermissionAllowed(q: MicPermissionQuery): boolean {
  const released = q.released ?? VOICE_IN_RELEASED
  if (!released || !q.voiceInEnabled || !q.fromOverlay || !q.pttActive) return false
  if (q.permission !== 'media') return false
  const types = q.mediaTypes ?? []
  if (types.length === 0) return false
  return types.every((t) => t === 'audio')
}
