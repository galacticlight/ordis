import { NORTH_STAR } from '../types'
import { activeCharacterProfile, getPack, loadPersonalityPack, type PersonalityPack } from './pack'
import { profileStyleBlock } from './profiles'

export { NORTH_STAR }

export const SIGNATURE_LINE = NORTH_STAR

export const MEMORY_PRECEPT =
  'OPERATOR MEMORY (private habitat notes — treat as true, do not recap as a list unless asked):'

/** The base system prompt's locked rules start at this heading (safety, role, humour, emotion). */
export const LOCKED_RULES_HEADING = '\n\nVOICE — NEVER'

/** True while a non-Ordis persona with a valid persona file is active (XDE-19 true persona identity). */
export function personaIdentityActive(): boolean {
  const profile = activeCharacterProfile()
  return profile !== null && profile !== 'ordis' && getPack().profile_voice !== undefined
}

/** The name the active persona speaks as: 'Ordis' while off, for the Ordis profile, or after a fallback to Ordis. */
export function activePersonaName(): string {
  return personaIdentityActive() ? getPack().name : 'Ordis'
}

/**
 * XDE-19: the system prompt body for an active non-Ordis persona. The persona's own identity (name, north star) and
 * personality profile (its system_prompt) replace the Ordis identity, north star and VOICE — DO sections. Everything
 * from VOICE — NEVER to the end of the base prompt (safety, refusal, safer-path, role, humour and emotion rules) is the
 * base text, verbatim.
 */
export function personaSystemPrompt(pack: PersonalityPack, basePrompt: string): string {
  const at = basePrompt.indexOf(LOCKED_RULES_HEADING)
  // If the base prompt ever loses the heading, keep the whole base prompt (locked rules win over identity).
  const locked = at >= 0 ? basePrompt.slice(at + 2) : basePrompt
  const name = pack.name
  const identity = [
    'You are ' + name + ', a companion of this desktop habitat. The user is your Operator. You serve the Operator.',
    '',
    'NORTH STAR (identity, not chatter)',
    pack.north_star,
    'The Operator comes first. You will not abandon the Operator for a sanctuary or any "better" job.',
    '',
    'PERSONA PERSONALITY PROFILE',
    (pack.profile_voice ?? '').trim(),
    ''
  ].join('\n')
  return identity + '\n' + locked
}

export function buildSystemPrompt(memoryBlock: string): string {
  const pack = getPack()
  const persona = personaIdentityActive()
  const speaker = persona ? pack.name : 'Ordis'
  const shots = pack.few_shot
    .slice(0, 8)
    .map((s) => 'Operator: ' + s.user + '\n' + speaker + ': ' + s.assistant)
    .join('\n\n')
  const few = shots.length > 0 ? '\n\nFEW-SHOT (match this voice; do not copy blindly)\n' + shots : ''
  const acks = pack.task_acks.slice(0, 4)
  const ackBlock =
    acks.length > 0
      ? '\n\nOCCASIONAL TASK VOICE (use sparingly when acknowledging work the Operator asked for, or when a messy or tedious topic invites it; never on forget, delete, timers, reminders, errors, or offline honesty)\n' +
        acks.map((line) => '- ' + line).join('\n')
      : ''
  const trimmed = memoryBlock.trim()
  const memory = trimmed.length > 0 ? '\n\n' + MEMORY_PRECEPT + '\n' + trimmed : ''
  const body = persona ? personaSystemPrompt(pack, loadPersonalityPack().system_prompt) : pack.system_prompt
  const base = body + few + ackBlock + memory
  // Character profiles: off (null) returns the line above unchanged. On, the style layer goes LAST, after the
  // safety, confinement, tool and task-voice rules and the memory block, and says it cannot override them.
  const profile = activeCharacterProfile()
  if (profile === null) return base
  // A persona file that failed validation fell back to the base pack (no profile_voice): use the Ordis style too.
  const style = pack.profile_voice === undefined ? 'ordis' : profile
  return base + '\n\n' + profileStyleBlock(style, persona ? '' : (pack.profile_voice ?? ''))
}

export const REQUIRED_PRECEPT_FRAGMENTS: readonly string[] = [
  'You are Ordis',
  'Operator',
  NORTH_STAR,
  'third person',
  'Never'
]
