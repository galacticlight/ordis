import { describe, expect, it } from 'vitest'
import { isHelpQuery as fromHelpModule } from '@shared/habitat/helpQuery'
import { handleHabitatTurn, isHelpQuery } from '@shared/habitat/tasks'
import { canonicalReply, offlineReply } from '@shared/personality/engine'
import { OFFLINE_UNANSWERED_UNLINKED } from '@shared/personality/fallbacks'
import { createMemory } from '@shared/memory/operatorMemory'

const MATCH = [
  'help',
  'Help!',
  'help me',
  'help me please',
  'can you help me',
  'could you please help',
  'hey Ordis, help',
  'Ordis, please help me out',
  'I need help',
  'I need some help',
  'what can you do',
  'What can you do?',
  'what can you do for me',
  'what can you help me with',
  'what do you do',
  'what do you offer',
  'what are you capable of',
  'commands',
  'what are your commands',
  'show me your commands',
  'list capabilities',
  'what are your capabilities',
  'how do I use you',
  'how can I use you?',
  'what can you do, Ordis',
  'what can you do now'
]

const NO_MATCH = [
  'help me with calculus',
  'can you help me write an email',
  'I need help with my taxes',
  'help me understand recursion',
  'can you help me debug this',
  'help with my homework',
  'could you help me plan a trip to Japan',
  'what can you do about the noise next door',
  'what do you do for a living on weekends',
  'explain the commands in git rebase',
  'what are the capabilities of the M1 chip',
  'how do I use git stash',
  'how do I use you to write a poem about autumn in French',
  'no help needed, thanks',
  'set a timer',
  'what time is it',
  ''
]

describe('isHelpQuery: only a whole-message help or capabilities ask', () => {
  it.each(MATCH)('match: %s', (q) => expect(isHelpQuery(q)).toBe(true))
  it.each(NO_MATCH)('no match: %j', (q) => expect(isHelpQuery(q)).toBe(false))
  it('tasks.ts re-exports the same function', () => expect(isHelpQuery).toBe(fromHelpModule))
})

const turn = (text: string) =>
  handleHabitatTurn({ text, memory: createMemory(), tasks: [], now: Date.UTC(2026, 11, 5, 8, 0), voiceOutEnabled: true, hasApiKey: false })

describe('router behaviour', () => {
  it.each(MATCH.filter((q) => !/ordis|please|now|hey/i.test(q)))('help ask gets the steward inventory: %s', (q) => {
    const r = turn(q)
    expect(r.handled).toBe(true)
    expect(r.reply).toMatch(/Steward inventory/)
  })

  it.each(NO_MATCH.filter((q) => /help|commands|capabilities|can you do|do you do|how do i use/i.test(q)))(
    'topic question is not handled by the habitat router, so it reaches the model tier: %s',
    (q) => {
      const r = turn(q)
      expect(r.handled && r.reply.includes('Steward inventory')).toBe(false)
    }
  )

  it('"help me with calculus" is not handled at all (online: falls through to the chain)', () => {
    expect(turn('help me with calculus').handled).toBe(false)
    expect(turn('I need help with my taxes').handled).toBe(false)
    expect(turn('can you help me write an email').handled).toBe(false)
  })
})

describe('offline end to end (canonical -> habitat -> offline reply, as in runChat with no key and no local model)', () => {
  const offline = { apiKey: '', apiBaseUrl: '', random: () => 0 }
  const route = (text: string): string => {
    const canned = canonicalReply(text)
    if (canned) return canned
    const habitat = turn(text)
    if (habitat.handled) return habitat.reply
    return offlineReply(text, offline)
  }

  it.each(['help me with calculus', 'can you help me write an email', 'I need help with my taxes', 'help me understand recursion'])(
    '%s gets the honest offline line',
    (q) => expect(route(q)).toBe(OFFLINE_UNANSWERED_UNLINKED)
  )

  it('a bare help ask still gets the inventory', () => {
    expect(route('help')).toMatch(/Steward inventory/)
    expect(route('what can you do')).toMatch(/Steward inventory/)
  })
})
