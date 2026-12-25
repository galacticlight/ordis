import type { OperatorMemory } from '../types'
import {
  forgetConfirmPrompt,
  forgetFromUtterance,
  forgetReply,
  forgetTaskTarget,
  handleForgetConfirmTurn,
  ingestOperatorUtterance,
  foldApostrophes,
  isConfirmForgetQuery,
  isDontLetMeForget,
  isForgetQuery,
  isForgetTaskQuery,
  isGenericForgetTaskQuery,
  isRecallQuery,
  isRejectForgetQuery,
  isUndoForgetQuery,
  memoryChanged,
  recallSpeech,
  recordForgottenTasks,
  undoForgetReply,
  undoLastForget,
  type PendingForgetConfirm
} from '../memory/operatorMemory'
import { harborLinkCue } from '../harborCue'
import { isHelpQuery } from './helpQuery'

export const HABITAT_TZ = 'America/Los_Angeles'
export const MAX_PENDING_TASKS = 20
export const MAX_DELAY_MS = 7 * 24 * 60 * 60 * 1000
export const MAX_SNOOZE_MS = 24 * 60 * 60 * 1000

export type HabitatTaskKind = 'timer' | 'reminder'

export type HabitatRecurrenceCadence = 'daily' | 'weekdays'

export interface HabitatRecurrence {
  cadence: HabitatRecurrenceCadence
  hour: number
  minute: number
}

/** Default wall time for bare "every morning" in America/Los_Angeles. */
export const MORNING_HOUR = 8
export const MORNING_MINUTE = 0

export interface HabitatTask {
  id: string
  kind: HabitatTaskKind
  dueAt: number
  prompt: string
  createdAt: number
  recurrence?: HabitatRecurrence
}

export interface HabitatTurnInput {
  text: string
  memory: OperatorMemory
  tasks: HabitatTask[]
  now: number
  id?: () => string
  /** Current steward TTS flag; mute/unmute phrases patch this without touching Harbor or memory. */
  voiceOutEnabled?: boolean
  /** Harbor linked when a key is stored; inventory never prints the key. */
  hasApiKey?: boolean
  /** Pending forget-confirm from a previous turn (weak or ambiguous needle). */
  pendingForget?: PendingForgetConfirm
  /** Pending confirm for a generic "forget the reminder/timer" phrase (QA M1). */
  pendingTaskCancel?: PendingTaskCancel
}

export interface PendingTaskCancel {
  kind?: HabitatTaskKind
  candidates: HabitatTask[]
  utterance: string
  /** When the confirm was asked (or last re-asked); used for expiry (QA PR #13 N-1). */
  askedAt?: number
}

export interface HabitatTurn {
  handled: boolean
  memory: OperatorMemory
  tasks: HabitatTask[]
  reply: string
  /** When set, main persists voiceOutEnabled (mute never clears apiKey or memory). */
  voiceOutEnabled?: boolean
  /** When true, main clears in-memory chat history and history.json (memory.json untouched). */
  clearHistory?: boolean
  /** Set or cleared when a forget needs confirmation, is confirmed, or is rejected. */
  pendingForget?: PendingForgetConfirm
  pendingTaskCancel?: PendingTaskCancel
}

export type TaskClockIo = {
  now: () => number
  setTimeout: (fn: () => void, ms: number) => unknown
  clearTimeout: (id: unknown) => void
  persist: (tasks: HabitatTask[]) => void
  onFire: (task: HabitatTask) => void
}

const DURATION_RE = /(\d+)\s*(seconds?|secs?|minutes?|mins?|hours?|hrs?)\b/i
/** "2 and a half hours" — fractional hour with leading digit. */
const NUM_AND_HALF_HOURS_RE = /\b(\d+)\s+and\s+a\s+half\s+hours?\b/i
/** "an hour and a half", "one hour and a half" — 90 minutes. */
const HOUR_AND_HALF_RE = /\b(?:an?|one)\s+hour\s+and\s+a\s+half\b/i
/** "a quarter of an hour", "quarter of an hour", "a quarter hour" — 15 minutes. */
const QUARTER_HOUR_RE = /\b(?:a\s+)?quarter(?:\s+of)?\s+an?\s+hour\b|\b(?:a\s+)?quarter\s+hour\b/i
/** "half an hour", "a half hour", "half of an hour" — 30 minutes. */
const HALF_HOUR_RE = /\b(?:a\s+)?half(?:\s+of)?\s+an?\s+hour\b|\b(?:a\s+)?half\s+hour\b/i
/** "an hour", "a minute", "one hour" — no leading digit. */
const WORD_DURATION_RE = /\b(an?|one)\s+(seconds?|secs?|minutes?|mins?|hours?|hrs?)\b/i
/** "a couple of minutes", "a couple hours" — 2 units. */
const COUPLE_DURATION_RE = /\ba\s+couple(?:\s+of)?\s+(seconds?|secs?|minutes?|mins?|hours?|hrs?)\b/i
const CLOCK_RE = /\bat\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/i
/**
 * Imperative paraphrase openers for a schedule (Item 8a): "ping me", "nudge me", "wake me up", "set an alarm".
 * Anchored at the start (after an optional "hey Ordis," / "could you" / "please") so narrative text such as
 * "my kids wake me up at 6am" or "the alarm went off at 7am" is never scheduled. Still needs a duration or clock.
 */
const PARAPHRASE_SCHEDULE_RE =
  /^(?:(?:hey\s+)?ordis[,\s]+)?(?:(?:could|can|would|will)\s+you\s+)?(?:please\s+)?(?:(?:ping|nudge|buzz|alert)\s+me|wake\s+me(?:\s+up)?|set\s+(?:an?\s+)?alarm)\b/i

function isParaphraseSchedule(text: string): boolean {
  return PARAPHRASE_SCHEDULE_RE.test(foldApostrophes(text).trim())
}

type DurationMatch = { amount: number; unit: string; index: number; length: number }

/** Earliest duration phrase in the text (ties: the longest), so "an hour and a half" beats "an hour". */
function matchDuration(text: string): DurationMatch | null {
  const found: DurationMatch[] = []
  const add = (m: RegExpExecArray | null, amount: (m: RegExpExecArray) => number, unit: (m: RegExpExecArray) => string): void => {
    if (m) found.push({ amount: amount(m), unit: unit(m), index: m.index, length: m[0].length })
  }
  add(NUM_AND_HALF_HOURS_RE.exec(text), (m) => Number(m[1]) * 60 + 30, () => 'minutes')
  add(HOUR_AND_HALF_RE.exec(text), () => 90, () => 'minutes')
  add(QUARTER_HOUR_RE.exec(text), () => 15, () => 'minutes')
  add(HALF_HOUR_RE.exec(text), () => 30, () => 'minutes')
  add(DURATION_RE.exec(text), (m) => Number(m[1]), (m) => m[2] ?? '')
  add(WORD_DURATION_RE.exec(text), () => 1, (m) => m[2] ?? '')
  add(COUPLE_DURATION_RE.exec(text), () => 2, (m) => m[1] ?? '')
  if (found.length === 0) return null
  found.sort((a, b) => a.index - b.index || b.length - a.length)
  return found[0] ?? null
}

function clean(value: string | undefined): string {
  return (value ?? '').replace(/\s+/g, ' ').trim().replace(/[.,;]+$/, '')
}

function tzOffsetMs(instant: number, timeZone: string): number {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
  })
  const map: Record<string, string> = {}
  for (const part of dtf.formatToParts(new Date(instant))) {
    if (part.type !== 'literal') map[part.type] = part.value
  }
  const asUtc = Date.UTC(
    Number(map.year),
    Number(map.month) - 1,
    Number(map.day),
    Number(map.hour),
    Number(map.minute),
    Number(map.second)
  )
  return asUtc - instant
}

export function zonedParts(
  instant: number,
  timeZone = HABITAT_TZ
): {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  second: number
} {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
  })
  const map: Record<string, string> = {}
  for (const part of dtf.formatToParts(new Date(instant))) {
    if (part.type !== 'literal') map[part.type] = part.value
  }
  return {
    year: Number(map.year),
    month: Number(map.month),
    day: Number(map.day),
    hour: Number(map.hour),
    minute: Number(map.minute),
    second: Number(map.second)
  }
}

export function zonedWallToEpoch(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone = HABITAT_TZ
): number {
  const guess = Date.UTC(year, month - 1, day, hour, minute, 0)
  const instant = guess - tzOffsetMs(guess, timeZone)
  return guess - tzOffsetMs(instant, timeZone)
}

export function nextClockDue(
  hour24: number,
  minute: number,
  now: number,
  timeZone = HABITAT_TZ
): number {
  const parts = zonedParts(now, timeZone)
  let due = zonedWallToEpoch(parts.year, parts.month, parts.day, hour24, minute, timeZone)
  if (due <= now) {
    const nextNoon = zonedWallToEpoch(parts.year, parts.month, parts.day, 12, 0, timeZone) + 24 * 60 * 60 * 1000
    const tomorrow = zonedParts(nextNoon, timeZone)
    due = zonedWallToEpoch(tomorrow.year, tomorrow.month, tomorrow.day, hour24, minute, timeZone)
  }
  return due
}

export function tomorrowClockDue(
  hour24: number,
  minute: number,
  now: number,
  timeZone = HABITAT_TZ
): number {
  const parts = zonedParts(now, timeZone)
  const nextNoon = zonedWallToEpoch(parts.year, parts.month, parts.day, 12, 0, timeZone) + 24 * 60 * 60 * 1000
  const tomorrow = zonedParts(nextNoon, timeZone)
  return zonedWallToEpoch(tomorrow.year, tomorrow.month, tomorrow.day, hour24, minute, timeZone)
}

/** QA round 6 I-1: "the day after tomorrow" is two days out, at the given clock. */
export function dayAfterTomorrowClockDue(
  hour24: number,
  minute: number,
  now: number,
  timeZone = HABITAT_TZ
): number {
  const parts = zonedParts(now, timeZone)
  const noonAfter = zonedWallToEpoch(parts.year, parts.month, parts.day, 12, 0, timeZone) + 2 * 24 * 60 * 60 * 1000
  const day = zonedParts(noonAfter, timeZone)
  return zonedWallToEpoch(day.year, day.month, day.day, hour24, minute, timeZone)
}

export function zonedWeekday(instant: number, timeZone = HABITAT_TZ): number {
  const label = new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'short' }).format(new Date(instant))
  const map: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }
  return map[label] ?? 0
}

export function normalizeRecurrence(raw: unknown): HabitatRecurrence | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const rec = raw as Record<string, unknown>
  if (rec.cadence !== 'daily' && rec.cadence !== 'weekdays') return undefined
  if (typeof rec.hour !== 'number' || !Number.isFinite(rec.hour)) return undefined
  if (typeof rec.minute !== 'number' || !Number.isFinite(rec.minute)) return undefined
  const hour = Math.trunc(rec.hour)
  const minute = Math.trunc(rec.minute)
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return undefined
  return { cadence: rec.cadence, hour, minute }
}

export function nextRecurrenceDue(
  recurrence: HabitatRecurrence,
  after: number,
  timeZone = HABITAT_TZ
): number {
  const parts = zonedParts(after, timeZone)
  const dayMs = 24 * 60 * 60 * 1000
  for (let add = 0; add <= 8; add++) {
    const noon =
      zonedWallToEpoch(parts.year, parts.month, parts.day, 12, 0, timeZone) + add * dayMs
    const day = zonedParts(noon, timeZone)
    if (recurrence.cadence === 'weekdays') {
      const weekday = zonedWeekday(noon, timeZone)
      if (weekday < 1 || weekday > 5) continue
    }
    const due = zonedWallToEpoch(
      day.year,
      day.month,
      day.day,
      recurrence.hour,
      recurrence.minute,
      timeZone
    )
    if (due > after) return due
  }
  return nextClockDue(recurrence.hour, recurrence.minute, after, timeZone)
}

export function advanceRecurringTask(task: HabitatTask, after: number, timeZone = HABITAT_TZ): HabitatTask {
  if (!task.recurrence) return task
  return { ...task, dueAt: nextRecurrenceDue(task.recurrence, after, timeZone) }
}

export function formatCadence(recurrence: HabitatRecurrence): string {
  const mer = recurrence.hour >= 12 ? 'pm' : 'am'
  const hour12 = recurrence.hour % 12 === 0 ? 12 : recurrence.hour % 12
  const minutes =
    recurrence.minute === 0 ? '' : `:${String(recurrence.minute).padStart(2, '0')}`
  const clock = `${hour12}${minutes}${mer}`
  if (recurrence.cadence === 'weekdays') return `every weekday at ${clock}`
  if (
    recurrence.hour === MORNING_HOUR &&
    recurrence.minute === MORNING_MINUTE
  ) {
    return 'every morning'
  }
  if (recurrence.hour < 12) return `every morning at ${clock}`
  return `every day at ${clock}`
}

function durationMs(amount: number, unitRaw: string): number | null {
  if (!Number.isFinite(amount) || amount <= 0) return null
  const unit = unitRaw.toLowerCase()
  let ms = 0
  if (unit.startsWith('sec')) ms = amount * 1000
  else if (unit.startsWith('min')) ms = amount * 60_000
  else if (unit.startsWith('hour') || unit.startsWith('hr')) ms = amount * 3_600_000
  else return null
  if (ms < 1000) return null
  return Math.min(ms, MAX_DELAY_MS)
}

function hour24FromClock(
  hour: number,
  minute: number,
  ampm: string
): { hour: number; minute: number } | null {
  if (hour < 1 || hour > 12 || minute < 0 || minute > 59) return null
  const mer = ampm.toLowerCase()
  let h = hour % 12
  if (mer === 'pm') h += 12
  return { hour: h, minute }
}

function finalizePrompt(text: string): string {
  // Duration/clock matches omit the preposition ("in 20 minutes", "at 5pm").
  const value = clean(clean(text).replace(/^(?:in|for|at)\s+/i, '').replace(/\s+(?:in|for|at)$/i, ''))
  // A leftover that is only a preposition (bare "in 20 minutes") stays unlabeled, matching main.
  if (/^(?:in|for|at)$/i.test(value)) return ''
  return value
}

function extractPrompt(text: string): string {
  const to = /\bto\s+(.+)$/i.exec(text)
  if (to) return finalizePrompt(to[1])
  const that = /\bthat\s+(.+)$/i.exec(text)
  if (that) return finalizePrompt(that[1])
  // Trailing (or leftover) text after the duration/clock is the label, e.g. "in 20 minutes check the oven".
  // Schedule scaffolding alone, e.g. "set a timer for 20 minutes", stays unlabeled.
  let remainder = clean(foldApostrophes(text))
  remainder = remainder.replace(/^(?:(?:hey\s+)?ordis[,\s]+)?(?:(?:could|can|would|will)\s+you\s+)?(?:please\s+)?/i, '')
  remainder = remainder.replace(/^(?:set\s+(?:an?\s+)?)?(?:timer|reminder|alarm)s?(?:\s+for)?\s*/i, '')
  remainder = remainder.replace(/^(?:remind\s+me|(?:ping|nudge|buzz|alert)\s+me|wake\s+me(?:\s+up)?)\s*/i, '')
  remainder = remainder.replace(/^(?:(?:do\s+not|don'?t|never)\s+let\s+me\s+forget(?:\s+to)?)\s*/i, '')
  return finalizePrompt(remainder)
}

function taskKind(text: string, clock: boolean): HabitatTaskKind {
  if (isDontLetMeForget(text)) return 'reminder'
  if (/\bremind/i.test(text)) return 'reminder'
  if (isParaphraseSchedule(text)) return 'reminder'
  if (/\btimer/i.test(text)) return 'timer'
  return clock ? 'reminder' : 'timer'
}

export function isDumpQuery(text: string): boolean {
  return /\b(list (?:what you remember|your notes)|dump (?:memory|notes)|everything you remember|all (?:of )?(?:your |the )?notes)\b/i.test(
    text
  )
}

const BARE_CANCEL_RE =
  /\b(?:cancel|never mind|nevermind)\s+(?:all\s+)?(?:the\s+)?(?:timer|reminder)s?\b/i
const NAMED_CANCEL_RE =
  /\b(?:cancel|never mind|nevermind)\s+(?:the\s+)?(?!all\b)(.+?)\s+(?:timer|reminder)s?\b/i

export function isCancelQuery(text: string): boolean {
  return BARE_CANCEL_RE.test(text) || NAMED_CANCEL_RE.test(text) || isForgetTaskQuery(text)
}

export function isListQuery(text: string): boolean {
  return /\b(?:what(?:['’]s| is) on the foundry|(?:what|list|show)\s+(?:the\s+)?(?:pending\s+)?(?:timer|reminder)s?)\b/i.test(
    text
  )
}

const BARE_STATUS_RE =
  /\b(?:how long(?:\s+(?:is\s+)?left|\s+remaining)?(?:\s+(?:on|for))?\s+(?:the\s+)?(?:timer|reminder)s?|(?:when(?:\s+is)?\s+(?:the\s+)?(?:timer|reminder)s?)|(?:timer|reminder)s?\s+status|what(?:['’]s| is)\s+left(?:\s+on\s+(?:the\s+)?(?:foundry|(?:timer|reminder)s?))?|time\s+left\s+on\s+(?:the\s+)?(?:timer|reminder)s?)\b/i
const NAMED_STATUS_RE =
  /\b(?:how long(?:\s+(?:is\s+)?left|\s+remaining)?(?:\s+(?:on|for))?\s+(?:the\s+)?(?!timer\b|reminder\b)(.+?)\s+(?:timer|reminder)s?|when(?:\s+is)?\s+(?:the\s+)?(?!timer\b|reminder\b)(.+?)\s+(?:timer|reminder)s?|status\s+of\s+(?:the\s+)?(?!timer\b|reminder\b)(.+?)\s+(?:timer|reminder)s?|time\s+left\s+on\s+(?:the\s+)?(?!timer\b|reminder\b)(.+?)\s+(?:timer|reminder)s?)\b/i

export function isStatusQuery(text: string): boolean {
  return BARE_STATUS_RE.test(text) || NAMED_STATUS_RE.test(text)
}

const BARE_SNOOZE_RE =
  /\b(?:(?:snooze|postpone)\s+(?:the\s+)?(?:timer|reminder)s?|push\s+(?:the\s+)?(?:timer|reminder)s?\s+back)\b/i
const NAMED_SNOOZE_RE =
  /\b(?:(?:snooze|postpone)\s+(?:the\s+)?(?!timer\b|reminder\b)(.+?)\s+(?:timer|reminder)s?|push\s+(?:the\s+)?(?!timer\b|reminder\b)(.+?)\s+(?:timer|reminder)s?\s+back)\b/i

export function isSnoozeQuery(text: string): boolean {
  if (!DURATION_RE.test(text)) return false
  return BARE_SNOOZE_RE.test(text) || NAMED_SNOOZE_RE.test(text)
}

const RESCHEDULE_CLOCK_RE =
  /\b(?:(?:at|to|for)\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/i
const BARE_RESCHEDULE_RE =
  /\b(?:(?:move|reschedule)\s+(?:the\s+)?(?:timer|reminder)s?|set\s+(?:the\s+)?(?:timer|reminder)s?\s+to)\b/i
const NAMED_RESCHEDULE_RE =
  /\b(?:(?:move|reschedule)\s+(?:the\s+)?(?!timer\b|reminder\b)(.+?)\s+(?:timer|reminder)s?|set\s+(?:the\s+)?(?!timer\b|reminder\b)(.+?)\s+(?:timer|reminder)s?\s+to)\b/i

export function isRescheduleQuery(text: string): boolean {
  if (!RESCHEDULE_CLOCK_RE.test(text)) return false
  return BARE_RESCHEDULE_RE.test(text) || NAMED_RESCHEDULE_RE.test(text)
}

const RENAME_NAMED_KIND_RE =
  /\brename\s+(?:the\s+)?(?!timer\b|reminder\b)(.+?)\s+(?:timer|reminder)s?\s+to\s+(.+)$/i
const RENAME_BARE_KIND_RE = /\brename\s+(?:the\s+)?(?:timer|reminder)s?\s+to\s+(.+)$/i
const RENAME_NAMED_RE = /\brename\s+(?:the\s+)?(.+?)\s+to\s+(.+)$/i
const CALL_NAMED_KIND_RE =
  /\bcall\s+(?:the\s+)?(?!timer\b|reminder\b)(.+?)\s+(?:timer|reminder)s?\s+(.+)$/i
const CALL_BARE_KIND_RE = /\bcall\s+(?:the\s+)?(?:timer|reminder)s?\s+(.+)$/i

export function isRenameQuery(text: string): boolean {
  return (
    RENAME_NAMED_KIND_RE.test(text) ||
    RENAME_BARE_KIND_RE.test(text) ||
    CALL_NAMED_KIND_RE.test(text) ||
    CALL_BARE_KIND_RE.test(text) ||
    RENAME_NAMED_RE.test(text)
  )
}

export function isRememberCommand(text: string): boolean {
  if (isRecallQuery(text) || isDumpQuery(text) || isForgetQuery(text)) return false
  return /\b(remember that|remember this|note that|don'?t forget)\b/i.test(foldApostrophes(text))
}

/**
 * A clock reminder ("remind me ... at 3pm") whose only "forget" is an idiom: "won't forget", "don't forget" as an
 * aside, or "to not forget <something>". Plain forget/remember commands ("forget that I like tea", "don't forget that
 * I like tea") have no "remind me" + clock and are unchanged.
 */
function isIdiomaticForgetReminder(text: string): boolean {
  const folded = foldMissingApostrophes(foldApostrophes(text))
  if (!/\bremind\s+me\b/i.test(folded) || !CLOCK_RE.test(folded)) return false
  if (/\b(?:forget|cancel|delete|remove|clear)\s+(?:the\s+|my\s+|all\s+)?(?:reminders?|timers?|alarms?)\b/i.test(folded)) return false
  // QA round 5 M-2: "don't forget to not remind me" declines the reminder.
  if (/\bforget\s+to\s+not\b|\bnot\s+(?:to\s+)?remind\b/i.test(folded)) return false
  return /\b(?:won'?t|will\s+not|don'?t|do\s+not|not)\s+forget\b/i.test(folded)
}

/** QA round 5, corpus #159: "don't forget to buy milk at 3pm" asks for a reminder at 3pm. */
function isDontForgetClockReminder(text: string): boolean {
  const folded = foldMissingApostrophes(foldApostrophes(text))
  if (!CLOCK_RE.test(folded) && !matchDuration(folded)) return false
  if (/\bforget\s+to\s+not\b|\bnot\s+(?:to\s+)?remind\b/i.test(folded)) return false
  return /^\s*(?:please\s+)?(?:don'?t|do\s+not|never)\s+forget\s+to\s+\w/i.test(folded)
}

/** QA round 5 L-2: "dont", "wont", "cant", "doesnt" read as "don't", "won't", "can't", "doesn't". */
function foldMissingApostrophes(text: string): string {
  return text.replace(/\b(don|won|can|doesn)t\b/gi, "$1't")
}

export function looksLikeSchedule(text: string): boolean {
  text = normalizeScheduleOpeners(text)
  if (
    isCancelQuery(text) ||
    isListQuery(text) ||
    isStatusQuery(text) ||
    isSnoozeQuery(text) ||
    isRescheduleQuery(text) ||
    isRenameQuery(text) ||
    isRecallQuery(text) ||
    (isForgetQuery(text) && !isIdiomaticForgetReminder(text)) ||
    (isRememberCommand(text) && !isIdiomaticForgetReminder(text) && !isDontForgetClockReminder(text))
  ) {
    return false
  }
  if (
    /\bevery\s+(morning|weekdays?|day)\b/i.test(text) &&
    /\b(remind(?:\s+me)?|reminder|timer)\b/i.test(text)
  ) {
    return true
  }
  if (/\b((?:set\s+(?:a\s+)?)?(?:timer|reminder)|remind me)\b/i.test(text)) return true
  const trimmed = text.trim()
  if (/^(?:please\s+)?(?:in|for)\s+/i.test(trimmed) && matchDuration(trimmed)) return true
  if (/^(?:please\s+)?(?:remind me\s+)?at\s+\d/i.test(trimmed)) return true
  // "Don't let me forget to call mom in 30 minutes" — a reminder, not a forget command.
  if (isDontLetMeForget(text) && (matchDuration(text) || CLOCK_RE.test(text))) return true
  if (isDontForgetClockReminder(text)) return true
  // Paraphrase schedules ("ping me in a quarter of an hour", "wake me up at 7am tomorrow", "set an alarm for 6:30am").
  if (isParaphraseSchedule(text) && (matchDuration(text) || CLOCK_RE.test(text))) return true
  return false
}

function parseRecurringSchedule(
  text: string,
  now: number,
  timeZone = HABITAT_TZ
): { kind: HabitatTaskKind; dueAt: number; prompt: string; recurrence: HabitatRecurrence } | null {
  const everyMorning = /\bevery\s+morning\b/i.test(text)
  const everyWeekday = /\bevery\s+weekdays?\b/i.test(text)
  const everyDay = /\bevery\s+day\b/i.test(text)
  if (!everyMorning && !everyWeekday && !everyDay) return null

  let hour = MORNING_HOUR
  let minute = MORNING_MINUTE
  const clock = CLOCK_RE.exec(text)
  if (clock) {
    const converted = hour24FromClock(
      Number(clock[1]),
      clock[2] ? Number(clock[2]) : 0,
      clock[3] ?? 'am'
    )
    if (!converted) return null
    hour = converted.hour
    minute = converted.minute
  } else if (!everyMorning && !everyWeekday) {
    // every day needs an explicit clock; weekday defaults to morning like every morning
    return null
  }

  const cadence: HabitatRecurrenceCadence = everyWeekday ? 'weekdays' : 'daily'
  const recurrence: HabitatRecurrence = { cadence, hour, minute }
  let stripped = text
  if (clock) {
    stripped = `${text.slice(0, clock.index)} ${text.slice(clock.index + clock[0].length)}`
  }
  stripped = stripped.replace(/\bevery\s+(morning|weekdays?|day)\b/gi, ' ')
  return {
    kind: taskKind(text, true),
    dueAt: nextRecurrenceDue(recurrence, now, timeZone),
    prompt: extractPrompt(stripped),
    recurrence
  }
}

/**
 * Explicit "tomorrow" as a day word for a clock schedule (QA PQE-36 M-1 fix).
 * Counts "tomorrow" only when it names the day, not when it is part of a label or negated:
 * - possessive "tomorrow's meeting" is the label, not the day;
 * - "the day after tomorrow" is two days out (not handled here, left as before 8a);
 * - "not tomorrow" / "never tomorrow" negates the day.
 * Returns the text with only those day-word occurrences removed, so labels keep other "tomorrow" words.
 */
/** Words that can follow a day-word "tomorrow" and are not a noun it modifies. */
const NOT_A_MODIFIED_NOUN = new Set([
  'morning', 'afternoon', 'evening', 'night', 'noon',
  'about', 'to', 'for', 'at', 'on', 'in', 'of', 'and', 'or', 'but', 'please', 'thanks', 'is', 'today', 'instead',
  'rather', 'with', 'from', 'by', 'before', 'after', 'until', 'till', 'if', 'when', 'then', 'so', 'ok', 'okay',
  'not', 'no', 'never', 'because', 'as', 'around',
  'call', 'remind', 'wake', 'text', 'message', 'email', 'ping', 'alert', 'tell', 'ask', 'buy', 'pick', 'take',
  'bring', 'send', 'check', 'pay', 'meet', 'go', 'do', 'get', 'book', 'schedule', 'set', 'notify', 'nudge', 'buzz'
])

// QA round 4: a negation governs "tomorrow" when, in the same comma/sentence segment, it declines or negates the
// reminder or the action: a negator (don't/do not/never/won't/no need to/no/not/...) followed, with a few words in
// between, by a reminder/action word (remind, reminder, do, schedule, set, want, need, wake, ...), or "not"/"never"
// directly before "tomorrow". Negations that do not decline anything ("I don't know", "it's not urgent", "can't wait")
// do not govern, and neither does a bare "no," correction.
const DECLINE_NEGATOR =
  "(?:\\b(?:do\\s+not|never|no\\s+need(?:\\s+to)?|not|nope|nah|cannot|won'?t|will\\s+not|no)|n['\\u2019]t\\b)"
const DECLINE_TARGET =
  '(?:remind(?:er|ers)?|do|schedule|set|wake|alert|ping|nudge|buzz|notify|book|tell|call|text|message|bother|disturb|want|need)'
const NEG_DECLINES_RE = new RegExp(
  DECLINE_NEGATOR + "(?:\\s+(?!tomorrow\\b)[\\w'-]+){0,3}?\\s+" + DECLINE_TARGET + '\\b',
  'i'
)
const NO_REMINDER_RE = /\bno\s+(?:more\s+)?reminders?\b/i
// Idioms whose negation does not decline anything. Removed from the segment before the decline check.
const TOMORROW_NEG_IDIOM_RE =
  /\b(?:can(?:no|')?t|cannot)\s+wait\b|\bno\s+(?:worries|problem|rush|hurry|big\s+deal)\b|\bnot\s+bad\b|\bnever\s+mind\b|\b(?:do\s+not|don'?t|never)\s+let\s+me\s+forget\b|\b(?:do\s+not|don'?t|won'?t|will\s+not)\s+forget\b|\b(?:do\s+not|don'?t)\s+(?:worry|know)\b|\bnot\s+urgent\b|\bwhy\s+not\b|\bisn'?t\s+it\b/gi

/** True when a negation in the sentence (text before "tomorrow", same sentence) governs that "tomorrow". */
function negationGovernsTomorrow(sentence: string, question = false): boolean {
  // Directly on "tomorrow", punctuation allowed between: "not tomorrow", "not, tomorrow", "never, tomorrow".
  if (/(?:\b(?:not|never)|n['\u2019]t)\s*[,:]?\s*$/i.test(sentence)) return true
  const parts = sentence.split(/,|\s[\u2014\u2013-]\s|[\u2014\u2013]/)
  let scope = parts[parts.length - 1] ?? ''
  if (scope.trim() === '' && parts.length >= 2) {
    // Trailing comma right before "tomorrow": look only at the comma segment just before it.
    const prev = (parts[parts.length - 2] ?? '').trim()
    if (/^(?:not|never)$/i.test(prev)) return true
    scope = prev
  }
  const cleaned = scope.replace(TOMORROW_NEG_IDIOM_RE, ' ')
  // QA round 5 (Candidate B): a double negation or a question is not a decline.
  if (DOUBLE_NEGATION_RE.test(sentence)) return false
  // QA round 6 L-1: a decline phrased as a question ("can/could/would/will you not remind me ...?") is a decline.
  // Rhetorical questions ("shouldn't you ...?", "do you not want ...?", "why not ...?") keep the question fallback.
  if (question && !NEGATIVE_QUESTION_DECLINE_RE.test(sentence)) return false
  return NEG_DECLINES_RE.test(cleaned) || NO_REMINDER_RE.test(cleaned)
}

const NEGATIVE_QUESTION_DECLINE_RE =
  /\b(?:can|could|would|will)\s+you\s+(?:(?:please|just)\s+)?not\s+(?:remind|schedule|set|wake|alert|ping|nudge|notify|tell|call|text|message)\b/i

const DOUBLE_NEGATION_RE =
  /\bnot\s+that\b|\b(?:can'?t|cannot|wouldn'?t|won'?t)\s+say\b|\b(?:don'?t|do\s+not|never|won'?t)\s+not\b|\bnot\s+(?:that\s+)?(?:don'?t|do\s+not)\b/i

/** Words before "tomorrow" that make a following noun phrase a label ("about tomorrow show", "my tomorrow show"). */
const NOUN_CONTEXT_BEFORE = new Set([
  'the', 'a', 'an', 'this', 'that', 'these', 'those', 'my', 'your', 'our', 'his', 'her', 'their', 'its', 'about', 'for'
])
const TIME_OF_DAY = new Set(['morning', 'afternoon', 'evening', 'night'])

// QA round 6 L-2: self-correction. After a correction marker, the last day named decides the day.
const CORRECTION_MARKER_RE =
  /\bactually\b|\bwait\b(?=\s*[,\u2014\u2013-]?\s*(?:today|tonight|tomorrow|make\s+it)\b)|\bscratch\s+that\b|(?<!\bcan'?t\s)\bmake\s+it\b|\binstead\b(?!\s+of\b)|\bcancel\s+(?:tomorrow|today)\b|\bno\s*,\s*(?=today\b)|\?\s*no\b/gi
const DAY_WORD_RE = /\b(today|tonight|tomorrow)\b/gi

/** 'tomorrow', 'today', or null when there is no correction marker followed by a day word. */
function correctedDay(folded: string): 'tomorrow' | 'today' | null {
  let end = -1
  for (const m of folded.matchAll(CORRECTION_MARKER_RE)) end = (m.index ?? 0) + m[0].length
  if (end < 0) return null
  const days = [...folded.slice(end).matchAll(DAY_WORD_RE)]
  if (days.length === 0) {
    // "<day> instead": the replacement day comes just before "instead".
    const beforeInstead = /\b(today|tonight|tomorrow)\s+instead\b(?!\s+of\b)/i.exec(folded)
    if (!beforeInstead) return null
    return beforeInstead[1].toLowerCase() === 'tomorrow' ? 'tomorrow' : 'today'
  }
  const last = days[days.length - 1]
  if (last[1].toLowerCase() !== 'tomorrow') return 'today'
  const before = folded.slice(end, end + (last.index ?? 0))
  // A declined or rejected "tomorrow" after the marker does not choose tomorrow.
  if (/\b(?:not|never|skip|scratch|cancel)\s+$/i.test(before) || /\bday\s+after\s+$/i.test(before)) return 'today'
  return 'tomorrow'
}

/** QA round 7 I-1: "<day> instead of <day>": the day before "instead of" wins. */
function insteadOfDay(folded: string): 'tomorrow' | 'today' | null {
  const m = /\b(today|tonight|tomorrow)\s+instead\s+of\s+(?:today|tonight|tomorrow)\b/i.exec(folded)
  if (!m) return null
  return m[1].toLowerCase() === 'tomorrow' ? 'tomorrow' : 'today'
}

const TOMORROW_WORD_RE = /\btomorrow\b(?!'s\b)/gi
export function splitExplicitTomorrow(text: string): { tomorrow: boolean; stripped: string; dayAfter?: boolean } {
  const folded = foldMissingApostrophes(foldApostrophes(text))
  const corrected = correctedDay(folded) ?? insteadOfDay(folded)
  if (corrected === 'today') {
    // Keep the original text, as the declined-reminder path does, so "tomorrow" stays in the label.
    return { tomorrow: false, stripped: text }
  }
  let tomorrow = false
  let sawDayAfter = false
  let out = ''
  let last = 0
  for (const m of folded.matchAll(TOMORROW_WORD_RE)) {
    const i = m.index ?? 0
    const before = folded.slice(0, i)
    const dayAfter = /\bday\s+after\s+$/i.test(before)
    if (dayAfter) sawDayAfter = true
    const negated = /\b(?:not|never)\s+$/i.test(before)
    // QA round 3 M-1: a negation cancels "tomorrow" only when it governs it, i.e. it applies to the scheduling verb
    // in the same comma-separated segment ("don't remind me tomorrow", "don't schedule it tomorrow") or directly to
    // "tomorrow" ("not tomorrow", "not, tomorrow", "never tomorrow"). A negation in an earlier segment split off by a
    // comma ("I can't wait, remind me ... tomorrow") does not count, nor do idioms (can't wait, no worries, no problem,
    // no rush, not bad, never mind, don't let me forget). A bare "no," before "tomorrow" is a correction that confirms
    // the day ("no, tomorrow is fine").
    const sentence = before.slice(
      Math.max(before.lastIndexOf('.'), before.lastIndexOf(';'), before.lastIndexOf('!'), before.lastIndexOf('?')) + 1
    )
    const negatedInClause = negationGovernsTomorrow(sentence, /\?\s*$/.test(folded))
    // QA round 5 L-1: "skip tomorrow", "hold off on tomorrow", "scratch tomorrow" reject tomorrow as the day.
    const skipped = /\b(?:skip|scratch|hold\s+off(?:\s+on)?)\s+$/i.test(before)
    // QA L-3 / round 3 L-1: "the tomorrow show", "about tomorrow show", "a tomorrow show" - "tomorrow" modifies the
    // following noun, so it is part of the label. Needs a determiner or "about"/"for" before it and a noun after it.
    const after = folded.slice(i + m[0].length)
    const nextWord = /^\s+([a-z][a-z'-]*)/i.exec(after)?.[1]?.toLowerCase()
    const wordBefore = /([a-z']+)\s+$/i.exec(before)?.[1]?.toLowerCase()
    const nounContext =
      (wordBefore !== undefined && NOUN_CONTEXT_BEFORE.has(wordBefore)) ||
      // QA round 4 I-2: bare "tomorrow show" right after the clock time.
      /\b\d{1,2}(?::\d{2})?\s*(?:am|pm)\s+$/i.test(before)
    const afterNext = nextWord === undefined ? '' : after.slice(/^\s+[a-z][a-z'-]*/i.exec(after)![0].length)
    const timeWordThenNoun =
      nextWord !== undefined && TIME_OF_DAY.has(nextWord) && /^\s+[a-z]/i.test(afterNext) && !/^\s+(?:please|thanks|ok|okay)\b/i.test(afterNext)
    const nounModifier =
      nounContext && nextWord !== undefined && (!NOT_A_MODIFIED_NOUN.has(nextWord) || timeWordThenNoun)
    if (dayAfter || negated || negatedInClause || nounModifier || skipped) continue
    tomorrow = true
    out += folded.slice(last, i) + ' '
    last = i + m[0].length
  }
  out += folded.slice(last)
  // Keep the original text untouched when nothing was a day word, so labels are byte-identical to before.
  if (!tomorrow && sawDayAfter) return { tomorrow: false, stripped: text, dayAfter: true }
  return { tomorrow, stripped: tomorrow ? out : text }
}

/**
 * QA round 6 I-2: "set an alarm for 6am", "set a reminder for 4:30pm" and "would you mind reminding me at 4pm"
 * are read as the existing "at <clock>" / "remind me" forms. Only applied when the text has no "at <clock>".
 */
function normalizeScheduleOpeners(text: string): string {
  let t = text.replace(/\bwould\s+you\s+mind\s+setting\s+(an?\s+(?:alarm|reminder))\b/i, 'set $1')
  t = t.replace(
    /\bwould\s+you\s+mind\s+reminding\s+me\b/i,
    (m) => (m[0] === m[0].toUpperCase() ? 'REMIND ME' : m[0][0] === m[0][0].toUpperCase() ? 'Remind me' : 'remind me')
  )
  if (!CLOCK_RE.test(t)) {
    t = t.replace(
      /\b(set\s+(?:an?\s+)?(?:alarm|reminder)s?\s+)for\s+(\d{1,2}(?::\d{2})?\s*(?:am|pm)\b)/i,
      '$1at $2'
    )
  }
  return t
}

export function parseSchedule(
  text: string,
  now: number,
  timeZone = HABITAT_TZ
): { kind: HabitatTaskKind; dueAt: number; prompt: string; recurrence?: HabitatRecurrence } | null {
  text = normalizeScheduleOpeners(text)
  if (!looksLikeSchedule(text)) return null
  const recurring = parseRecurringSchedule(text, now, timeZone)
  if (recurring) return recurring
  const clock = CLOCK_RE.exec(text)
  if (clock) {
    const hour = Number(clock[1])
    const minute = clock[2] ? Number(clock[2]) : 0
    const converted = hour24FromClock(hour, minute, clock[3] ?? 'am')
    if (!converted) return null
    const day = splitExplicitTomorrow(text)
    const explicitTomorrow = day.tomorrow
    const dueAt = explicitTomorrow
      ? tomorrowClockDue(converted.hour, converted.minute, now, timeZone)
      : day.dayAfter
        ? dayAfterTomorrowClockDue(converted.hour, converted.minute, now, timeZone)
        : nextClockDue(converted.hour, converted.minute, now, timeZone)
    const dayText = day.stripped
    const dayClock = explicitTomorrow ? CLOCK_RE.exec(dayText) : null
    const before = dayClock ? dayText.slice(0, dayClock.index) : text.slice(0, clock.index)
    const after = dayClock ? dayText.slice(dayClock.index + dayClock[0].length) : text.slice(clock.index + clock[0].length)
    const rest = `${before} ${after}`
    return {
      kind: taskKind(text, true),
      dueAt,
      prompt: extractPrompt(rest)
    }
  }
  const duration = matchDuration(text)
  if (!duration) return null
  const ms = durationMs(duration.amount, duration.unit)
  if (ms === null) return null
  const before = text.slice(0, duration.index)
  const after = text.slice(duration.index + duration.length)
  return {
    kind: taskKind(text, false),
    dueAt: now + ms,
    prompt: extractPrompt(`${before} ${after}`)
  }
}

export function normalizeTasks(raw: unknown): HabitatTask[] {
  if (!Array.isArray(raw)) return []
  const out: HabitatTask[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    if (rec.kind !== 'timer' && rec.kind !== 'reminder') continue
    if (typeof rec.dueAt !== 'number' || !Number.isFinite(rec.dueAt)) continue
    const prompt = typeof rec.prompt === 'string' ? rec.prompt : ''
    const id = typeof rec.id === 'string' && rec.id.length > 0 ? rec.id : `task-${out.length}`
    const createdAt =
      typeof rec.createdAt === 'number' && Number.isFinite(rec.createdAt) ? rec.createdAt : rec.dueAt
    const recurrence = normalizeRecurrence(rec.recurrence)
    const task: HabitatTask = { id, kind: rec.kind, dueAt: rec.dueAt, prompt, createdAt }
    if (recurrence) task.recurrence = recurrence
    out.push(task)
    if (out.length >= MAX_PENDING_TASKS) break
  }
  return out
}

export function takeDue(
  tasks: HabitatTask[],
  now: number
): { due: HabitatTask[]; pending: HabitatTask[] } {
  const due: HabitatTask[] = []
  const pending: HabitatTask[] = []
  for (const task of tasks) {
    if (task.dueAt <= now) due.push(task)
    else pending.push(task)
  }
  due.sort((a, b) => a.dueAt - b.dueAt)
  return { due, pending }
}

function capitalize(value: string): string {
  if (!value) return value
  return value.charAt(0).toUpperCase() + value.slice(1)
}

export function formatWhen(dueAt: number, now: number, timeZone = HABITAT_TZ): string {
  const delay = dueAt - now
  if (delay <= 1500) return 'now'
  if (delay < 90_000) {
    const seconds = Math.max(1, Math.round(delay / 1000))
    return seconds === 1 ? 'in 1 second' : `in ${seconds} seconds`
  }
  if (delay < 90 * 60_000) {
    const minutes = Math.max(1, Math.round(delay / 60_000))
    return minutes === 1 ? 'in 1 minute' : `in ${minutes} minutes`
  }
  const parts = zonedParts(dueAt, timeZone)
  const mer = parts.hour >= 12 ? 'pm' : 'am'
  const hour12 = parts.hour % 12 === 0 ? 12 : parts.hour % 12
  const minutes = parts.minute === 0 ? '' : `:${String(parts.minute).padStart(2, '0')}`
  return `at ${hour12}${minutes}${mer}`
}

export function formatFireLine(task: HabitatTask): string {
  if (task.kind === 'timer') {
    if (task.prompt) return `Operator, the timer is complete. ${capitalize(task.prompt)}.`
    return 'Operator, the timer is complete.'
  }
  if (task.prompt) return `Operator, a reminder: ${task.prompt}.`
  return 'Operator, a reminder from Ordis.'
}

export function formatConfirmLine(task: HabitatTask, now: number): string {
  const when = formatWhen(task.dueAt, now)
  if (task.recurrence) {
    const cadence = formatCadence(task.recurrence)
    if (task.prompt) {
      return `A recurring reminder to ${task.prompt} ${cadence} is set, Operator. Next ${when}.`
    }
    return `A recurring reminder ${cadence} is set, Operator. Next ${when}.`
  }
  if (task.kind === 'timer') {
    return `It is done, Operator. Ordis will chime ${when}.`
  }
  if (task.prompt) {
    return `A reminder to ${task.prompt} is set ${when}, Operator.`
  }
  return `A reminder is set ${when}, Operator. Ordis will speak then.`
}


function findDuplicateNamed(
  tasks: HabitatTask[],
  kind: HabitatTaskKind,
  prompt: string
): HabitatTask | undefined {
  const needle = prompt.toLowerCase()
  if (!needle) return undefined
  const pool = tasks.filter((task) => task.kind === kind && task.prompt)
  const exact = pool
    .filter((task) => task.prompt.toLowerCase() === needle)
    .sort((a, b) => a.dueAt - b.dueAt)
  if (exact[0]) return exact[0]
  const includes = pool
    .filter((task) => {
      const existing = task.prompt.toLowerCase()
      return existing.includes(needle) || needle.includes(existing)
    })
    .sort((a, b) => a.dueAt - b.dueAt)
  return includes[0]
}

export function formatDuplicateFoundryReply(task: HabitatTask, now: number): string {
  const when = formatWhen(task.dueAt, now)
  if (task.recurrence && task.prompt) {
    return `That ${task.prompt} recurring ${task.kind} is already on the foundry, Operator. Next ${when}.`
  }
  if (task.prompt) {
    return `That ${task.prompt} ${task.kind} is already on the foundry, Operator. It is due ${when}.`
  }
  return `That ${task.kind} is already on the foundry, Operator. It is due ${when}.`
}

function cancelKind(text: string): HabitatTaskKind | undefined {
  const hasTimer = /\btimers?\b/i.test(text)
  const hasReminder = /\breminders?\b/i.test(text)
  if (hasTimer && !hasReminder) return 'timer'
  if (hasReminder && !hasTimer) return 'reminder'
  return undefined
}

function wantsCancelAll(text: string): boolean {
  return /\b(?:cancel|never mind|nevermind)\s+all\b/i.test(text)
}

function cancelName(text: string): string | undefined {
  const forgetTarget = forgetTaskTarget(text)
  if (forgetTarget) {
    if (!forgetTarget.name || /^(?:all|the|a|an|my|this|that)$/i.test(forgetTarget.name)) return undefined
    return forgetTarget.name
  }
  const named = NAMED_CANCEL_RE.exec(text)
  if (!named?.[1]) return undefined
  const needle = clean(named[1]).replace(/^(?:the|a|an|my|this|that)\s+/i, '')
  if (!needle || /^(?:all|the|a|an|my|this|that)$/i.test(needle)) return undefined
  return needle.toLowerCase()
}

function joinEnglish(parts: string[]): string {
  if (parts.length === 0) return ''
  if (parts.length === 1) return parts[0] ?? ''
  if (parts.length === 2) return `${parts[0]} and ${parts[1]}`
  return `${parts.slice(0, -1).join(', ')}, and ${parts[parts.length - 1]}`
}

function formatPendingLine(task: HabitatTask, now: number): string {
  const when = formatWhen(task.dueAt, now)
  if (task.recurrence) {
    const cadence = formatCadence(task.recurrence)
    if (task.prompt) return `a recurring reminder to ${task.prompt} ${cadence}, next ${when}`
    return `a recurring reminder ${cadence}, next ${when}`
  }
  if (task.kind === 'timer') {
    return task.prompt ? `a timer to ${task.prompt} ${when}` : `a timer ${when}`
  }
  if (task.prompt) return `a reminder to ${task.prompt} ${when}`
  return `a reminder ${when}`
}

export function formatFoundryReply(
  tasks: HabitatTask[],
  now: number,
  kind?: HabitatTaskKind
): string {
  const pending = tasks.filter((task) => !kind || task.kind === kind).sort((a, b) => a.dueAt - b.dueAt)
  if (pending.length === 0) {
    if (kind === 'timer') return 'The foundry holds no pending timers, Operator. Ordis is listening.'
    if (kind === 'reminder') return 'The foundry holds no pending reminders, Operator. Ordis is listening.'
    return 'The foundry is quiet, Operator. Ordis holds no pending timers or reminders.'
  }
  return `Operator, on the foundry Ordis holds ${joinEnglish(pending.map((task) => formatPendingLine(task, now)))}.`
}

function statusName(text: string): string | undefined {
  const named = NAMED_STATUS_RE.exec(text)
  if (!named) return undefined
  const raw = named[1] ?? named[2] ?? named[3] ?? named[4]
  if (!raw) return undefined
  const needle = clean(raw).replace(/^(?:the|a|an|my|this|that)\s+/i, '')
  if (!needle || /^(?:all|the|a|an|my|this|that)$/i.test(needle)) return undefined
  return needle.toLowerCase()
}

export function formatStatusReply(task: HabitatTask, now: number): string {
  const when = formatWhen(task.dueAt, now)
  if (task.prompt) {
    return `Operator, the ${task.prompt} ${task.kind} is due ${when}.`
  }
  return `Operator, the soonest ${task.kind} is due ${when}.`
}

function statusMissReply(kind: HabitatTaskKind | undefined, name: string | undefined): string {
  if (name && kind) return `There is no pending ${name} ${kind} to report, Operator.`
  if (name) return `There is no pending ${name} timer or reminder to report, Operator.`
  if (kind === 'timer') return 'No pending timer remains, Operator. The foundry is quiet on that count.'
  if (kind === 'reminder') {
    return 'No pending reminder remains, Operator. The foundry is quiet on that count.'
  }
  return 'No pending timer or reminder remains, Operator. The foundry is quiet.'
}

function snoozeName(text: string): string | undefined {
  const named = NAMED_SNOOZE_RE.exec(text)
  if (!named) return undefined
  const raw = named[1] ?? named[2]
  if (!raw) return undefined
  const needle = clean(raw).replace(/^(?:the|a|an|my|this|that)\s+/i, '')
  if (!needle || /^(?:all|the|a|an|my|this|that)$/i.test(needle)) return undefined
  return needle.toLowerCase()
}

function snoozeDurationMs(text: string): { ms: number; capped: boolean } | null {
  const duration = DURATION_RE.exec(text)
  if (!duration) return null
  const ms = durationMs(Number(duration[1]), duration[2] ?? '')
  if (ms === null) return null
  if (ms > MAX_SNOOZE_MS) return { ms: MAX_SNOOZE_MS, capped: true }
  return { ms, capped: false }
}

export function formatSnoozeReply(
  task: HabitatTask,
  now: number,
  opts?: { capped?: boolean }
): string {
  const when = formatWhen(task.dueAt, now)
  const cap = opts?.capped
    ? ' Ordis can only postpone a day at a time, so that longer ask was capped.'
    : ''
  if (task.prompt) {
    return `Postponed, Operator. The ${task.prompt} ${task.kind} is now due ${when}.${cap}`
  }
  return `Postponed, Operator. That ${task.kind} is now due ${when}.${cap}`
}

function snoozeMissReply(kind: HabitatTaskKind | undefined, name: string | undefined): string {
  if (name && kind) return `There is no pending ${name} ${kind} to postpone, Operator.`
  if (name) return `There is no pending ${name} timer or reminder to postpone, Operator.`
  if (kind === 'timer') return 'No pending timer remains to postpone, Operator.'
  if (kind === 'reminder') return 'No pending reminder remains to postpone, Operator.'
  return 'No pending timer or reminder remains to postpone, Operator.'
}

function rescheduleName(text: string): string | undefined {
  const named = NAMED_RESCHEDULE_RE.exec(text)
  if (!named) return undefined
  const raw = named[1] ?? named[2]
  if (!raw) return undefined
  const needle = clean(raw).replace(/^(?:the|a|an|my|this|that)\s+/i, '')
  if (!needle || /^(?:all|the|a|an|my|this|that)$/i.test(needle)) return undefined
  return needle.toLowerCase()
}

function rescheduleDueAt(text: string, now: number, timeZone = HABITAT_TZ): number | null {
  const clock = RESCHEDULE_CLOCK_RE.exec(text)
  if (!clock) return null
  const hour = Number(clock[1])
  const minute = clock[2] ? Number(clock[2]) : 0
  const converted = hour24FromClock(hour, minute, clock[3] ?? 'am')
  if (!converted) return null
  return nextClockDue(converted.hour, converted.minute, now, timeZone)
}

export function formatRescheduleReply(task: HabitatTask, now: number): string {
  const when = formatWhen(task.dueAt, now)
  if (task.prompt) {
    return `Rescheduled, Operator. The ${task.prompt} ${task.kind} is now due ${when}.`
  }
  return `Rescheduled, Operator. That ${task.kind} is now due ${when}.`
}

function rescheduleMissReply(kind: HabitatTaskKind | undefined, name: string | undefined): string {
  if (name && kind) return `There is no pending ${name} ${kind} to reschedule, Operator.`
  if (name) return `There is no pending ${name} timer or reminder to reschedule, Operator.`
  if (kind === 'timer') return 'No pending timer remains to reschedule, Operator.'
  if (kind === 'reminder') return 'No pending reminder remains to reschedule, Operator.'
  return 'No pending timer or reminder remains to reschedule, Operator.'
}

function cleanRenameNeedle(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  const needle = clean(raw).replace(/^(?:the|a|an|my|this|that)\s+/i, '')
  if (!needle || /^(?:all|the|a|an|my|this|that)$/i.test(needle)) return undefined
  return needle.toLowerCase()
}

function parseRename(
  text: string
): { needle?: string; nextPrompt: string } | null {
  const namedKind = RENAME_NAMED_KIND_RE.exec(text)
  if (namedKind) {
    const nextPrompt = clean(namedKind[2])
    if (!nextPrompt) return null
    return { needle: cleanRenameNeedle(namedKind[1]), nextPrompt }
  }
  const bareKind = RENAME_BARE_KIND_RE.exec(text)
  if (bareKind) {
    const nextPrompt = clean(bareKind[1])
    if (!nextPrompt) return null
    return { nextPrompt }
  }
  const callNamed = CALL_NAMED_KIND_RE.exec(text)
  if (callNamed) {
    const nextPrompt = clean(callNamed[2])
    if (!nextPrompt) return null
    return { needle: cleanRenameNeedle(callNamed[1]), nextPrompt }
  }
  const callBare = CALL_BARE_KIND_RE.exec(text)
  if (callBare) {
    const nextPrompt = clean(callBare[1])
    if (!nextPrompt) return null
    return { nextPrompt }
  }
  const named = RENAME_NAMED_RE.exec(text)
  if (named) {
    const nextPrompt = clean(named[2])
    if (!nextPrompt) return null
    const needle = cleanRenameNeedle(named[1])
    if (!needle || /^(?:timer|reminder)s?$/i.test(needle)) return null
    return { needle, nextPrompt }
  }
  return null
}

export function formatRenameReply(task: HabitatTask): string {
  if (task.prompt) {
    return `Renamed, Operator. That ${task.kind} is now ${task.prompt}.`
  }
  return `Renamed, Operator. That ${task.kind} prompt is cleared.`
}

function renameMissReply(kind: HabitatTaskKind | undefined, name: string | undefined): string {
  if (name && kind) return `There is no pending ${name} ${kind} to rename, Operator.`
  if (name) return `There is no pending ${name} timer or reminder to rename, Operator.`
  if (kind === 'timer') return 'No pending timer remains to rename, Operator.'
  if (kind === 'reminder') return 'No pending reminder remains to rename, Operator.'
  return 'No pending timer or reminder remains to rename, Operator.'
}

function cancelMissReply(kind: HabitatTaskKind | undefined, name: string | undefined): string {
  if (name && kind) return `There is no pending ${name} ${kind} to cancel, Operator.`
  if (name) return `There is no pending ${name} timer or reminder to cancel, Operator.`
  const label = kind ?? 'timer or reminder'
  return `There is no pending ${label} to cancel, Operator.`
}

function cancelAllReply(kind: HabitatTaskKind | undefined, count: number): string {
  if (count === 1) {
    const label = kind ?? 'timer or reminder'
    return `Cancelled, Operator. Ordis has released that ${label}.`
  }
  if (kind) return `Cancelled, Operator. Ordis has released those ${kind}s.`
  return 'Cancelled, Operator. Ordis has released those timers and reminders.'
}

function confirmRemember(before: OperatorMemory, after: OperatorMemory): string {
  const likes = after.likes.filter((value) => !before.likes.includes(value))
  if (likes.length > 0) {
    return `Logged, Operator. Ordis will keep that you like ${likes.join(', ')} among the habitat notes.`
  }
  const work = after.facts.work
  if (work && work !== before.facts.work) {
    return `Logged, Operator. Ordis will remember that you work ${work}.`
  }
  return 'Logged, Operator. Ordis will keep that among the habitat notes.'
}



export { isHelpQuery }

function memoryInventoryLine(memory: OperatorMemory): string {
  const likes = memory.likes.length
  const notes = memory.notes.length
  const facts = Object.keys(memory.facts).length
  const parts: string[] = []
  if (likes === 1) parts.push('1 like')
  else if (likes > 1) parts.push(`${likes} likes`)
  if (notes === 1) parts.push('1 note')
  else if (notes > 1) parts.push(`${notes} notes`)
  if (facts === 1) parts.push('1 fact')
  else if (facts > 1) parts.push(`${facts} facts`)
  if (parts.length === 0) return 'Memory: none on file yet'
  return `Memory: ${parts.join(', ')} on file`
}

export function formatStewardInventory(input: {
  tasks: HabitatTask[]
  memory: OperatorMemory
  voiceOutEnabled: boolean
  hasApiKey: boolean
}): string {
  const pending = input.tasks.length
  const foundry =
    pending === 0
      ? 'Foundry: empty'
      : pending === 1
        ? 'Foundry: 1 pending'
        : `Foundry: ${pending} pending`
  const voice = input.voiceOutEnabled ? 'Voice: unmuted' : 'Voice: muted'
  const harbor = `Harbor: ${harborLinkCue(input.hasApiKey)}`
  return (
    `Steward inventory, Operator - ${foundry}. ${memoryInventoryLine(input.memory)}. ${voice}. ${harbor}. ` +
    'Timers, reminders, remember/forget, mute, and Settings Harbor stay local without a live link.'
  )
}

export function isMuteQuery(text: string): boolean {
  return /\b(mute(?: yourself)?|be quiet|silence(?: yourself)?|stop speaking)\b/i.test(text)
}

export function isUnmuteQuery(text: string): boolean {
  return /\b(unmute(?: yourself)?|speak again|you can (?:talk|speak)|voice on)\b/i.test(text)
}

/** "Clear our conversation", "wipe chat history", "forget this conversation". Negated phrasing is ignored. */
export function isClearHistoryQuery(text: string): boolean {
  if (/\b(?:don'?t|do not|never)\b/i.test(text)) return false
  return (
    /\b(?:clear|wipe|erase|delete|forget)\s+(?:(?:our|the|my|this|all)\s+)*(?:conversation|chat)(?:\s+history)?\b/i.test(text) ||
    /\b(?:clear|wipe|erase|delete)\s+(?:(?:the|our|my|all)\s+)*history\b/i.test(text)
  )
}

export const CLEAR_HISTORY_REPLY =
  'Conversation log purged, Operator. Ordis keeps your saved notes; the chatter is gone.'


export function forgetTaskConfirmPrompt(
  candidates: readonly HabitatTask[],
  now: number,
  kind?: HabitatTaskKind
): string {
  if (candidates.length === 1) {
    const task = candidates[0]
    return `Ordis has ${formatPendingLine(task!, now)}, Operator. Shall Ordis cancel it? Say "yes" or "keep it".`
  }
  const label = kind === 'timer' ? 'timer' : kind === 'reminder' ? 'reminder' : 'timer or reminder'
  const listed = joinEnglish(candidates.map((task) => formatPendingLine(task, now)))
  return `Ordis has more than one ${label}, Operator: ${listed}. Which one should Ordis cancel? Name it, or say "keep them".`
}

function pickPendingTasks(text: string, candidates: readonly HabitatTask[]): HabitatTask[] {
  let needle = clean(foldApostrophes(text)).toLowerCase()
  needle = needle.replace(/^(?:please\s+)?(?:forget(?:\s+about)?|cancel|never mind|nevermind)\s+/i, '')
  needle = needle.replace(/^(?:the|a|an|my|this|that)\s+/i, '')
  needle = needle.replace(/\s+(?:timer|reminder)s?\s*$/i, '')
  needle = clean(needle).toLowerCase()
  if (!needle || /^(?:all|the|a|an|my|this|that|it|them|those)$/i.test(needle)) return []
  return candidates.filter((task) => {
    const prompt = task.prompt.toLowerCase()
    return (prompt.length > 0 && (prompt.includes(needle) || needle.includes(prompt)))
  })
}

function applyForgetTaskCancel(
  memory: OperatorMemory,
  tasks: HabitatTask[],
  targets: readonly HabitatTask[],
  utterance: string,
  now: number
): { memory: OperatorMemory; tasks: HabitatTask[]; reply: string } {
  const present = targets.filter((target) =>
    tasks.some((task) => task.id === target.id && task.kind === target.kind && task.prompt === target.prompt)
  )
  if (present.length === 0) {
    return {
      memory,
      tasks,
      reply: cancelMissReply(present[0]?.kind, present[0]?.prompt || undefined)
    }
  }
  const ids = new Set(present.map((task) => task.id))
  const nextTasks = tasks.filter((task) => !ids.has(task.id))
  const nextMemory = recordForgottenTasks(memory, present, utterance, now)
  const undo = ' Say "undo" if that was a mistake.'
  if (present.length === 1) {
    const target = present[0]!
    return {
      memory: nextMemory,
      tasks: nextTasks,
      reply: `Cancelled, Operator. Ordis has released that ${target.kind}.${undo}`
    }
  }
  return {
    memory: nextMemory,
    tasks: nextTasks,
    reply: `Cancelled, Operator. Ordis has released those tasks.${undo}`
  }
}

/** An unanswered generic-forget confirm expires after this long (QA PR #13 N-1). */
export const PENDING_TASK_CANCEL_TTL_MS = 2 * 60 * 1000

/**
 * True when a generic-forget confirm is still waiting for an answer. A pending confirm without
 * `askedAt` (created before expiry existed) is treated as live. A clock that moved backwards
 * (now < askedAt) is also treated as live.
 */
export function isPendingTaskCancelActive(pending: PendingTaskCancel | undefined, now: number): boolean {
  if (!pending || pending.candidates.length === 0) return false
  if (typeof pending.askedAt !== 'number') return true
  return now - pending.askedAt < PENDING_TASK_CANCEL_TTL_MS
}

export function handleTaskCancelConfirmTurn(
  text: string,
  memory: OperatorMemory,
  tasks: HabitatTask[],
  pending: PendingTaskCancel | undefined,
  now = Date.now()
): {
  memory: OperatorMemory
  tasks: HabitatTask[]
  pending: PendingTaskCancel | undefined
  handled: boolean
  reply: string
} {
  const none = { memory, tasks, pending, handled: false, reply: '' }
  if (!pending || pending.candidates.length === 0) return none
  // Expired confirm: drop it silently and let the utterance be routed as a fresh command.
  if (!isPendingTaskCancelActive(pending, now)) return { ...none, pending: undefined }
  const live = pending.candidates.filter((candidate) =>
    tasks.some((task) => task.id === candidate.id && task.kind === candidate.kind && task.prompt === candidate.prompt)
  )
  if (isConfirmForgetQuery(text)) {
    if (live.length === 1) {
      const applied = applyForgetTaskCancel(memory, tasks, live, pending.utterance, now)
      return { ...applied, pending: undefined, handled: true }
    }
    if (live.length === 0) {
      return {
        memory,
        tasks,
        pending: undefined,
        handled: true,
        reply: cancelMissReply(pending.kind, undefined)
      }
    }
    return {
      memory,
      tasks,
      pending: { ...pending, candidates: live, askedAt: now },
      handled: true,
      reply: forgetTaskConfirmPrompt(live, now, pending.kind)
    }
  }
  if (isRejectForgetQuery(text)) {
    return {
      memory,
      tasks,
      pending: undefined,
      handled: true,
      reply: 'Kept, Operator. Nothing was cancelled.'
    }
  }
  const picked = pickPendingTasks(text, live)
  if (picked.length === 1) {
    const applied = applyForgetTaskCancel(memory, tasks, picked, pending.utterance, now)
    return { ...applied, pending: undefined, handled: true }
  }
  if (picked.length > 1) {
    return {
      memory,
      tasks,
      pending: { ...pending, candidates: picked, askedAt: now },
      handled: true,
      reply: forgetTaskConfirmPrompt(picked, now, pending.kind)
    }
  }
  return none
}

export function handleHabitatTurn(input: HabitatTurnInput): HabitatTurn {
  const text = input.text.trim()
  const memory = input.memory
  const tasks = input.tasks
  const now = input.now
  const makeId = input.id ?? (() => `task-${now}-${Math.random().toString(16).slice(2, 10)}`)
  const voiceOutEnabled = input.voiceOutEnabled !== false
  const hasApiKey = input.hasApiKey === true

  if (input.pendingForget && input.pendingForget.candidates.length > 0) {
    const confirm = handleForgetConfirmTurn(text, memory, input.pendingForget, now)
    if (confirm.handled) {
      return {
        handled: true,
        memory: confirm.memory,
        tasks,
        reply: confirm.reply,
        pendingForget: confirm.pending
      }
    }
    // A different command drops the pending confirm and is handled below (nothing was forgotten).
  }

  if (isPendingTaskCancelActive(input.pendingTaskCancel, now)) {
    const confirm = handleTaskCancelConfirmTurn(text, memory, tasks, input.pendingTaskCancel, now)
    if (confirm.handled) {
      return {
        handled: true,
        memory: confirm.memory,
        tasks: confirm.tasks,
        reply: confirm.reply,
        pendingForget: undefined,
        pendingTaskCancel: confirm.pending
      }
    }
    // A different command drops the pending task-cancel confirm (nothing was cancelled).
  }

  if (isUndoForgetQuery(text)) {
    const undone = undoLastForget(memory, now)
    const existing = new Set(tasks.map((task) => task.id))
    const restoredTasks = undone.restoredTasks.filter((task) => !existing.has(task.id))
    return {
      handled: true,
      memory: undone.memory,
      tasks: restoredTasks.length > 0 ? [...tasks, ...restoredTasks].sort((a, b) => a.dueAt - b.dueAt) : tasks,
      // Report only tasks actually added back, so undo never says "Restored" when nothing was (QA PR #13 N-2).
      reply: undoForgetReply(undone.restored, restoredTasks),
      pendingForget: undefined,
      pendingTaskCancel: undefined
    }
  }

  if (isClearHistoryQuery(text)) {
    return { handled: true, memory, tasks, reply: CLEAR_HISTORY_REPLY, clearHistory: true }
  }

  if (isHelpQuery(text)) {
    return {
      handled: true,
      memory,
      tasks,
      reply: formatStewardInventory({
        tasks,
        memory,
        voiceOutEnabled,
        hasApiKey
      })
    }
  }

  if (isMuteQuery(text)) {
    if (!voiceOutEnabled) {
      return {
        handled: true,
        memory,
        tasks,
        reply: 'Ordis is already muted, Operator. Steward TTS stays quiet until you unmute.',
        voiceOutEnabled: false
      }
    }
    return {
      handled: true,
      memory,
      tasks,
      reply: 'Muted, Operator. Ordis will keep captions and the foundry, but steward TTS stays quiet until you unmute.',
      voiceOutEnabled: false
    }
  }

  if (isUnmuteQuery(text)) {
    if (voiceOutEnabled) {
      return {
        handled: true,
        memory,
        tasks,
        reply: 'Steward TTS is already on, Operator.',
        voiceOutEnabled: true
      }
    }
    return {
      handled: true,
      memory,
      tasks,
      reply: 'Voice restored, Operator. Ordis will speak again.',
      voiceOutEnabled: true
    }
  }

  if (isCancelQuery(text)) {
    const kind = cancelKind(text)
    const needle = cancelName(text)
    const pool = tasks.filter((task) => !kind || task.kind === kind)
    const matches = (
      needle
        ? pool.filter((task) => task.prompt.toLowerCase().includes(needle))
        : pool
    ).sort((a, b) => a.dueAt - b.dueAt)
    if (matches.length === 0) {
      return {
        handled: true,
        memory,
        tasks,
        reply: cancelMissReply(kind, needle),
        pendingTaskCancel: undefined
      }
    }
    if (isForgetTaskQuery(text) && isGenericForgetTaskQuery(text)) {
      return {
        handled: true,
        memory,
        tasks,
        reply: forgetTaskConfirmPrompt(matches, now, kind),
        pendingForget: undefined,
        pendingTaskCancel: { kind, candidates: matches, utterance: text, askedAt: now }
      }
    }
    if (wantsCancelAll(text)) {
      const ids = new Set(matches.map((task) => task.id))
      return {
        handled: true,
        memory,
        tasks: tasks.filter((task) => !ids.has(task.id)),
        reply: cancelAllReply(kind, matches.length)
      }
    }
    const target = matches[0]
    if (!target) {
      return {
        handled: true,
        memory,
        tasks,
        reply: cancelMissReply(kind, needle)
      }
    }
    if (isForgetTaskQuery(text)) {
      const applied = applyForgetTaskCancel(memory, tasks, [target], text, now)
      return {
        handled: true,
        memory: applied.memory,
        tasks: applied.tasks,
        reply: applied.reply,
        pendingForget: undefined,
        pendingTaskCancel: undefined
      }
    }
    return {
      handled: true,
      memory,
      tasks: tasks.filter((task) => task.id !== target.id),
      reply: `Cancelled, Operator. Ordis has released that ${target.kind}.`
    }
  }

  if (isListQuery(text)) {
    return {
      handled: true,
      memory,
      tasks,
      reply: formatFoundryReply(tasks, now, cancelKind(text))
    }
  }

  if (isStatusQuery(text)) {
    const kind = cancelKind(text)
    const needle = statusName(text)
    const pool = tasks.filter((task) => !kind || task.kind === kind)
    const matches = (
      needle
        ? pool.filter((task) => task.prompt.toLowerCase().includes(needle))
        : pool
    ).sort((a, b) => a.dueAt - b.dueAt)
    if (matches.length === 0) {
      return {
        handled: true,
        memory,
        tasks,
        reply: statusMissReply(kind, needle)
      }
    }
    return {
      handled: true,
      memory,
      tasks,
      reply: formatStatusReply(matches[0]!, now)
    }
  }

  if (isSnoozeQuery(text)) {
    const kind = cancelKind(text)
    const needle = snoozeName(text)
    const delay = snoozeDurationMs(text)
    if (delay === null) {
      return {
        handled: true,
        memory,
        tasks,
        reply:
          'Ordis can postpone a timer or reminder without Harbor, Operator. Name a duration — five minutes, two hours.'
      }
    }
    const pool = tasks.filter((task) => !kind || task.kind === kind)
    const matches = (
      needle
        ? pool.filter((task) => task.prompt.toLowerCase().includes(needle))
        : pool
    ).sort((a, b) => a.dueAt - b.dueAt)
    if (matches.length === 0) {
      return {
        handled: true,
        memory,
        tasks,
        reply: snoozeMissReply(kind, needle)
      }
    }
    const target = matches[0]!
    const nextDue = target.dueAt + delay.ms
    const updated: HabitatTask = { ...target, dueAt: nextDue }
    return {
      handled: true,
      memory,
      tasks: tasks.map((task) => (task.id === target.id ? updated : task)),
      reply: formatSnoozeReply(updated, now, { capped: delay.capped })
    }
  }

  if (isRescheduleQuery(text)) {
    const kind = cancelKind(text)
    const needle = rescheduleName(text)
    const dueAt = rescheduleDueAt(text, now)
    if (dueAt === null) {
      return {
        handled: true,
        memory,
        tasks,
        reply:
          'Ordis can move a timer or reminder to a clock time without Harbor, Operator. Name a time of day — 3pm, 5:30 pm.'
      }
    }
    const pool = tasks.filter((task) => !kind || task.kind === kind)
    const matches = (
      needle
        ? pool.filter((task) => task.prompt.toLowerCase().includes(needle))
        : pool
    ).sort((a, b) => a.dueAt - b.dueAt)
    if (matches.length === 0) {
      return {
        handled: true,
        memory,
        tasks,
        reply: rescheduleMissReply(kind, needle)
      }
    }
    const target = matches[0]!
    const updated: HabitatTask = { ...target, dueAt }
    return {
      handled: true,
      memory,
      tasks: tasks.map((task) => (task.id === target.id ? updated : task)),
      reply: formatRescheduleReply(updated, now)
    }
  }

  if (isRenameQuery(text)) {
    const kind = cancelKind(text)
    const parsed = parseRename(text)
    if (!parsed) {
      return {
        handled: true,
        memory,
        tasks,
        reply:
          'Ordis can rename a timer or reminder without Harbor, Operator. Name one — rename the stretch reminder to yoga.'
      }
    }
    const pool = tasks.filter((task) => !kind || task.kind === kind)
    const matches = (
      parsed.needle
        ? pool.filter((task) => task.prompt.toLowerCase().includes(parsed.needle!))
        : pool
    ).sort((a, b) => a.dueAt - b.dueAt)
    if (matches.length === 0) {
      return {
        handled: true,
        memory,
        tasks,
        reply: renameMissReply(kind, parsed.needle)
      }
    }
    const target = matches[0]!
    const updated: HabitatTask = { ...target, prompt: parsed.nextPrompt }
    return {
      handled: true,
      memory,
      tasks: tasks.map((task) => (task.id === target.id ? updated : task)),
      reply: formatRenameReply(updated)
    }
  }

  if (isRecallQuery(text) || isDumpQuery(text)) {
    return {
      handled: true,
      memory,
      tasks,
      reply: recallSpeech(memory, isDumpQuery(text))
    }
  }

  if (looksLikeSchedule(text)) {
    const parsed = parseSchedule(text, now)
    if (!parsed) {
      return {
        handled: true,
        memory,
        tasks,
        reply:
          'Ordis can hold a timer or reminder without Harbor, Operator. Name a duration, a time of day, or a cadence — in twenty minutes, at 3pm, every morning, every weekday at 9am.'
      }
    }
    if (tasks.length >= MAX_PENDING_TASKS) {
      return {
        handled: true,
        memory,
        tasks,
        reply:
          'Operator, the habitat already holds twenty pending timers and reminders. Cancel one, and Ordis will schedule another.'
      }
    }
    const duplicate = findDuplicateNamed(tasks, parsed.kind, parsed.prompt)
    if (duplicate) {
      return {
        handled: true,
        memory,
        tasks,
        reply: formatDuplicateFoundryReply(duplicate, now)
      }
    }
    const task: HabitatTask = {
      id: makeId(),
      kind: parsed.kind,
      dueAt: parsed.dueAt,
      prompt: parsed.prompt,
      createdAt: now
    }
    if (parsed.recurrence) task.recurrence = parsed.recurrence
    return {
      handled: true,
      memory,
      tasks: [...tasks, task],
      reply: formatConfirmLine(task, now)
    }
  }

  // Untimed "don't let me forget …": never a memory delete.
  // If an existing remember pattern applies (e.g. "that I like tea"), save that way.
  // Otherwise fall through to the model (handled: false).
  if (isDontLetMeForget(text)) {
    const next = ingestOperatorUtterance(memory, text)
    if (memoryChanged(memory, next)) {
      return {
        handled: true,
        memory: next,
        tasks,
        reply: confirmRemember(memory, next)
      }
    }
    return { handled: false, memory, tasks, reply: '' }
  }

  if (isForgetQuery(text)) {
    const result = forgetFromUtterance(memory, text, now)
    if (result.disposition === 'needs-confirm') {
      return {
        handled: true,
        memory,
        tasks,
        reply: forgetConfirmPrompt(result.candidates),
        pendingForget: { needle: result.needle, candidates: result.candidates, utterance: text }
      }
    }
    return {
      handled: true,
      memory: result.memory,
      tasks,
      reply: forgetReply(result.removed),
      pendingForget: undefined
    }
  }

  if (isRememberCommand(text)) {
    const next = ingestOperatorUtterance(memory, text)
    if (!memoryChanged(memory, next)) {
      return {
        handled: true,
        memory: next,
        tasks,
        reply: 'Ordis is listening, Operator. Phrase a preference, and it will be kept.'
      }
    }
    return {
      handled: true,
      memory: next,
      tasks,
      reply: confirmRemember(memory, next)
    }
  }

  return { handled: false, memory, tasks, reply: '' }
}

export function createTaskClock(io: TaskClockIo): {
  restore: (tasks: HabitatTask[]) => void
  replace: (tasks: HabitatTask[]) => void
  /** Re-check wall-clock due times, e.g. after system sleep paused the timer clock. */
  resync: () => void
  snapshot: () => HabitatTask[]
  stop: () => void
} {
  let tasks: HabitatTask[] = []
  const handles = new Map<string, unknown>()

  function disarm(id: string): void {
    const handle = handles.get(id)
    if (handle !== undefined) io.clearTimeout(handle)
    handles.delete(id)
  }

  function arm(task: HabitatTask): void {
    disarm(task.id)
    const delay = Math.max(0, task.dueAt - io.now())
    const handle = io.setTimeout(() => {
      handles.delete(task.id)
      const found = tasks.find((item) => item.id === task.id)
      if (!found) return
      if (found.recurrence) {
        const advanced = advanceRecurringTask(found, Math.max(io.now(), found.dueAt))
        tasks = tasks.map((item) => (item.id === found.id ? advanced : item))
        io.persist(tasks)
        io.onFire(found)
        arm(advanced)
        return
      }
      tasks = tasks.filter((item) => item.id !== task.id)
      io.persist(tasks)
      io.onFire(found)
    }, delay)
    handles.set(task.id, handle)
  }

  function restore(next: HabitatTask[]): void {
    const now = io.now()
    const normalized = normalizeTasks(next)
    const due: HabitatTask[] = []
    const pending: HabitatTask[] = []
    for (const task of normalized) {
      if (task.dueAt <= now) {
        due.push(task)
        if (task.recurrence) {
          pending.push(advanceRecurringTask(task, Math.max(now, task.dueAt)))
        }
      } else {
        pending.push(task)
      }
    }
    replace(pending.slice(0, MAX_PENDING_TASKS))
    for (const task of due) io.onFire(task)
  }

  function replace(next: HabitatTask[]): void {
    for (const id of [...handles.keys()]) disarm(id)
    tasks = next.slice(0, MAX_PENDING_TASKS)
    io.persist(tasks)
    for (const task of tasks) arm(task)
  }

  return {
    restore,
    replace,
    resync: () => restore(tasks),
    snapshot: () => [...tasks],
    stop(): void {
      for (const id of [...handles.keys()]) disarm(id)
    }
  }
}

export function playbackAllowed(state: { interactive: boolean; clickThrough: boolean }): boolean {
  return state.interactive && !state.clickThrough
}

export const REMINDER_FIRE_STEPS = [
  'persist',
  'due',
  'wake-overlay',
  'focus-composer',
  'speak'
] as const

export function reminderFireSteps(): readonly string[] {
  return REMINDER_FIRE_STEPS
}
