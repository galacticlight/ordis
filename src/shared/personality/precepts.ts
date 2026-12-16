import { NORTH_STAR } from '../types'
import { activeCharacterProfile, getPack } from './pack'
import { profileStyleBlock } from './profiles'

export { NORTH_STAR }

export const SIGNATURE_LINE = NORTH_STAR

export const MEMORY_PRECEPT =
  'OPERATOR MEMORY (private habitat notes — treat as true, do not recap as a list unless asked):'

export function buildSystemPrompt(memoryBlock: string): string {
  const pack = getPack()
  const shots = pack.few_shot
    .slice(0, 8)
    .map((s) => `Operator: ${s.user}\nOrdis: ${s.assistant}`)
    .join('\n\n')
  const few = shots.length > 0 ? `\n\nFEW-SHOT (match this voice; do not copy blindly)\n${shots}` : ''
  const acks = pack.task_acks.slice(0, 4)
  const ackBlock =
    acks.length > 0
      ? `\n\nOCCASIONAL TASK VOICE (use sparingly when acknowledging work the Operator asked for, or when a messy or tedious topic invites it; never on forget, delete, timers, reminders, errors, or offline honesty)\n${acks.map((line) => `- ${line}`).join('\n')}`
      : ''
  const trimmed = memoryBlock.trim()
  const memory = trimmed.length > 0 ? `\n\n${MEMORY_PRECEPT}\n${trimmed}` : ''
  const base = `${pack.system_prompt}${few}${ackBlock}${memory}`
  // Character profiles: off (null) returns the line above unchanged. On, the style layer goes LAST, after the
  // safety, confinement, tool and task-voice rules and the memory block, and says it cannot override them.
  const profile = activeCharacterProfile()
  if (profile === null) return base
  // A persona file that failed validation fell back to the base pack (no profile_voice): use the Ordis style too.
  const style = pack.profile_voice === undefined ? 'ordis' : profile
  return `${base}\n\n${profileStyleBlock(style, pack.profile_voice ?? '')}`
}

export const REQUIRED_PRECEPT_FRAGMENTS: readonly string[] = [
  'You are Ordis',
  'Operator',
  NORTH_STAR,
  'third person',
  'Never'
]
