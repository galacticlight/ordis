/**
 * Deterministic local clock answers: "what time is it", "what's the date", "what day is it".
 * Runs in main before the model and before the offline path (src/main/index.ts runChat), so these
 * questions are answered the same way with or without a Harbor key or a local model.
 *
 * Bare one-word asks ("time?", "date", "day?") count; "whats todays date" is read as "what's today's date".
 * Trigger rule: the WHOLE utterance (after dropping a polite lead-in such as "ordis" / "please" /
 * "can you tell me" and a trailing "please" / "now" / "today") must be a clock question. Substring
 * matches are deliberately not used, so "set a timer", "what time does the store close",
 * "what time is the meeting" and "what time is it in Tokyo" are NOT clock queries; they fall through
 * to the habitat router, the model, or the honest offline line.
 *
 * Time zone and locale come from the system (Intl default) unless injected, so tests use a fixed clock.
 */

export type ClockQueryKind = 'time' | 'date' | 'day' | 'both'

export interface ClockIo {
  now?: () => number
  /** BCP 47 tag. Default: the system locale (Intl default). */
  locale?: string
  /** IANA zone. Default: the system zone (Intl default). */
  timeZone?: string
}

const LEAD_IN =
  /^(?:(?:hey|hi|ok|okay)[,\s]+)?(?:(?:ordis|operator)[,\s]+)?(?:(?:please|pls)[,\s]+)?(?:(?:can|could|would) you (?:please )?(?:tell me|say)|do you (?:know|have)|tell me|i(?:'d| would) like to know|i need to know)?[,\s]*/
const TRAIL = /[,\s]+(?:please|pls|ordis|operator|now|right now|currently|today)$/

const TIME_RE = /^time$|^(?:what(?:'s| is) )?(?:the (?:current |local )?|current |local )time$|^what time is it$|^(?:got|have) the time$/
const DATE_RE = /^date$|^(?:what(?:'s| is) )?(?:the |today(?:'s)? )(?:current )?date$|^what date is it$|^today(?:'s)? date$/
const DAY_RE =
  /^day$|^what day (?:of the week )?is (?:it|today)$|^what(?:'s| is) the day(?: of the week)?$|^what(?:'s| is) today$|^which day is it$/
const BOTH_RE =
  /^(?:what(?:'s| is) )?(?:the )?(?:current )?(?:date and time|time and date)$|^what (?:time and date|date and time) is it$/

function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\u2018\u2019\u02bc]/g, "'")
    .replace(/[?!.]+$/g, '')
    .replace(/\btodays\b/g, "today's")
    .replace(/\s+/g, ' ')
    .trim()
}

function classify(t: string): ClockQueryKind | null {
  if (BOTH_RE.test(t)) return 'both'
  if (DAY_RE.test(t)) return 'day'
  if (DATE_RE.test(t)) return 'date'
  if (TIME_RE.test(t)) return 'time'
  return null
}

export function parseClockQuery(text: string): ClockQueryKind | null {
  const t0 = normalize(text)
  if (!t0 || t0.length > 60) return null
  // "whats" without the apostrophe
  const led = t0.replace(LEAD_IN, '').replace(/^whats\b/, "what's").trim()
  // Try with and without the trailing filler so "what day is today" (a real form) is not eaten by "today".
  return classify(led) ?? classify(led.replace(TRAIL, '').trim())
}

export function formatClockReply(kind: ClockQueryKind, io: ClockIo = {}): string {
  const instant = new Date((io.now ?? Date.now)())
  const { locale, timeZone } = io
  const time = new Intl.DateTimeFormat(locale, { timeZone, hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }).format(instant)
  const weekday = new Intl.DateTimeFormat(locale, { timeZone, weekday: 'long' }).format(instant)
  const date = new Intl.DateTimeFormat(locale, { timeZone, weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' }).format(instant)
  switch (kind) {
    case 'time':
      return `It is ${time}, Operator.`
    case 'date':
      return `Today is ${date}, Operator.`
    case 'day':
      return `It is ${weekday}, Operator.`
    case 'both':
      return `It is ${time} on ${date}, Operator.`
  }
}

/** Reply text for a clock question, or null when the text is not one. */
export function answerClockQuery(text: string, io: ClockIo = {}): string | null {
  const kind = parseClockQuery(text)
  return kind ? formatClockReply(kind, io) : null
}
