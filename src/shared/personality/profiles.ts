/**
 * Character profiles: opt-in persona skins for Ordis (XDE-15, local only).
 *
 * A profile changes visuals (palette), personality (persona YAML), and the Cephalon voice tint
 * (existing CephalonGraphParams fields only). It never changes the model, the safety guards
 * (traps.ts, safetySpeech.ts, cephalonVoice.ts), or the safety-relevant intents.
 *
 * Off by default. While off, the effective profile is always 'ordis', which is a strict no-op:
 * getPack() returns the unmodified ordis.v1.yaml pack, the voice params pass through unchanged,
 * and the renderer theme layer never touches the avatar or the overlay styles.
 *
 * Pure: no I/O, no DOM, no network.
 */
import type { CephalonGraphParams } from '../audio/cephalonVoice'

export const CHARACTER_PROFILE_IDS = ['ordis', 'ship-cephalon', 'avatar'] as const
export type CharacterProfileId = (typeof CHARACTER_PROFILE_IDS)[number]

export const DEFAULT_CHARACTER_PROFILE: CharacterProfileId = 'ordis'
export const CHARACTER_PROFILES_DEFAULT_ENABLED = false

export const CHARACTER_PROFILE_LABELS: Readonly<Record<CharacterProfileId, string>> = {
  ordis: 'Ordis',
  'ship-cephalon': 'Ship Cephalon',
  avatar: 'Avatar'
}

/** Persona YAML per profile, all in the personality/ folder next to ordis.v1.yaml. */
export const CHARACTER_PROFILE_FILES: Readonly<Record<CharacterProfileId, string>> = {
  ordis: 'ordis.v1.yaml',
  'ship-cephalon': 'ship-cephalon.v1.yaml',
  avatar: 'avatar.v1.yaml'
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

/** The profile actually in force. Off (the default) always means today's Ordis. */
export function effectiveCharacterProfile(enabled: unknown, profile: unknown): CharacterProfileId {
  return parseCharacterProfilesEnabled(enabled) ? parseCharacterProfile(profile) : DEFAULT_CHARACTER_PROFILE
}

/** Settings keys owned by this module (opt-in; absent from DEFAULT_SETTINGS). */
export const CHARACTER_PROFILE_SETTING_KEYS = ['characterProfilesEnabled', 'characterProfile'] as const

export interface CharacterProfileSettings {
  /** Opt-in switch. Absent (the default) means off. */
  characterProfilesEnabled?: boolean
  /** Chosen skin. Absent (the default) means 'ordis'. */
  characterProfile?: CharacterProfileId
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
 * Today's look, copied from OrdisAvatar.ts PALETTE and overlay.css :root (tests pin both).
 * Listed for reference and restore; applying 'ordis' only ever restores captured originals.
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

export const CHARACTER_PROFILE_PALETTES: Readonly<Record<CharacterProfileId, Readonly<ProfilePalette>>> = {
  ordis: ORDIS_PALETTE,
  // Cool bridge steel with a comms-blue core.
  'ship-cephalon': {
    ivory: 0xe8eef3,
    cream: 0xcdd8e0,
    gold: 0x9fb3c8,
    goldHi: 0xd5e2ee,
    cyan: 0x5fa8d3,
    cyanHi: 0xa9d8f2,
    ink: 0x0d1117
  },
  // Radiant gold with an azure-violet core.
  avatar: {
    ivory: 0xf2ecff,
    cream: 0xd8cff0,
    gold: 0xd9b25a,
    goldHi: 0xf3dc9a,
    cyan: 0x6f8cff,
    cyanHi: 0xb8c6ff,
    ink: 0x0e0b18
  }
}

/**
 * Per-profile tint on the existing Cephalon WebAudio graph. Only existing CephalonGraphParams fields
 * change; intensity still scales the depths and wet mix exactly as cephalonGraphParams() computed them.
 * 'ordis' returns the same object, unchanged. No new audio dependencies.
 */
const VOICE_TINT: Readonly<Record<CharacterProfileId, Partial<CephalonGraphParams>>> = {
  ordis: {},
  // Crisper comms: slower chorus sweep, steadier vibrato, brighter presence.
  'ship-cephalon': { chorusLfoHz: 0.25, vibratoHz: 4.8, presenceHz: 2600, presenceQ: 1.1, shelfHz: 4800 },
  // Deeper, slower, more resonant: slow sweep and tremolo, lower presence band.
  avatar: { chorusLfoHz: 0.18, vibratoHz: 3.6, tremoloHz: 3.2, presenceHz: 1500, presenceQ: 0.7, shelfHz: 3200 }
}

export function characterVoiceParams(params: CephalonGraphParams, profile: CharacterProfileId): CephalonGraphParams {
  const tint = VOICE_TINT[parseCharacterProfile(profile)]
  if (Object.keys(tint).length === 0) return params
  return { ...params, ...tint }
}
