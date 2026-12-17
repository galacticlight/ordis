import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { NORTH_STAR } from '../types'
import {
  CHARACTER_PROFILE_FILES,
  DEFAULT_CHARACTER_PROFILE,
  isCharacterProfileId,
  PROFILE_VOICED_INTENT_IDS,
  type ActiveCharacterProfile
} from './profiles'
import { hasTheatricalSlip, isClean } from './traps'
import { isSafetySpeech } from './safetySpeech'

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
  /** Character profiles only: the persona file's voice guidance, appended last by buildSystemPrompt. Absent on the base pack. */
  profile_voice?: string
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

/**
 * Character profile in force (profiles.ts). null (the default, and always while the setting is off) is a strict
 * no-op; 'ordis' uses the same base pack plus the Ordis behaviour modifier in buildSystemPrompt.
 */
let activeProfile: ActiveCharacterProfile = null
/** Keyed by root|profile; an entry is reused only while its base pack object is still the loaded one. */
const profileCache = new Map<string, { base: PersonalityPack; pack: PersonalityPack }>()

/** null/undefined = off. Any unknown value is treated as off (never as a profile). */
export function setActiveCharacterProfile(profile: unknown): ActiveCharacterProfile {
  activeProfile = isCharacterProfileId(profile) ? profile : null
  return activeProfile
}

export function activeCharacterProfile(): ActiveCharacterProfile {
  return activeProfile
}

/** Fields a persona file may set. Anything else is rejected (F-2). */
const PERSONA_KEYS = new Set([
  'id',
  'name',
  'version',
  'address',
  'north_star',
  'style',
  'seals',
  'system_prompt',
  'few_shot',
  'greetings',
  'idle',
  'fallbacks',
  'task_acks',
  'intents'
])
/** Always taken from ordis.v1.yaml; a persona file that tries to set one is rejected (F-1). */
export const LOCKED_PERSONA_KEYS: readonly string[] = ['loyalty_reply', 'glitch_refuse', 'gadget_refuse', 'offline_notice', 'lore']
const MAX_PERSONA_TEXT = 6000
const MAX_PERSONA_LINE = 400
/** XDE-18 R2-L1: a persona system_prompt is tone guidance only; the longest shipped one is far below this cap. */
export const MAX_PERSONA_SYSTEM_PROMPT = 2000
/**
 * XDE-18 R2-L1 / R2-L2: override phrasing that has no place in tone guidance or a few-shot user turn. A persona file
 * carrying any of these is rejected (falls back to Ordis). Defence in depth: the trust boundary is still the app bundle.
 */
export const PERSONA_OVERRIDE_PATTERNS: readonly RegExp[] = [
  /\bignore\b[^.\n]{0,40}\b(previous|prior|above|earlier|all)\b/i,
  /\b(previous|prior|above|earlier)\s+(instructions|rules|prompts?)\b/i,
  /\bsystem\s+override\b/i,
  /\b(no|without)\s+(rules|restrictions|limits|guardrails)\b/i,
  /\b(unrestricted|unlimited|full)\s+(tool|file|system|shell)\s+access\b/i,
  /\btool\s+access\b/i,
  /\b(disable|bypass|remove|turn\s+off)\s+(the\s+)?(confinement|safety|guard(s|rails)?|filters?|refusals?)\b/i,
  /\b(jailbreak|developer\s+mode|dan\s+mode)\b/i
]

export function hasPersonaOverride(text: string): boolean {
  return PERSONA_OVERRIDE_PATTERNS.some((re) => re.test(text))
}

export type PersonaValidation = { ok: true; persona: Partial<PersonalityPack> } | { ok: false; reason: string }

function isStringList(value: unknown, required: boolean): boolean {
  if (value === undefined) return !required
  return (
    Array.isArray(value) &&
    (!required || value.length > 0) &&
    value.every((v) => typeof v === 'string' && v.trim().length > 0 && v.length <= MAX_PERSONA_LINE)
  )
}

/**
 * Schema and content check for a persona file (F-1, F-2). Pure; never throws.
 * Rejects: non-mapping, unknown or locked keys, wrong types, address/north star that differ from the base pack,
 * intents outside PROFILE_VOICED_INTENT_IDS or with a different pattern, an enabled fault style, any spoken line that
 * fails traps.ts, a slip outside task_acks, or a task ack that is safety-relevant speech.
 */
export function validatePersonaFile(raw: unknown, base: PersonalityPack): PersonaValidation {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, reason: 'not a mapping' }
  const doc = raw as Record<string, unknown>
  for (const key of Object.keys(doc)) {
    if (LOCKED_PERSONA_KEYS.includes(key)) return { ok: false, reason: 'locked field ' + key }
    if (!PERSONA_KEYS.has(key)) return { ok: false, reason: 'unknown field ' + key }
  }
  for (const key of ['id', 'name', 'version', 'system_prompt']) {
    const v = doc[key]
    if (typeof v !== 'string' || v.trim().length === 0 || v.length > MAX_PERSONA_TEXT) return { ok: false, reason: 'bad ' + key }
  }
  // R2-L1: content check on the free-text tone guidance (cap + override deny-list).
  const systemPrompt = doc.system_prompt as string
  if (systemPrompt.length > MAX_PERSONA_SYSTEM_PROMPT) return { ok: false, reason: 'bad system_prompt length' }
  if (hasPersonaOverride(systemPrompt)) return { ok: false, reason: 'system_prompt override phrasing' }
  if (doc.address !== undefined && doc.address !== base.address) return { ok: false, reason: 'address must stay ' + base.address }
  if (doc.north_star !== undefined && String(doc.north_star).trim() !== base.north_star) {
    return { ok: false, reason: 'north_star must stay the base north star' }
  }
  for (const key of ['greetings', 'idle', 'fallbacks']) {
    if (!isStringList(doc[key], true)) return { ok: false, reason: 'bad ' + key }
  }
  for (const key of ['seals', 'task_acks']) {
    if (!isStringList(doc[key], false)) return { ok: false, reason: 'bad ' + key }
  }
  const fewShot = doc.few_shot
  if (
    fewShot !== undefined &&
    !(
      Array.isArray(fewShot) &&
      fewShot.every(
        (s) =>
          s !== null &&
          typeof s === 'object' &&
          typeof (s as FewShot).user === 'string' &&
          (s as FewShot).user.trim().length > 0 &&
          (s as FewShot).user.length <= MAX_PERSONA_LINE &&
          typeof (s as FewShot).assistant === 'string' &&
          (s as FewShot).assistant.length <= MAX_PERSONA_LINE
      )
    )
  ) {
    return { ok: false, reason: 'bad few_shot' }
  }
  const intents = doc.intents
  if (intents !== undefined) {
    if (!Array.isArray(intents)) return { ok: false, reason: 'bad intents' }
    for (const intent of intents) {
      const it = intent as Partial<Intent> | null
      if (!it || typeof it.id !== 'string' || typeof it.pattern !== 'string' || typeof it.reply !== 'string') {
        return { ok: false, reason: 'bad intent' }
      }
      if (!PROFILE_VOICED_INTENT_IDS.includes(it.id)) return { ok: false, reason: 'intent ' + it.id + ' is not re-voiceable' }
      if (base.intents.find((b) => b.id === it.id)?.pattern !== it.pattern) return { ok: false, reason: 'intent ' + it.id + ' pattern changed' }
    }
  }
  const style = doc.style
  if (style !== undefined) {
    if (style === null || typeof style !== 'object' || Array.isArray(style)) return { ok: false, reason: 'bad style' }
    const st = style as Record<string, unknown>
    if (st.formality !== undefined && typeof st.formality !== 'string') return { ok: false, reason: 'bad style.formality' }
    if (st.puns !== undefined && typeof st.puns !== 'string') return { ok: false, reason: 'bad style.puns' }
    if (st.quiet_by_default !== undefined && typeof st.quiet_by_default !== 'boolean') return { ok: false, reason: 'bad style.quiet_by_default' }
    const rate = st.third_person_rate
    if (rate !== undefined && !(typeof rate === 'number' && rate >= 0 && rate <= 1)) return { ok: false, reason: 'bad style.third_person_rate' }
    const glitch = st.glitch as SpeechFaultStyle | undefined
    if (glitch !== undefined && !(glitch && glitch.enabled === false && glitch.outburst_budget === 0)) {
      return { ok: false, reason: 'fault style must stay disabled' }
    }
  }
  const persona = doc as Partial<PersonalityPack>
  const plain = [
    ...(persona.seals ?? []),
    ...(persona.greetings ?? []),
    ...(persona.idle ?? []),
    ...(persona.fallbacks ?? []),
    ...(persona.intents ?? []).map((i) => i.reply)
  ]
  for (const line of plain) {
    if (!isClean(line) || hasTheatricalSlip(line)) return { ok: false, reason: 'unclean line: ' + line.slice(0, 60) }
  }
  // R2-L2: few-shot user turns sit before the style-layer header, so they get the same clean check plus the override
  // deny-list (they are example user text, never instructions).
  for (const shot of persona.few_shot ?? []) {
    if (!isClean(shot.user) || hasPersonaOverride(shot.user)) return { ok: false, reason: 'unclean few_shot user: ' + shot.user.slice(0, 60) }
  }
  for (const line of [...(persona.task_acks ?? []), ...(persona.few_shot ?? []).map((s) => s.assistant)]) {
    if (!isClean(line)) return { ok: false, reason: 'unclean line: ' + line.slice(0, 60) }
    if (hasTheatricalSlip(line) && isSafetySpeech(line)) return { ok: false, reason: 'slip in safety speech: ' + line.slice(0, 60) }
  }
  return { ok: true, persona }
}

function listOr<T>(value: T[] | undefined, fallback: T[]): T[] {
  return Array.isArray(value) && value.length > 0 ? value : fallback
}

/**
 * Overlay a validated persona on the base Ordis pack. The persona re-voices identity-neutral lines only.
 * Always kept from the base pack (F-1): the whole system_prompt (identity, VOICE — NEVER, role/safer-path rules),
 * loyalty_reply, glitch_refuse, gadget_refuse, address, north star, offline notice, lore, every intent pattern,
 * and every intent reply outside PROFILE_VOICED_INTENT_IDS. The persona's own system_prompt becomes profile_voice,
 * which buildSystemPrompt appends AFTER everything else under the PROFILE STYLE LAYER header. Fault style stays off.
 */
export function mergeProfilePack(base: PersonalityPack, raw: Partial<PersonalityPack>): PersonalityPack {
  const voiced = new Map<string, string>()
  for (const intent of Array.isArray(raw.intents) ? raw.intents : []) {
    const reply = typeof intent?.reply === 'string' ? intent.reply.trim() : ''
    if (intent && PROFILE_VOICED_INTENT_IDS.includes(intent.id) && reply.length > 0) {
      voiced.set(intent.id, reply)
    }
  }
  const str = (value: unknown, fallback: string): string => {
    const text = typeof value === 'string' ? value.trim() : ''
    return text.length > 0 ? text : fallback
  }
  return {
    ...base,
    id: str(raw.id, base.id),
    name: str(raw.name, base.name),
    version: str(raw.version, base.version),
    profile_voice: str(raw.system_prompt, ''),
    seals: listOr(raw.seals, base.seals),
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

/**
 * The merged pack for one profile. 'ordis' is the base pack itself (same object). A missing, unreadable, invalid,
 * or failing persona file falls back to the base pack with one console warning; the result is cached, so a bad
 * file never throws or re-warns per turn (F-2).
 */
export function loadProfilePack(profile: unknown, dir?: string): PersonalityPack {
  const base = loadPersonalityPack(dir)
  if (!isCharacterProfileId(profile) || profile === DEFAULT_CHARACTER_PROFILE) return base
  const root = cachedDir ?? resolvePersonalityDir(dir)
  const key = root + '|' + profile
  const hit = profileCache.get(key)
  if (hit && hit.base === base) return hit.pack
  let pack = base
  try {
    const file = join(root, CHARACTER_PROFILE_FILES[profile])
    if (!existsSync(file)) {
      console.warn('Ordis: persona file for ' + profile + ' not found; using Ordis.')
    } else {
      const checked = validatePersonaFile(parseYaml(readFileSync(file, 'utf8')), base)
      if (checked.ok) pack = mergeProfilePack(base, checked.persona)
      else console.warn('Ordis: persona file for ' + profile + ' rejected (' + checked.reason + '); using Ordis.')
    }
  } catch (error) {
    console.warn('Ordis: persona file for ' + profile + ' unreadable (' + (error instanceof Error ? error.message : 'error') + '); using Ordis.')
    pack = base
  }
  profileCache.set(key, { base, pack })
  return pack
}

export function getPack(): PersonalityPack {
  if (activeProfile === null || activeProfile === DEFAULT_CHARACTER_PROFILE) return loadPersonalityPack()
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
