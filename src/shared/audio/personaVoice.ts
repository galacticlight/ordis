/**
 * Per-persona speech voice profiles (XDE-18 voice lane). Pure data + helpers, no I/O.
 *
 * Sources:
 * - Contract shape: Avatar voice study report "Recommendations (spec)" item 6 (internal, not in this repo).
 * - Avatar B6_original: voice study round 2 preset "B6" (copied to tests/fixtures/avatarB6Preset.json),
 *   round 2 recipe table row B6; round 3 report lines 13-14 (internal)
 *   (B6_original == Round 2 B6 bit-exact).
 * - Moss Verdin M3: Moss Verdin voice study report lines 31, 44, 57 (internal, not in this repo).
 *
 * Default identity: while character profiles are off (active === null) or the profile is 'ordis' /
 * 'ship-cephalon', personaVoiceFor() returns null and every caller keeps today's code path.
 */
import type { ActiveCharacterProfile, CharacterProfileId } from '../personality/profiles'
import { DEFAULT_RADIO, type RadioParams } from './radioFilter'

/** Today's espeak-ng fallback arguments (src/main/tts.ts ESPEAK_ARGS). Kept in sync by test. */
export const DEFAULT_ESPEAK_ARGS: readonly string[] = ['-v', 'en+m3', '-s', '138', '-p', '38', '--stdout', '--']
/** Moss Verdin fallback: female variant (mossverdin REPORT line 57). Availability on macOS: UNVERIFIED. */
export const MOSS_VERDIN_ESPEAK_ARGS: readonly string[] = ['-v', 'en+f3', '-s', '138', '-p', '38', '--stdout', '--']

/** Owned Apache-2.0 Kokoro voices usable by persona profiles (kokoro-js 1.2.1 voices/*.bin). */
export const PERSONA_KOKORO_VOICES = ['am_michael', 'am_puck', 'am_onyx', 'am_fenrir', 'af_heart', 'af_nicole'] as const
export type PersonaKokoroVoice = (typeof PERSONA_KOKORO_VOICES)[number]

export type PersonaVoiceSource =
  | { kind: 'builtin'; id: PersonaKokoroVoice }
  | { kind: 'blend'; parts: ReadonlyArray<{ id: PersonaKokoroVoice; weight: number }> }

export type PersonaFilterType = 'highpass' | 'lowpass' | 'lowshelf' | 'highshelf' | 'peaking'

/** Web Audio BiquadFilterNode parameters (presets.json _note: "Node parameters are Web Audio AudioContext values"). */
export interface PersonaFilter {
  type: PersonaFilterType
  frequency: number
  gain?: number
  Q?: number
}

export interface PersonaLayer {
  detuneCents: number
  delayMs: number
  gainDb: number
}

export interface PersonaAm {
  hz: number
  depth: number
}

export interface PersonaDsp {
  filters: readonly PersonaFilter[]
  layers: readonly PersonaLayer[]
  am: PersonaAm | null
  /** Output level: fixed makeup gain followed by a gentle limiter (see personaGraph.ts). */
  output: { makeupGain: number; limiterPeak: number }
}

export interface PersonaVoiceProfile {
  id: CharacterProfileId
  engine: 'kokoro'
  voice: PersonaVoiceSource
  /** Kokoro speed. */
  speed: number
  /** Renderer pitch shift via AudioBufferSourceNode.detune; 0 = none. */
  detuneCents: number
  /** Main-path radio filter; false = none. */
  radio: false | Omit<RadioParams, 'sampleRate'>
  /** Renderer Cephalon graph + main-side slip glitch. */
  cephalon: boolean
  dsp: PersonaDsp | null
  pauses: { clauseGapMs: number; splitClauses: boolean }
  espeakArgs: readonly string[]
  /** Switch / barge-in fade. */
  fadeMs: number
  /** Clip edge fade in the renderer (0 = none). */
  edgeFadeMs: number
  /** Per-clause edge fade applied in main before inserted silence (render.mjs: 10 ms). */
  clauseFadeMs: number
}

export const PERSONA_SWITCH_FADE_MS = 20
export const PERSONA_EDGE_FADE_MS = 8
export const AVATAR_CLAUSE_GAP_MS = 260
export const AVATAR_CLAUSE_FADE_MS = 10
/** B6 build output gain (build-results_draft.json B6 outputGain 0.8906: pre-gain RMS 0.0842 -> 0.075). */
export const AVATAR_MAKEUP_GAIN = 0.8906
export const AVATAR_LIMITER_PEAK = 0.89

const DEFAULT_PROFILE_BASE = {
  engine: 'kokoro',
  voice: { kind: 'builtin', id: 'am_michael' },
  speed: 1,
  detuneCents: 0,
  radio: DEFAULT_RADIO,
  cephalon: true,
  dsp: null,
  pauses: { clauseGapMs: 0, splitClauses: false },
  espeakArgs: DEFAULT_ESPEAK_ARGS,
  fadeMs: PERSONA_SWITCH_FADE_MS,
  edgeFadeMs: 0,
  clauseFadeMs: 0
} as const

export const PERSONA_VOICE_PROFILES: Readonly<Record<CharacterProfileId, PersonaVoiceProfile>> = {
  ordis: { ...DEFAULT_PROFILE_BASE, id: 'ordis' },
  'ship-cephalon': { ...DEFAULT_PROFILE_BASE, id: 'ship-cephalon' },
  avatar: {
    id: 'avatar',
    engine: 'kokoro',
    voice: {
      kind: 'blend',
      parts: [
        { id: 'am_onyx', weight: 0.7 },
        { id: 'am_fenrir', weight: 0.3 }
      ]
    },
    speed: 1.16,
    detuneCents: -340,
    radio: false,
    cephalon: false,
    dsp: {
      filters: [
        { type: 'highpass', frequency: 45, Q: 0.707 },
        { type: 'lowshelf', frequency: 140, gain: 1.5 },
        { type: 'peaking', frequency: 3000, gain: 7, Q: 0.8 },
        { type: 'highshelf', frequency: 3200, gain: 4 }
      ],
      layers: [{ detuneCents: -362, delayMs: 12, gainDb: -14 }],
      am: { hz: 40, depth: 0.08 },
      output: { makeupGain: AVATAR_MAKEUP_GAIN, limiterPeak: AVATAR_LIMITER_PEAK }
    },
    pauses: { clauseGapMs: AVATAR_CLAUSE_GAP_MS, splitClauses: true },
    espeakArgs: DEFAULT_ESPEAK_ARGS,
    fadeMs: PERSONA_SWITCH_FADE_MS,
    edgeFadeMs: PERSONA_EDGE_FADE_MS,
    clauseFadeMs: AVATAR_CLAUSE_FADE_MS
  },
  'moss-verdin': {
    id: 'moss-verdin',
    engine: 'kokoro',
    voice: {
      kind: 'blend',
      parts: [
        { id: 'af_heart', weight: 0.5 },
        { id: 'af_nicole', weight: 0.5 }
      ]
    },
    speed: 0.88,
    detuneCents: 0,
    radio: false,
    cephalon: false,
    dsp: null,
    pauses: { clauseGapMs: 0, splitClauses: false },
    espeakArgs: MOSS_VERDIN_ESPEAK_ARGS,
    fadeMs: PERSONA_SWITCH_FADE_MS,
    edgeFadeMs: PERSONA_EDGE_FADE_MS,
    clauseFadeMs: 0
  }
}

/**
 * True for personas whose voice differs from today's pipeline (Avatar, Moss Verdin). Ordis and Ship
 * Cephalon keep today's radio + Cephalon behaviour, so they count as default.
 */
export function isNonDefaultPersonaVoice(profile: PersonaVoiceProfile | null | undefined): profile is PersonaVoiceProfile {
  return Boolean(profile && (profile.id === 'avatar' || profile.id === 'moss-verdin'))
}

/**
 * Voice profile for the active character profile, or null when profiles are off or the active
 * profile keeps today's voice (ordis, ship-cephalon). Null means "use the exact current path".
 */
export function personaVoiceFor(active: ActiveCharacterProfile): PersonaVoiceProfile | null {
  if (active === null || active === undefined) return null
  const profile = PERSONA_VOICE_PROFILES[active]
  return isNonDefaultPersonaVoice(profile) ? profile : null
}

export function playbackRateForDetune(cents: number): number {
  return Number.isFinite(cents) ? 2 ** (cents / 1200) : 1
}

/** Effective tempo = synth speed x detune playback rate (presets.json _note). */
export function effectiveTempo(profile: Pick<PersonaVoiceProfile, 'speed' | 'detuneCents'>): number {
  return profile.speed * playbackRateForDetune(profile.detuneCents)
}

/**
 * Factor applied to a clip's buffer duration by renderer playback: the slowest source (main or a
 * layer) sets the end, plus the longest layer delay. 1 when nothing is detuned or delayed.
 */
export function personaDurationFactor(profile: PersonaVoiceProfile | null | undefined): { factor: number; extraMs: number } {
  if (!isNonDefaultPersonaVoice(profile)) return { factor: 1, extraMs: 0 }
  const rates = [playbackRateForDetune(profile.detuneCents)]
  let extraMs = 0
  for (const layer of profile.dsp?.layers ?? []) {
    rates.push(playbackRateForDetune(layer.detuneCents))
    extraMs = Math.max(extraMs, layer.delayMs)
  }
  const slowest = Math.min(...rates.filter((r) => r > 0))
  return { factor: slowest > 0 ? 1 / slowest : 1, extraMs }
}

export function isPersonaKokoroVoice(id: unknown): id is PersonaKokoroVoice {
  return typeof id === 'string' && (PERSONA_KOKORO_VOICES as readonly string[]).includes(id)
}

export interface BlendValidation {
  ok: boolean
  reason?: string
}

const WEIGHT_SUM_TOLERANCE = 1e-6

export function validateVoiceSource(source: PersonaVoiceSource): BlendValidation {
  if (source.kind === 'builtin') {
    return isPersonaKokoroVoice(source.id) ? { ok: true } : { ok: false, reason: 'voice not allowed: ' + String(source.id) }
  }
  if (source.kind !== 'blend' || !Array.isArray(source.parts) || source.parts.length === 0) {
    return { ok: false, reason: 'empty blend' }
  }
  let sum = 0
  for (const part of source.parts) {
    if (!isPersonaKokoroVoice(part.id)) return { ok: false, reason: 'voice not allowed: ' + String(part.id) }
    if (!Number.isFinite(part.weight) || part.weight < 0) return { ok: false, reason: 'bad weight' }
    sum += part.weight
  }
  if (Math.abs(sum - 1) > WEIGHT_SUM_TOLERANCE) return { ok: false, reason: 'weights sum to ' + sum }
  return { ok: true }
}

/** Stable cache key for a voice source. */
export function voiceSourceKey(source: PersonaVoiceSource): string {
  if (source.kind === 'builtin') return 'builtin:' + source.id
  return 'blend:' + source.parts.map((p) => p.id + '=' + p.weight).join('+')
}

/** The stock voice kokoro-js is asked for (its own voice loading runs unchanged); heaviest part for blends. */
export function stockVoiceFor(source: PersonaVoiceSource): PersonaKokoroVoice {
  if (source.kind === 'builtin') return isPersonaKokoroVoice(source.id) ? source.id : 'am_michael'
  let best = source.parts[0]
  for (const part of source.parts) if (best && part.weight > best.weight) best = part
  return best && isPersonaKokoroVoice(best.id) ? best.id : 'am_michael'
}

/** Kokoro voice style tensors: 510 rows x 256 floats = 522,240 bytes. */
export const KOKORO_STYLE_ROWS = 510
export const KOKORO_STYLE_DIM = 256
export const KOKORO_STYLE_LENGTH = KOKORO_STYLE_ROWS * KOKORO_STYLE_DIM

/** Weighted sum of full style tensors (element-wise). */
export function blendStyleTensors(
  parts: ReadonlyArray<{ tensor: Float32Array; weight: number }>
): Float32Array {
  const length = parts[0]?.tensor.length ?? 0
  const out = new Float32Array(length)
  for (const { tensor, weight } of parts) {
    if (tensor.length !== length) throw new Error('style tensor length mismatch')
    for (let i = 0; i < length; i++) out[i] = out[i]! + weight * tensor[i]!
  }
  return out
}

/** Row offset kokoro-js uses: 256 * min(max(tokens - 2, 0), 509) (dist/kokoro.js generate_from_ids). */
export function styleRowOffset(tokenCount: number): number {
  return KOKORO_STYLE_DIM * Math.min(Math.max(tokenCount - 2, 0), KOKORO_STYLE_ROWS - 1)
}

/**
 * Split text into clauses for Avatar's clipped delivery: after . ! ? … ; and after sentence-ending
 * punctuation followed by closing quotes/brackets. Commas stay inside a clause. Pieces with no
 * letters or digits are dropped; punctuation stays attached to its clause.
 */
export function splitClauses(text: string): string[] {
  const out: string[] = []
  const re = /[^.!?…;]+(?:[.!?…;]+["'”’)\]]*)?/g
  for (const m of text.matchAll(re)) {
    const piece = m[0].trim()
    if (piece && /[\p{L}\p{N}]/u.test(piece)) out.push(piece)
  }
  return out
}

/** Voice payload fields added to 'ordis:voice' ONLY for a non-default persona clip. */
export interface PersonaVoicePayloadFields {
  persona: 'avatar' | 'moss-verdin'
  /** 'espeak' = fallback audio: already radio-filtered in main, played exactly as today. */
  personaEngine: 'kokoro' | 'espeak'
}

export type PersonaVoicePayload = PersonaVoicePayloadFields | null
