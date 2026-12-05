/** Pure helpers for the renderer's confirmation caption and keys (no DOM), so they are unit-testable. */

export const CONFIRM_TIMEOUT_MS = 30_000
/** Ignore Enter this long after the prompt appears, so a keypress that was already in flight cannot approve. */
export const CONFIRM_ARM_MS = 400
const MAX_SUMMARY = 90

export function confirmCaption(summary: string): string {
  const flat = summary.replace(/\s+/g, ' ').trim()
  const text = flat.length > MAX_SUMMARY ? `${flat.slice(0, MAX_SUMMARY - 1)}…` : flat
  return `Confirm: ${text}. Enter = yes, Esc = no.`
}

export interface ConfirmKey {
  key: string
  repeat?: boolean
  isComposing?: boolean
}

/** Enter = approve (after the arm delay, never on key repeat), Escape = deny, anything else = no decision. */
export function confirmKeyDecision(event: ConfirmKey, shownAt: number, now: number): 'approve' | 'deny' | null {
  if (event.isComposing) return null
  if (event.key === 'Escape') return 'deny'
  if (event.key === 'Enter') {
    if (event.repeat) return null
    return now - shownAt >= CONFIRM_ARM_MS ? 'approve' : null
  }
  return null
}
