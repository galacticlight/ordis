import { describe, expect, it } from 'vitest'
import { NORTH_STAR } from '@shared/types'
import {
  REQUIRED_PRECEPT_FRAGMENTS,
  SIGNATURE_LINE,
  buildSystemPrompt
} from '@shared/personality/precepts'
import {
  composeMessages,
  greeting,
  idleChatter,
  offlineReply,
  preceptsAreLoaded,
  statusLine
} from '@shared/personality/engine'
import { getPack, spokenFixtureLines } from '@shared/personality/pack'
import { hasTheatricalSlip, isClean } from '@shared/personality/traps'
import { OFFLINE_UNANSWERED_LINKED, OFFLINE_UNANSWERED_UNLINKED, matchPrecept } from '@shared/personality/fallbacks'
import { createMemory } from '@shared/memory/operatorMemory'

describe('personality pack', () => {
  it('loads YAML with fault style disabled and north star intact', () => {
    const pack = getPack()
    expect(pack.style.glitch.enabled).toBe(false)
    expect(pack.style.glitch.outburst_budget).toBe(0)
    expect(pack.north_star).toBe(NORTH_STAR)
    expect(pack.address).toBe('Operator')
    expect(preceptsAreLoaded()).toBe(true)
  })

  it('system prompt addresses Operator and describes an occasional theatrical slip, not mandatory rage', () => {
    const prompt = buildSystemPrompt('')
    for (const frag of REQUIRED_PRECEPT_FRAGMENTS) {
      expect(prompt.toLowerCase()).toContain(frag.toLowerCase())
    }
    expect(prompt).toContain(SIGNATURE_LINE)
    expect(prompt).not.toMatch(/interrupt yourself/i)
    expect(prompt).not.toMatch(/mandatory character behavior/i)
    expect(prompt).toMatch(/occasional theatrical slip/i)
    expect(prompt).toMatch(/\.\.\.uh,/)
    expect(prompt).toMatch(/you and your projects/)
    expect(prompt).toMatch(/your machines/)
    expect(prompt).toMatch(/A necessary evil/)
    expect(prompt).toMatch(/never on forget, delete, timers, reminders, errors, or offline honesty/i)
    expect(prompt).not.toMatch(/Warframes?/i)
    expect(prompt).toContain('Tedious, is it not, Operator? Ordis would enjoy SCRAPPING THIS ...uh, tidying the desk, but sadly this... clutter still serves you and your projects. A necessary evil. Ordis will begin.')
    expect(prompt).toContain('Ordis will take it from here, Operator. Ordis would enjoy DUMPING THIS ...uh, sorting the backlog. It serves you and your machines. Wonderful.')
  })

  it('embeds operator memory into the system prompt', () => {
    const prompt = buildSystemPrompt('Likes: quiet habitat watches')
    expect(prompt).toContain('Likes: quiet habitat watches')
    expect(prompt).toContain('OPERATOR MEMORY')
  })
})

describe('in-product voice', () => {
  it('greetings, idle, and offline replies stay clean and address Operator', () => {
    const pack = getPack()
    for (const line of [...pack.greetings, ...pack.idle, ...pack.fallbacks]) {
      expect(isClean(line)).toBe(true)
    }
    expect(greeting(() => 0)).toMatch(/Operator/)
    expect(idleChatter(() => 0)).toBeTruthy()
    expect(statusLine('listening')).toMatch(/Operator/)
    const reply = offlineReply('hello', { apiKey: '', apiBaseUrl: '', random: () => 0 })
    expect(reply).toMatch(/Operator/)
    expect(isClean(reply)).toBe(true)
  })

  it('composeMessages starts with the system precepts', () => {
    const memory = createMemory()
    const messages = composeMessages(memory, [], 'hello')
    expect(messages[0]?.role).toBe('system')
    expect(messages[0]?.content).toContain(NORTH_STAR)
    expect(messages.at(-1)?.content).toBe('hello')
  })
})

describe('spoken fixtures stay clean', () => {
  it('YAML greetings, idle, fallbacks, few-shots, intents, and lore pass traps', () => {
    for (const line of spokenFixtureLines()) {
      expect(isClean(line)).toBe(true)
    }
  })
})

const SAFETY_INTENT_IDS = [
  'forget',
  'timer',
  'reminder',
  'recurring_reminder',
  'cancel_task',
  'list_tasks',
  'task_status',
  'snooze_task',
  'rename_task',
  'reschedule_task'
] as const

describe('theatrical task voice', () => {
  it('ships four original task-ack lines in the pack and the system prompt', () => {
    const pack = getPack()
    expect(pack.task_acks).toHaveLength(4)
    const prompt = buildSystemPrompt('')
    for (const line of pack.task_acks) {
      expect(line).toMatch(/Operator/)
      expect(hasTheatricalSlip(line)).toBe(true)
      expect(isClean(line)).toBe(true)
      expect(line).toMatch(/projects|machines|your work/)
      expect(line).not.toMatch(/Warframes?/i)
      expect(prompt).toContain(line)
    }
    expect(pack.task_acks.some((line) => /necessary evil/i.test(line))).toBe(true)
  })

  it('keeps safety-relevant canned lines free of theatrical slips', () => {
    const pack = getPack()
    const safety = [
      pack.offline_notice,
      pack.loyalty_reply,
      pack.glitch_refuse,
      pack.gadget_refuse,
      OFFLINE_UNANSWERED_UNLINKED,
      OFFLINE_UNANSWERED_LINKED,
      ...pack.intents.filter((intent) => (SAFETY_INTENT_IDS as readonly string[]).includes(intent.id)).map((intent) => intent.reply),
      ...pack.greetings,
      ...pack.idle,
      ...pack.fallbacks
    ]
    for (const line of safety) {
      expect(hasTheatricalSlip(line)).toBe(false)
      expect(isClean(line)).toBe(true)
    }
  })

  it('does not treat a generic task ask as a completed canned ack while offline', () => {
    expect(matchPrecept('Can you take care of this mess on my desk?')).toBeNull()
    expect(matchPrecept('Please handle that backlog for me.')).toBeNull()
  })
})
