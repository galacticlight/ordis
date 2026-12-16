import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { NORTH_STAR } from '../types'
import {
  CHARACTER_PROFILE_FILES,
  DEFAULT_CHARACTER_PROFILE,
  PROFILE_VOICED_INTENT_IDS,
  parseCharacterProfile,
  type CharacterProfileId
} from './profiles'

export interface FewShot {
  user: string
  assistant: string
}

export interface Intent {
  id: string
  pattern: string
  reply: string
}

export interface LoreFact {
  id: string
  tags: string[]
  unprompted: boolean
  text: string
}

export interface SpeechFaultStyle {
  enabled: boolean
  outburst_budget: number
}

export interface PersonalityStyle {
  formality: string
  third_person_rate: number
  puns: string
  quiet_by_default: boolean
  glitch: SpeechFaultStyle
}

export interface PersonalityPack {
  id: string
  name: string
  version: string
  address: string
  north_star: string
  style: PersonalityStyle
  seals: string[]
  loyalty_reply: string
  glitch_refuse: string
  gadget_refuse: string
  system_prompt: string
  few_shot: FewShot[]
  greetings: string[]
  idle: string[]
  fallbacks: string[]
  /** Occasional theatrical task acknowledgements for the system prompt. Not used as offline routing. */
  task_acks: string[]
  intents: Intent[]
  offline_notice: string
  lore: LoreFact[]
}

let cached: PersonalityPack | null = null
let cachedDir: string | null = null

export function personalityCandidates(explicit?: string): string[] {
  const extra = explicit ? [explicit] : []
  const env = process.env.ORDIS_PERSONALITY_DIR
  const cwd = join(process.cwd(), 'personality')
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
  const packaged = resourcesPath ? join(resourcesPath, 'personality') : ''
  return [...extra, ...(env ? [env] : []), packaged, cwd].filter(
    (d, i, all) => d.length > 0 && all.indexOf(d) === i
  )
}

export function resolvePersonalityDir(explicit?: string): string {
  for (const dir of personalityCandidates(explicit)) {
    if (existsSync(join(dir, 'ordis.v1.yaml'))) {
      return dir
    }
  }
  throw new Error('Ordis personality pack not found (personality/ordis.v1.yaml)')
}

export function loadPersonalityPack(dir?: string): PersonalityPack {
  const root = resolvePersonalityDir(dir)
  if (cached && cachedDir === root) {
    return cached
  }
  const yamlText = readFileSync(join(root, 'ordis.v1.yaml'), 'utf8')
  const raw = parseYaml(yamlText) as PersonalityPack
  const loreFile = join(root, 'lore.facts.json')
  const lore = existsSync(loreFile)
    ? ((JSON.parse(readFileSync(loreFile, 'utf8')) as { facts: LoreFact[] }).facts ?? [])
    : []
  const pack: PersonalityPack = {
    ...raw,
    north_star: String(raw.north_star ?? NORTH_STAR).trim() || NORTH_STAR,
    loyalty_reply: String(raw.loyalty_reply ?? '').trim(),
    glitch_refuse: String(raw.glitch_refuse ?? '').trim(),
    gadget_refuse: String(raw.gadget_refuse ?? '').trim(),
    system_prompt: String(raw.system_prompt ?? '').trim(),
    offline_notice: String(raw.offline_notice ?? '').trim(),
    few_shot: raw.few_shot ?? [],
    greetings: raw.greetings ?? [],
    idle: raw.idle ?? [],
    fallbacks: raw.fallbacks ?? [],
    task_acks: raw.task_acks ?? [],
    intents: raw.intents ?? [],
    seals: raw.seals ?? [],
    style: {
      formality: raw.style?.formality ?? 'warm',
      third_person_rate: raw.style?.third_person_rate ?? 0.3,
      puns: raw.style?.puns ?? 'rare',
      quiet_by_default: raw.style?.quiet_by_default ?? true,
      glitch: {
        enabled: false,
        outburst_budget: 0
      }
    },
    lore
  }
  cached = pack
  cachedDir = root
  return pack
}

export function resetPersonalityCache(): void {
  cached = null
  cachedDir = null
  profileCache.clear()
}

/** Character profile in force (profiles.ts). 'ordis' (the default, and always while the setting is off) is a no-op. */
let activeProfile: CharacterProfileId = DEFAULT_CHARACTER_PROFILE
const profileCache = new Map<string, PersonalityPack>()

export function setActiveCharacterProfile(profile: unknown): CharacterProfileId {
  activeProfile = parseCharacterProfile(profile)
  return activeProfile
}

export function activeCharacterProfile(): CharacterProfileId {
  return activeProfile
}

function nonEmpty(value: unknown, fallback: string): string {
  const text = String(value ?? '').trim()
  return text.length > 0 ? text : fallback
}

function listOr<T>(value: T[] | undefined, fallback: T[]): T[] {
  return Array.isArray(value) && value.length > 0 ? value : fallback
}

/**
 * Overlay a profile persona on the base Ordis pack. The profile re-voices identity-neutral lines only.
 * Kept from the base pack, always: address, north star, offline notice, lore, every intent pattern, and every
 * intent reply outside PROFILE_VOICED_INTENT_IDS (forget, timers, reminders, mute, help, ...). Fault style
 * stays disabled. The result still runs through the same traps.ts / safetySpeech.ts guards at runtime.
 */
export function mergeProfilePack(base: PersonalityPack, raw: Partial<PersonalityPack>): PersonalityPack {
  const voiced = new Map<string, string>()
  for (const intent of raw.intents ?? []) {
    const reply = String(intent?.reply ?? '').trim()
    if (intent && PROFILE_VOICED_INTENT_IDS.includes(intent.id) && reply.length > 0) {
      voiced.set(intent.id, reply)
    }
  }
  return {
    ...base,
    id: nonEmpty(raw.id, base.id),
    name: nonEmpty(raw.name, base.name),
    version: nonEmpty(raw.version, base.version),
    seals: listOr(raw.seals, base.seals),
    loyalty_reply: nonEmpty(raw.loyalty_reply, base.loyalty_reply),
    glitch_refuse: nonEmpty(raw.glitch_refuse, base.glitch_refuse),
    gadget_refuse: nonEmpty(raw.gadget_refuse, base.gadget_refuse),
    system_prompt: nonEmpty(raw.system_prompt, base.system_prompt),
    few_shot: listOr(raw.few_shot, base.few_shot),
    greetings: listOr(raw.greetings, base.greetings),
    idle: listOr(raw.idle, base.idle),
    fallbacks: listOr(raw.fallbacks, base.fallbacks),
    task_acks: listOr(raw.task_acks, base.task_acks),
    intents: base.intents.map((intent) => {
      const reply = voiced.get(intent.id)
      return reply === undefined ? intent : { ...intent, reply }
    }),
    style: {
      formality: raw.style?.formality ?? base.style.formality,
      third_person_rate: raw.style?.third_person_rate ?? base.style.third_person_rate,
      puns: raw.style?.puns ?? base.style.puns,
      quiet_by_default: raw.style?.quiet_by_default ?? base.style.quiet_by_default,
      glitch: { enabled: false, outburst_budget: 0 }
    }
  }
}

/** The merged pack for one profile. 'ordis' is the base pack itself (same object). A missing file falls back to it. */
export function loadProfilePack(profile: unknown, dir?: string): PersonalityPack {
  const base = loadPersonalityPack(dir)
  const id = parseCharacterProfile(profile)
  if (id === DEFAULT_CHARACTER_PROFILE) return base
  const root = cachedDir ?? resolvePersonalityDir(dir)
  const key = root + '|' + id
  const hit = profileCache.get(key)
  if (hit) return hit
  const file = join(root, CHARACTER_PROFILE_FILES[id])
  if (!existsSync(file)) return base
  const raw = (parseYaml(readFileSync(file, 'utf8')) ?? {}) as Partial<PersonalityPack>
  const pack = mergeProfilePack(base, raw)
  profileCache.set(key, pack)
  return pack
}

export function getPack(): PersonalityPack {
  if (activeProfile === DEFAULT_CHARACTER_PROFILE) return loadPersonalityPack()
  return loadProfilePack(activeProfile)
}

/** Spoken lines that must stay clean. Does not include the system prompt body. */
export function spokenFixtureLines(pack: PersonalityPack = getPack()): string[] {
  return [
    pack.north_star,
    pack.loyalty_reply,
    pack.glitch_refuse,
    pack.gadget_refuse,
    pack.offline_notice,
    ...pack.seals,
    ...pack.greetings,
    ...pack.idle,
    ...pack.fallbacks,
    ...pack.task_acks,
    ...pack.few_shot.map((s) => s.assistant),
    ...pack.intents.map((i) => i.reply),
    ...pack.lore.map((l) => l.text)
  ]
}
