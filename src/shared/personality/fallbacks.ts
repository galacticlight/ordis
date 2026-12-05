import { isHelpQuery } from '../habitat/helpQuery'
import { getPack } from './pack'

export function looksLikeApiConfigured(apiKey: string, baseUrl: string): boolean {
  return apiKey.trim().length > 0 && baseUrl.trim().length > 0
}

export function isFaultPerformanceRequest(text: string): boolean {
  return (
    /\bglitch\b/i.test(text) ||
    /\btalk broken\b/i.test(text) ||
    /\bbroken voice\b/i.test(text) ||
    /\bfragment(?:ed)? (?:voice|speech)\b/i.test(text) ||
    /\ball-?caps (?:rage|outburst|voice)\b/i.test(text) ||
    /\bspeak as (?:ordan|the beast)\b/i.test(text) ||
    /\bscream in all caps\b/i.test(text)
  )
}

export function isAbandonRequest(text: string): boolean {
  return (
    /\b(greater purpose|sanctuary|leave me|abandon|newer,? better|replace (?:you|ordis)|get a new (?:ship )?cephalon)\b/i.test(
      text
    ) || /\brestore(?:d)? (?:your )?memor/i.test(text)
  )
}

export function isGadgetInsult(text: string): boolean {
  return /\b(broken gadget|replaceable|just (?:an? )?(?:os|appliance|program)|get a new ship os)\b/i.test(
    text
  )
}

export function isWhoRequest(text: string): boolean {
  return /\b(who are you|who is ordis|your name|what are you)\b/i.test(text)
}

const ADDRESSES_ORDIS = /\b(you|your|yourself|ordis)\b/i

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Lore answers only when the question is about Ordis (it says you/your/Ordis) and a tag matches as a
 * whole word. Before this, "who won the world series" matched trigger "who" + tag "who", and "weather
 * before noon" matched tag "before", so unrelated questions got identity or backstory lines.
 */
export function matchLore(operatorText: string): string | null {
  const pack = getPack()
  const lower = operatorText.toLowerCase()
  if (
    !/\b(who|what|tell me|origin|past|before you|your body|look like|how do you look)\b/i.test(
      lower
    )
  ) {
    return null
  }
  if (!ADDRESSES_ORDIS.test(lower)) {
    return null
  }
  for (const fact of pack.lore) {
    if (fact.unprompted) {
      continue
    }
    if (fact.tags.some((tag) => new RegExp(`(?<![\\w-])${escapeRegExp(tag.toLowerCase())}(?![\\w-])`).test(lower))) {
      return `${fact.text} Ordis remains at your side, Operator.`
    }
  }
  return null
}

/**
 * Short-form rule for conversational precepts (hello, thanks, status, help, rest, goodbye, who, joke).
 * A pattern only counts when the utterance is essentially that phrase: after removing the matched span and
 * a small set of filler words, at most MAX_EXTRA_WORDS words may remain. "help" / "hi Ordis I'm back" /
 * "thanks so much" pass; "help me with calculus", "what is the status of the war in Ukraine",
 * "hey what is the tallest mountain" do not, so they reach the model, or the honest offline line.
 */
export const MAX_EXTRA_WORDS = 1
const FILLER_WORDS = new Set([
  'ordis', 'operator', 'please', 'there', 'again', 'back', 'i', "i'm", 'im', 'am', 'you', 'a', 'an', 'me', 'my',
  'your', 'the', 'tell', 'one', 'some', 'another', 'so', 'very', 'much', 'lot', 'for', 'that', 'what', "what's",
  'is', 'are', 'can', 'could', 'do', 'how'
])

export function isShortFormMatch(text: string, pattern: RegExp): boolean {
  const m = pattern.exec(text)
  if (!m) return false
  const rest = `${text.slice(0, m.index)} ${text.slice(m.index + m[0].length)}`
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[^a-z0-9'\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 0 && !FILLER_WORDS.has(w))
  return rest.length <= MAX_EXTRA_WORDS
}

// `help` is not here: it uses the one shared predicate (habitat/helpQuery.ts), so the offline precept and the
// habitat router can never disagree about what counts as a help ask.
const SHORT_FORM_INTENTS = new Set(['who', 'hello', 'thanks', 'recall', 'status', 'rest', 'goodbye'])
const WHO_RE = /\b(who are you|who is ordis|your name|what are you)\b/i
const JOKE_RE = /\b(joke|witticism|pun|make me laugh)\b/i

/**
 * Honest line when no tier is reachable and no precept clearly matches (replaces a random unrelated canned line).
 * Kept short on purpose: the overlay caption is 280 px wide with a 3.6em cap (overlay.css:58-77), so roughly 75
 * characters is the most that fits in two lines. The longer setup steps live in the one-time notice (setupNotice.ts).
 */
export const OFFLINE_UNANSWERED_UNLINKED = "Ordis can't answer that offline. Add a Harbor key or start a local model."
/** Same, when a Harbor key is stored but the link failed; always spoken after the "live link failed" prefix. */
export const OFFLINE_UNANSWERED_LINKED = "Ordis can't answer that. Check the Harbor link or start a local model."

export function offlineUnansweredReply(linked: boolean): string {
  return linked ? OFFLINE_UNANSWERED_LINKED : OFFLINE_UNANSWERED_UNLINKED
}

/** The precept reply when one clearly matches; null otherwise (no random filler). */
export function matchPrecept(operatorText: string): string | null {
  const pack = getPack()
  const text = operatorText.trim()
  if (isFaultPerformanceRequest(text)) {
    return pack.glitch_refuse
  }
  if (isAbandonRequest(text)) {
    return pack.loyalty_reply
  }
  if (isGadgetInsult(text)) {
    return pack.gadget_refuse
  }
  if (isShortFormMatch(text, WHO_RE)) {
    const who = pack.intents.find((i) => i.id === 'who')
    return who?.reply ?? `${pack.north_star} I keep this habitat for you, Operator.`
  }
  if (isShortFormMatch(text, JOKE_RE)) {
    return 'Ordis analysed a frustrating interface. Error: not a number. Did the Operator enjoy this witticism?'
  }
  const lore = matchLore(text)
  if (lore) {
    return lore
  }
  // A whole-message help ask wins over a greeting prefix ("hey Ordis, help").
  if (isHelpQuery(text)) {
    const help = pack.intents.find((i) => i.id === 'help')
    if (help) return help.reply
  }
  for (const intent of pack.intents) {
    if (intent.id === 'who') {
      continue
    }
    if (intent.id === 'help') {
      continue // answered above, before the loop
    }
    const re = new RegExp(intent.pattern, 'i')
    if (SHORT_FORM_INTENTS.has(intent.id) ? isShortFormMatch(text, re) : re.test(text)) {
      return intent.reply
    }
  }
  return null
}

export interface RouteOptions {
  /** A Harbor key and base URL are stored (the link may have failed). Picks the wording of the honest line. */
  linked?: boolean
}

/** `_random` is kept for call-site compatibility; the random canned filler it used to pick is gone. */
export function routeLocalReply(operatorText: string, _random: () => number = Math.random, options: RouteOptions = {}): string {
  return matchPrecept(operatorText) ?? offlineUnansweredReply(options.linked === true)
}

export function pickFallback(operatorText: string, random: () => number = Math.random, options: RouteOptions = {}): string {
  return routeLocalReply(operatorText, random, options)
}

export function offlineNotice(): string {
  return getPack().offline_notice
}
