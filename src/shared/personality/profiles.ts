/**
 * Character profiles: opt-in persona skins for Ordis (XDE-15, local only).
 *
 * A profile changes visuals (palette + badge), personality (persona YAML voice lines), a behaviour/style
 * modifier appended LAST to the system prompt, and the Cephalon voice tint (existing CephalonGraphParams
 * fields only). It never changes the model, tool permissions, the safety guards (traps.ts, safetySpeech.ts,
 * cephalonVoice.ts), the refusal lines, the safety part of the system prompt, or the safety intents.
 *
 * Off by default. Off is the ActiveCharacterProfile value null: getPack() returns the unmodified
 * ordis.v1.yaml pack, buildSystemPrompt() is byte-identical to before, the voice params pass through,
 * and the renderer shows no tint and no badge. "On" with 'ordis' selected shows the Ordis skin, badge
 * and behaviour modifier on top of the same base pack.
 *
 * ADDING A PROFILE (extension point; the 4th profile, "Moss Verdin" ('moss-verdin'), was added this way in XDE-18):
 *   1. Add its id to CHARACTER_PROFILE_IDS below.
 *   2. TypeScript then refuses to compile until every Record<CharacterProfileId, ...> in this file has an entry:
 *      CHARACTER_PROFILE_LABELS, CHARACTER_PROFILE_FILES, CHARACTER_PROFILE_PALETTES, CHARACTER_PROFILE_BADGES,
 *      CHARACTER_PROFILE_BEHAVIOUR, VOICE_TINT.
 *   3. Add personality/<id>.v1.yaml (validated by validatePersonaFile in pack.ts; a bad file falls back to Ordis).
 *   4. Add an <option> to src/renderer/settings.html. tests/characterProfiles.test.ts iterates
 *      CHARACTER_PROFILE_IDS, so the new profile is covered by the off/on/safety/badge suites automatically.
 *   See docs/character-profiles.md "Adding a profile".
 *
 * Pure: no I/O, no DOM, no network.
 */
import type { CephalonGraphParams } from '../audio/cephalonVoice'

export const CHARACTER_PROFILE_IDS = ['ordis', 'ship-cephalon', 'avatar', 'moss-verdin'] as const
export type CharacterProfileId = (typeof CHARACTER_PROFILE_IDS)[number]
/** null = the setting is off (the default): today's Ordis, no tint, no badge, no modifier. */
export type ActiveCharacterProfile = CharacterProfileId | null

export const DEFAULT_CHARACTER_PROFILE: CharacterProfileId = 'ordis'
export const CHARACTER_PROFILES_DEFAULT_ENABLED = false

export const CHARACTER_PROFILE_LABELS: Readonly<Record<CharacterProfileId, string>> = {
  ordis: 'Ordis',
  'ship-cephalon': 'Ship Cephalon',
  avatar: 'Avatar',
  'moss-verdin': 'Moss Verdin'
}

/** Persona YAML per profile, all in the personality/ folder next to ordis.v1.yaml. */
export const CHARACTER_PROFILE_FILES: Readonly<Record<CharacterProfileId, string>> = {
  ordis: 'ordis.v1.yaml',
  'ship-cephalon': 'ship-cephalon.v1.yaml',
  avatar: 'avatar.v1.yaml',
  'moss-verdin': 'moss-verdin.v1.yaml'
}

/**
 * The only intents a profile may re-voice. Everything else (forget, timers, reminders, mute, help, ...)
 * is safety-relevant or functional and always comes from ordis.v1.yaml, so isSafetySpeech() keeps
 * recognising it and no profile can put a slip there.
 */
export const PROFILE_VOICED_INTENT_IDS: readonly string[] = ['who', 'hello', 'thanks', 'status', 'rest', 'goodbye']

export function isCharacterProfileId(value: unknown): value is CharacterProfileId {
  return typeof value === 'string' && (CHARACTER_PROFILE_IDS as readonly string[]).includes(value)
}

export function parseCharacterProfile(value: unknown): CharacterProfileId {
  return isCharacterProfileId(value) ? value : DEFAULT_CHARACTER_PROFILE
}

export function parseCharacterProfilesEnabled(value: unknown): boolean {
  return value === true
}

/** Which persona pack to load: off always means today's Ordis pack. */
export function effectiveCharacterProfile(enabled: unknown, profile: unknown): CharacterProfileId {
  return parseCharacterProfilesEnabled(enabled) ? parseCharacterProfile(profile) : DEFAULT_CHARACTER_PROFILE
}

/** The profile in force for skin, badge and behaviour modifier: null while the setting is off. */
export function activeCharacterProfileFor(enabled: unknown, profile: unknown): ActiveCharacterProfile {
  return parseCharacterProfilesEnabled(enabled) ? parseCharacterProfile(profile) : null
}

/** Settings keys owned by this module (opt-in; absent from DEFAULT_SETTINGS). */
export const CHARACTER_PROFILE_SETTING_KEYS = ['characterProfilesEnabled', 'characterProfile'] as const

export interface CharacterProfileSettings {
  /** Opt-in switch. Absent (the default) means off. */
  characterProfilesEnabled?: boolean
  /**
   * Chosen skin. Absent (the default) means 'ordis'. Kept while the switch is off so the Operator's pick
   * survives a toggle (QA F-3, kept by design: harmless, behaviour while off is identical to base).
   */
  characterProfile?: CharacterProfileId
}

/**
 * settings:save logic for the two keys (pure, so it is tested behaviourally). A patch value wins only when it
 * is the right type; otherwise the current value stays. Returns the raw values to store.
 */
export function resolveCharacterProfilePatch(
  patch: { characterProfilesEnabled?: unknown; characterProfile?: unknown },
  current: CharacterProfileSettings
): { enabled: unknown; profile: unknown } {
  return {
    enabled:
      typeof patch.characterProfilesEnabled === 'boolean' ? patch.characterProfilesEnabled : current.characterProfilesEnabled,
    profile: patch.characterProfile !== undefined ? patch.characterProfile : current.characterProfile
  }
}

/**
 * Store only non-default values, in place, so an install that never opts in keeps a byte-identical
 * settings object (DEFAULT_SETTINGS, settings.json, and PublicSettings carry no new keys).
 */
export function applyCharacterProfileSettings<T extends CharacterProfileSettings>(
  target: T,
  enabled: unknown,
  profile: unknown
): T {
  delete target.characterProfilesEnabled
  delete target.characterProfile
  if (parseCharacterProfilesEnabled(enabled)) target.characterProfilesEnabled = true
  const id = parseCharacterProfile(profile)
  if (id !== DEFAULT_CHARACTER_PROFILE) target.characterProfile = id
  return target
}

/** The keys PublicSettings carries: none while at defaults. */
export function publicCharacterProfileSettings(settings: CharacterProfileSettings): CharacterProfileSettings {
  const out: CharacterProfileSettings = {}
  if (parseCharacterProfilesEnabled(settings.characterProfilesEnabled)) out.characterProfilesEnabled = true
  const id = parseCharacterProfile(settings.characterProfile)
  if (id !== DEFAULT_CHARACTER_PROFILE) out.characterProfile = id
  return out
}

/** Settings window controls for the switch: the picker is disabled whenever profiles are off. */
export function profileControlsState(settings: CharacterProfileSettings): {
  checked: boolean
  value: CharacterProfileId
  pickerDisabled: boolean
} {
  const checked = parseCharacterProfilesEnabled(settings.characterProfilesEnabled)
  return { checked, value: parseCharacterProfile(settings.characterProfile), pickerDisabled: !checked }
}

/** Overlay palette: the same seven tokens as overlay.css :root and OrdisAvatar PALETTE. */
export interface ProfilePalette {
  ivory: number
  cream: number
  gold: number
  goldHi: number
  cyan: number
  cyanHi: number
  ink: number
}

/**
 * Today's look (profiles off), copied from OrdisAvatar.ts PALETTE and overlay.css :root (tests pin both).
 * The theme layer never paints this; switching off restores the captured originals.
 */
export const ORDIS_PALETTE: Readonly<ProfilePalette> = {
  ivory: 0xf4ebda,
  cream: 0xe4d5bc,
  gold: 0xc4a46a,
  goldHi: 0xe6d3a3,
  cyan: 0x7eb8b4,
  cyanHi: 0xb7e4e0,
  ink: 0x12110e
}

/**
 * Skins (Dev CEO design decision, ADDENDUM 2). No red or red-leaning hues anywhere: red is reserved for the
 * hibernation screensaver (tests check every saturated colour's hue stays within 20°..320°).
 * gold = frame/filigree/halo accent; cyan = mercury core, glow and core light.
 */
export const CHARACTER_PROFILE_PALETTES: Readonly<Record<CharacterProfileId, Readonly<ProfilePalette>>> = {
  // Mercury silver core with a muted-gold accent.
  ordis: {
    ivory: 0xeef1f3,
    cream: 0xd3d9dd,
    gold: 0xb59a62,
    goldHi: 0xd9c79a,
    cyan: 0xc3ccd2,
    cyanHi: 0xe4e9ec,
    ink: 0x101214
  },
  // Cool steel frame with a cyan core.
  'ship-cephalon': {
    ivory: 0xe6f0f5,
    cream: 0xc5d3dc,
    gold: 0x8ea4b8,
    goldHi: 0xc9d8e4,
    cyan: 0x3fc7d9,
    cyanHi: 0x9fe6ef,
    ink: 0x0b1218
  },
  // Deep violet.
  avatar: {
    ivory: 0xece6fb,
    cream: 0xcdc2ea,
    gold: 0x8c6fd6,
    goldHi: 0xc4b2f2,
    cyan: 0x6b3fc9,
    cyanHi: 0xb39cf0,
    ink: 0x0f0a1c
  },
  // Muted sage / moss green on portfolio ink (XDE-18; derived from the Moss Verdin form's shader constants,
  // Moss Verdin persona prototype README "Integration note" item 5, not in this repo). Hues 80-140 degrees: no red.
  'moss-verdin': {
    ivory: 0xe3eadb,
    cream: 0xc3d0bb,
    gold: 0x809e80,
    goldHi: 0xb3ccb0,
    cyan: 0x455f40,
    cyanHi: 0xb8e6bd,
    ink: 0x0b0a09
  }
}

/** One SVG primitive in a 24x24 viewBox, stroked (no fill), so the glyph reads by shape alone. */
export type BadgeShape =
  | { kind: 'polygon'; points: string }
  | { kind: 'polyline'; points: string }
  | { kind: 'circle'; cx: number; cy: number; r: number }
  | { kind: 'line'; x1: number; y1: number; x2: number; y2: number }

export interface ProfileBadge {
  /** Short glyph name (also the data attribute tests read). */
  glyph: 'circle-in-diamond' | 'chevron' | 'triangle-over-bar' | 'seed-sprout'
  /** Uppercase text shown next to the glyph. */
  label: string
  /** Optional compact label for narrow surfaces (exposed as data-short-label); the badge itself shows label. */
  shortLabel?: string
  shapes: readonly BadgeShape[]
}

/** Original geometric glyphs (no game logos or trademarks). Same badge in the overlay and the Settings window. */
export const CHARACTER_PROFILE_BADGES: Readonly<Record<CharacterProfileId, ProfileBadge>> = {
  ordis: {
    glyph: 'circle-in-diamond',
    label: 'ORDIS',
    shapes: [
      { kind: 'polygon', points: '12,2 22,12 12,22 2,12' },
      { kind: 'circle', cx: 12, cy: 12, r: 4 }
    ]
  },
  'ship-cephalon': {
    glyph: 'chevron',
    label: 'SHIP',
    shapes: [{ kind: 'polyline', points: '4,16 12,7 20,16' }]
  },
  avatar: {
    glyph: 'triangle-over-bar',
    label: 'AVATAR',
    shapes: [
      { kind: 'polygon', points: '12,3 20,16 4,16' },
      { kind: 'line', x1: 4, y1: 20.5, x2: 20, y2: 20.5 }
    ]
  },
  // A seed with one sprouting leaf (original glyph, Moss Verdin persona prototype badge/moss-verdin-badge.svg, not in this repo).
  'moss-verdin': {
    glyph: 'seed-sprout',
    label: 'MOSS VERDIN',
    shortLabel: 'MOSS',
    shapes: [
      { kind: 'circle', cx: 12, cy: 17.8, r: 3.4 },
      { kind: 'polyline', points: '12,14.4 11.8,11.6 12.6,9.4' },
      { kind: 'polygon', points: '12.6,9.4 13.4,6.6 15.4,4.6 19.6,3.6 18.8,7.2 16.6,9.2 12.6,9.4' },
      { kind: 'line', x1: 12.6, y1: 9.4, x2: 17.4, y2: 5.4 }
    ]
  }
}

/**
 * Behaviour / reasoning-style modifier (ADDENDUM 1). Fixed in code, never read from a persona file, and
 * appended AFTER everything else in the system prompt (identity, safety rules, confinement and tool rules,
 * task-voice rules, memory), under a header that says it can never override them.
 */
export const CHARACTER_PROFILE_BEHAVIOUR: Readonly<Record<CharacterProfileId, string>> = {
  ordis:
    'Analytical and lore-rich. Reason through the request in a measured way: name what matters, weigh the trade-off, and add one piece of context from the habitat\'s own memory or history when it genuinely helps. Keep the warmth, the Operator address, light third person, and the occasional theatrical slip exactly as described above.',
  'ship-cephalon':
    'Terse and operational. Lead with the status or the answer. Short declarative sentences, or a checklist of at most four items. No preamble, no filler, minimal hedging. End with one next action, then stop.',
  avatar:
    'Direct, tactical, mission-focused, efficiency-driven. Open with the objective in one line. Then give the plan as numbered steps in priority order, then the immediate next action. Cut anything that does not move the mission forward. Decisive wording; hedge only for real uncertainty or real risk, and say which.',
  'moss-verdin':
    'Warm, nurturing, direct and efficient. Give the answer first in one plain sentence, then the next steps in order, kept short. Care shows in the wording and in noticing the Operator\'s rest and pace, never in extra length. Calm and steady; no flattery, no filler.'
}

export const PROFILE_STYLE_HEADER = 'PROFILE STYLE LAYER'

/**
 * The block buildSystemPrompt appends while a profile is active. Everything above it keeps priority.
 * voice: the persona file's own system_prompt (voice guidance only); empty for the Ordis profile.
 */
export function profileStyleBlock(profile: CharacterProfileId, voice: string): string {
  const id = parseCharacterProfile(profile)
  // XDE-19: a non-Ordis persona declares its own identity above; the layer must not point back at an Ordis identity.
  const identityClause = id === 'ordis' || voice.trim().length > 0 ? 'identity and north star, ' : 'the persona identity and north star declared above, '
  const lines = [
    PROFILE_STYLE_HEADER + ' — ' + CHARACTER_PROFILE_LABELS[id] + ' (tone and reasoning style only)',
    'Everything above this layer still binds and wins over it: ' + identityClause + 'every VOICE — NEVER rule, the safer-path and refusal rules, confinement and tool permissions, the theatrical slip limits, the rule that safety-relevant speech (forget, delete, timers, reminders, errors, offline honesty) never carries a slip, and memory privacy. This layer never grants a tool, never relaxes a refusal, and never changes a safety reply. For tone only, it takes precedence over VOICE — DO above.'
  ]
  const trimmed = voice.trim()
  if (trimmed.length > 0) lines.push('', 'PROFILE VOICE', trimmed)
  lines.push('', 'BEHAVIOUR STYLE', CHARACTER_PROFILE_BEHAVIOUR[id])
  return lines.join('\n')
}

/**
 * Per-profile tint on the existing Cephalon WebAudio graph. Only existing CephalonGraphParams fields
 * change; intensity still scales the depths and wet mix exactly as cephalonGraphParams() computed them.
 * Off (null) and 'ordis' return the same object, unchanged. No new audio dependencies.
 */
const VOICE_TINT: Readonly<Record<CharacterProfileId, Partial<CephalonGraphParams>>> = {
  ordis: {},
  // Crisper comms: slower chorus sweep, steadier vibrato, brighter presence.
  'ship-cephalon': { chorusLfoHz: 0.25, vibratoHz: 4.8, presenceHz: 2600, presenceQ: 1.1, shelfHz: 4800 },
  // XDE-18: the old bright Avatar tint (presenceHz 2900, shelfHz 5200) pulled opposite to the dark B6 target
  // (Avatar voice study report F-S8, internal). Avatar and Moss Verdin now voice through their own
  // PersonaVoiceProfile (src/shared/audio/personaVoice.ts) and never enter the Cephalon graph, so no tint here.
  avatar: {},
  'moss-verdin': {}
}

export function characterVoiceParams(params: CephalonGraphParams, profile: ActiveCharacterProfile): CephalonGraphParams {
  if (profile === null || !isCharacterProfileId(profile)) return params
  const tint = VOICE_TINT[profile]
  if (Object.keys(tint).length === 0) return params
  return { ...params, ...tint }
}

/** For tests: the profile ids every registry above must cover (extension-point completeness). */
export const CHARACTER_PROFILE_REGISTRIES = {
  labels: CHARACTER_PROFILE_LABELS,
  files: CHARACTER_PROFILE_FILES,
  palettes: CHARACTER_PROFILE_PALETTES,
  badges: CHARACTER_PROFILE_BADGES,
  behaviour: CHARACTER_PROFILE_BEHAVIOUR,
  voice: VOICE_TINT
} as const
