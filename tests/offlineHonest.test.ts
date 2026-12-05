import { describe, expect, it } from 'vitest'
import {
  OFFLINE_UNANSWERED_LINKED,
  OFFLINE_UNANSWERED_UNLINKED,
  isShortFormMatch,
  matchLore,
  matchPrecept,
  routeLocalReply
} from '@shared/personality/fallbacks'
import { offlineReply } from '@shared/personality/engine'
import { getPack } from '@shared/personality/pack'
import { isClean } from '@shared/personality/traps'

const UNLINKED = { apiKey: '', apiBaseUrl: '', random: () => 0 }
const LINKED = { apiKey: 'k', apiBaseUrl: 'https://api.x.ai/v1', random: () => 0 }

const OFF_TOPIC = [
  'who won the world series',
  'explain quantum entanglement',
  "what's the capital of France",
  'how many legs does a spider have',
  'help me with calculus',
  'what is the status of the war in Ukraine',
  'hey what is the tallest mountain',
  'what is the name of the largest planet',
  'tell me about the weather before noon',
  'how do operating systems work',
  'is it going to rain tomorrow',
  "I'm tired of this bug, how do I fix it",
  'what is the past tense of run',
  'thanks, now explain recursion to me'
]

describe('offline: off-topic questions get the honest line, never an unrelated precept', () => {
  it.each(OFF_TOPIC)('%s', (q) => {
    expect(matchPrecept(q)).toBeNull()
    expect(offlineReply(q, UNLINKED)).toBe(OFFLINE_UNANSWERED_UNLINKED)
    expect(offlineReply(q, LINKED)).toBe(OFFLINE_UNANSWERED_LINKED)
  })

  it('is deterministic: the random source no longer picks a canned reply', () => {
    for (const r of [() => 0, () => 0.5, () => 0.99]) {
      expect(offlineReply('who won the world series', { ...UNLINKED, random: r })).toBe(OFFLINE_UNANSWERED_UNLINKED)
    }
  })

  it("says it can't answer offline, names both fixes, stays in voice, and fits ~2 caption lines (QA N2)", () => {
    expect(OFFLINE_UNANSWERED_UNLINKED).toMatch(/can't answer that offline/)
    expect(OFFLINE_UNANSWERED_UNLINKED).toMatch(/Harbor key/)
    expect(OFFLINE_UNANSWERED_UNLINKED).toMatch(/local model/)
    expect(OFFLINE_UNANSWERED_UNLINKED).toMatch(/^Ordis /)
    expect(OFFLINE_UNANSWERED_LINKED).toMatch(/Harbor link/)
    expect(OFFLINE_UNANSWERED_LINKED).toMatch(/local model/)
    // The old lines were 128 and 108 characters and rendered as 3 lines in the 280 px / 3.6em caption.
    expect(OFFLINE_UNANSWERED_UNLINKED.length).toBeLessThanOrEqual(75)
    expect(OFFLINE_UNANSWERED_LINKED.length).toBeLessThanOrEqual(75)
    expect(isClean(OFFLINE_UNANSWERED_UNLINKED)).toBe(true)
    expect(isClean(OFFLINE_UNANSWERED_LINKED)).toBe(true)
  })

  it('none of the old unrelated canned fallbacks can come back for an unmatched question', () => {
    const replies = new Set(OFF_TOPIC.map((q) => routeLocalReply(q, () => 0)))
    for (const f of getPack().fallbacks) expect(replies.has(f)).toBe(false)
  })
})

describe('offline: intended precepts still match', () => {
  const cases: [string, RegExp | string][] = [
    ['hello', /pleased to see you/],
    ['hi Ordis I\u2019m back', /pleased to see you/],
    ['good morning', /pleased to see you/],
    ['thank you', /don't mention it/],
    ['thanks so much', /don't mention it/],
    ['Who are you?', /I am Ordis, ship Cephalon\. I serve the Operator\. I make new memories\./],
    ['what can you do', /Steward inventory/],
    ['help', /Steward inventory/],
    ['status', /Diagnostics/],
    ['how are you today', /Diagnostics/],
    ["I'm exhausted", /rubble/],
    ['goodbye', /Ordis remains/],
    ['tell me a joke', /witticism/],
    ['set a timer', /hold a timer/],
    ['remind me to call mom', /hold a reminder/],
    ['what do you remember', /habitat notes/],
    ['tell me about your past', /once a man/],
    ['what do you look like', /./],
    ['do the glitch', getPack().glitch_refuse],
    ['Leave me, a sanctuary will give you a greater purpose', getPack().loyalty_reply],
    ["You're just a broken gadget", getPack().gadget_refuse]
  ]
  it.each(cases)('%s', (q, expected) => {
    const reply = matchPrecept(q)
    expect(reply).not.toBeNull()
    if (typeof expected === 'string') expect(reply).toBe(expected)
    else expect(reply).toMatch(expected)
    expect(reply).not.toBe(OFFLINE_UNANSWERED_UNLINKED)
  })
})

describe('precept threshold (rationale in src/shared/personality/fallbacks.ts)', () => {
  it('short-form rule: the phrase must be essentially the whole utterance', () => {
    const help = /\b(help)\b/i
    expect(isShortFormMatch('help', help)).toBe(true)
    expect(isShortFormMatch('can you help me', help)).toBe(true)
    expect(isShortFormMatch('help me with calculus', help)).toBe(false)
  })

  it('lore needs the question to be about Ordis and a whole-word tag', () => {
    expect(matchLore('who won the world series')).toBeNull()
    expect(matchLore('what is your past')).toMatch(/once a man/)
    expect(matchLore('what do you think of pasta')).toBeNull() // "past" must not match inside "pasta"
    expect(matchLore('what is the weather before noon')).toBeNull()
  })
})
