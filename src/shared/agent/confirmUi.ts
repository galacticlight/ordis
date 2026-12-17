/** Pure helpers for the renderer's confirmation caption and keys (no DOM), so they are unit-testable. */

export const CONFIRM_TIMEOUT_MS = 30_000
/** Ignore Enter this long after the prompt appears, so a keypress that was already in flight cannot approve. */
export const CONFIRM_ARM_MS = 400
/**
 * Upper bound on the summary shown in a confirm prompt (confinement audit S3: the old 90-char cut hid the target).
 * The caption box scrolls after 6 lines (overlay.css .caption max-height), so the full action is reachable.
 * Only a pathological summary is shortened, and then from the MIDDLE with an explicit count, so both the action
 * (start) and the target (end, e.g. a file name) stay visible and nothing is dropped silently.
 */
export const MAX_CONFIRM_SUMMARY = 1000

/**
 * C0/C1 controls, zero-width and bidi override/isolate characters. A bidi override (U+202E) can make
 * "txt.exe" read as "exe.txt"; these are shown as visible [U+XXXX] markers instead of being rendered.
 */
// eslint-disable-next-line no-control-regex
const INVISIBLE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u061C\u200B-\u200F\u2028\u2029\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g

/** Flatten whitespace and make invisible or direction-changing characters visible. */
export function visibleConfirmText(text: string): string {
  return text
    .replace(/[\t\n\r]+/g, ' ')
    .replace(INVISIBLE, (ch) => `[U+${ch.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}]`)
    .replace(/ +/g, ' ')
    .trim()
}

const isHighSurrogate = (code: number): boolean => code >= 0xd800 && code <= 0xdbff
const isLowSurrogate = (code: number): boolean => code >= 0xdc00 && code <= 0xdfff

/**
 * Keep head and tail; replace the middle with an explicit marker. Never cuts silently, and the marker's count is exact:
 * it is the number of UTF-16 units of `text` that are not shown (PR #20 QA L-3: it used to say length - max, which
 * ignored the room the marker itself takes). A surrogate pair is never split at a cut (QA N-6).
 */
export function elideMiddle(text: string, max = MAX_CONFIRM_SUMMARY): string {
  if (text.length <= max) return text
  const markerFor = (hidden: number): string => ` … [${hidden} characters hidden] … `
  let hidden = text.length - max
  let head = 0
  let tail = 0
  // The marker length depends on the digits of the count, and the count on how much the marker displaces: settle it.
  for (let i = 0; i < 4; i++) {
    const keep = Math.max(0, max - markerFor(hidden).length)
    head = Math.ceil(keep / 2)
    tail = keep - head
    if (head > 0 && isHighSurrogate(text.charCodeAt(head - 1))) head -= 1
    if (tail > 0 && isLowSurrogate(text.charCodeAt(text.length - tail))) tail -= 1
    const next = text.length - head - tail
    if (next === hidden) break
    hidden = next
  }
  return `${text.slice(0, head)}${markerFor(hidden)}${tail > 0 ? text.slice(-tail) : ''}`
}

export function confirmCaption(summary: string, toolName?: string): string {
  const text = elideMiddle(visibleConfirmText(summary))
  const tool = toolName ? visibleConfirmText(toolName) : ''
  return tool ? `Confirm (${tool}): ${text}. Enter = yes, Esc = no.` : `Confirm: ${text}. Enter = yes, Esc = no.`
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
