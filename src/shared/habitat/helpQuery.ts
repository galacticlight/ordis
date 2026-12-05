/**
 * Is this message, as a whole, a request for the steward help list ("help", "what can you do", "commands")?
 *
 * The help list is a canned reply that runs BEFORE the model (handleHabitatTurn), online or offline, so it must
 * only fire on a bare help or capabilities ask. Before this rule, any sentence containing the word "help",
 * "commands" or "capabilities" got the inventory ("help me with calculus", "I need help with my taxes").
 *
 * Rule (same short-form idea as the offline precept rule in personality/fallbacks.ts): after dropping a polite
 * lead-in ("hey Ordis, please, can you") and trailing filler ("please", "now", "Ordis"), the WHOLE message must
 * equal one of the help forms below. Anything with an extra topic ("with calculus", "write an email") is not
 * a help ask and falls through to the other habitat handlers, the model tier, or the honest offline line.
 */

const LEAD_IN =
  /^(?:(?:hey|hi|hello|ok|okay)[,\s]+)?(?:(?:ordis|operator)[,\s]+)?(?:(?:please|pls)[,\s]+)?(?:(?:can|could|would|will) you(?: please)?[,\s]+)?/
const TRAIL = /[,\s]+(?:please|pls|ordis|operator|now|here)$/

const HELP_FORMS: readonly RegExp[] = [
  // "help", "help me", "help us", "help me out"
  /^help(?: (?:me|us))?(?: out)?$/,
  // "I need help", "I need some help"
  /^i need (?:some )?help$/,
  // "what can you do", "what can you do for me", "what can you help me with", "what are you capable of"
  /^what (?:can|could) you (?:do|help(?: me)? with)(?: for me)?$/,
  /^what do you (?:do|offer)$/,
  /^what are you (?:capable of|able to do|good at)$/,
  // "commands", "what are your commands", "show me your commands", "list capabilities"
  /^(?:(?:what(?: are|'re)|show(?: me)?|list|tell me|give me) )?(?:your |the |all )?(?:commands|capabilities|abilities|features)(?: list)?$/,
  // "how do I use you"
  /^how (?:do|can|should) i (?:use|work with|talk to|operate) (?:you|ordis|this)$/
]

function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\u2018\u2019\u02bc]/g, "'")
    .replace(/[?!.,;:]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

export function isHelpQuery(text: string): boolean {
  const t0 = normalize(text)
  if (!t0 || t0.length > 60) return false
  const led = t0.replace(LEAD_IN, '').trim()
  const candidates = [led, led.replace(TRAIL, '').trim()]
  return candidates.some((t) => HELP_FORMS.some((re) => re.test(t)))
}
