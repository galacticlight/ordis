import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  AVATAR_MAKEUP_GAIN,
  DEFAULT_ESPEAK_ARGS,
  PERSONA_KOKORO_VOICES,
  PERSONA_VOICE_PROFILES,
  blendStyleTensors,
  effectiveTempo,
  isNonDefaultPersonaVoice,
  personaDurationFactor,
  personaVoiceFor,
  playbackRateForDetune,
  splitClauses,
  stockVoiceFor,
  styleRowOffset,
  validateVoiceSource,
  voiceSourceKey
} from '../src/shared/audio/personaVoice'
import { DEFAULT_RADIO, applyPersonaRadio, modulateRadio } from '../src/shared/audio/radioFilter'
import { ESPEAK_ARGS } from '../src/main/tts'
import { KOKORO_VOICES } from '../src/main/kokoro'

describe('persona voice profile table', () => {
  it('Avatar is B6_original exactly', () => {
    const a = PERSONA_VOICE_PROFILES.avatar
    const preset = JSON.parse(readFileSync(join(__dirname, 'fixtures/avatarB6Preset.json'), 'utf8')).B6
    expect(a.voice).toEqual({
      kind: 'blend',
      parts: [
        { id: 'am_onyx', weight: 0.7 },
        { id: 'am_fenrir', weight: 0.3 }
      ]
    })
    expect(preset.synthSpeed).toBe(1.16)
    expect(a.speed).toBe(preset.synthSpeed)
    expect(a.detuneCents).toBe(preset.detuneCents)
    expect(a.detuneCents).toBe(-340)
    expect(a.dsp?.filters).toEqual(preset.filters)
    expect(a.dsp?.layers).toEqual(preset.layers)
    expect(a.dsp?.am).toEqual(preset.am)
    expect(a.pauses).toEqual({ clauseGapMs: 260, splitClauses: true })
    expect(a.clauseFadeMs).toBe(10)
    expect(a.radio).toBe(false)
    expect(a.cephalon).toBe(false)
    expect(a.dsp?.output).toEqual({ makeupGain: 0.8906, limiterPeak: 0.89 })
    expect(AVATAR_MAKEUP_GAIN).toBe(0.8906)
  })

  it('Moss Verdin is M3 exactly: 0.5 af_heart + 0.5 af_nicole, speed 0.88, raw, en+f3 fallback', () => {
    const m = PERSONA_VOICE_PROFILES['moss-verdin']
    expect(m.voice).toEqual({
      kind: 'blend',
      parts: [
        { id: 'af_heart', weight: 0.5 },
        { id: 'af_nicole', weight: 0.5 }
      ]
    })
    expect(m.speed).toBe(0.88)
    expect(m.detuneCents).toBe(0)
    expect(m.radio).toBe(false)
    expect(m.cephalon).toBe(false)
    expect(m.dsp).toBeNull()
    expect(m.pauses.splitClauses).toBe(false)
    expect(m.espeakArgs).toEqual(['-v', 'en+f3', '-s', '138', '-p', '38', '--stdout', '--'])
  })

  it('Ordis and Ship Cephalon keep am_michael speed 1, DEFAULT_RADIO, Cephalon on, default espeak', () => {
    for (const id of ['ordis', 'ship-cephalon'] as const) {
      const p = PERSONA_VOICE_PROFILES[id]
      expect(p.voice).toEqual({ kind: 'builtin', id: 'am_michael' })
      expect(p.speed).toBe(1)
      expect(p.detuneCents).toBe(0)
      expect(p.radio).toBe(DEFAULT_RADIO)
      expect(p.cephalon).toBe(true)
      expect(p.dsp).toBeNull()
      expect(p.espeakArgs).toEqual([...ESPEAK_ARGS])
    }
    expect(DEFAULT_ESPEAK_ARGS).toEqual([...ESPEAK_ARGS])
    expect([...ESPEAK_ARGS]).toEqual(['-v', 'en+m3', '-s', '138', '-p', '38', '--stdout', '--'])
  })

  it('personaVoiceFor returns null while off and for ordis / ship-cephalon', () => {
    expect(personaVoiceFor(null)).toBeNull()
    expect(personaVoiceFor('ordis')).toBeNull()
    expect(personaVoiceFor('ship-cephalon')).toBeNull()
    expect(personaVoiceFor('avatar')).toBe(PERSONA_VOICE_PROFILES.avatar)
    expect(personaVoiceFor('moss-verdin')).toBe(PERSONA_VOICE_PROFILES['moss-verdin'])
    expect(isNonDefaultPersonaVoice(PERSONA_VOICE_PROFILES.ordis)).toBe(false)
  })

  it('allowed persona voices are the six owned voices and match KOKORO_VOICES', () => {
    expect([...PERSONA_KOKORO_VOICES].sort()).toEqual([...KOKORO_VOICES].sort())
  })
})

describe('tempo, detune and duration', () => {
  it('playbackRateForDetune and effectiveTempo', () => {
    expect(playbackRateForDetune(0)).toBe(1)
    expect(playbackRateForDetune(-340)).toBeCloseTo(0.8217, 4)
    expect(effectiveTempo(PERSONA_VOICE_PROFILES.avatar)).toBeCloseTo(1.16 * 2 ** (-340 / 1200), 10)
    expect(effectiveTempo(PERSONA_VOICE_PROFILES.avatar)).toBeCloseTo(0.953, 3)
  })

  it('duration factor stretches Avatar by the slower layer rate and adds the 12 ms layer delay', () => {
    const f = personaDurationFactor(PERSONA_VOICE_PROFILES.avatar)
    expect(f.factor).toBeCloseTo(1 / 2 ** (-362 / 1200), 10)
    expect(f.factor).toBeGreaterThan(1.2172)
    expect(f.extraMs).toBe(12)
    expect(personaDurationFactor(PERSONA_VOICE_PROFILES['moss-verdin'])).toEqual({ factor: 1, extraMs: 0 })
    expect(personaDurationFactor(null)).toEqual({ factor: 1, extraMs: 0 })
  })
})

describe('blend validation and tensor math', () => {
  it('accepts valid blends and rejects bad weights or voices', () => {
    expect(validateVoiceSource(PERSONA_VOICE_PROFILES.avatar.voice).ok).toBe(true)
    expect(validateVoiceSource({ kind: 'blend', parts: [{ id: 'am_onyx', weight: 0.7 }, { id: 'am_fenrir', weight: 0.2 }] }).ok).toBe(false)
    expect(
      validateVoiceSource({ kind: 'blend', parts: [{ id: 'af_bella' as 'am_onyx', weight: 1 }] }).ok
    ).toBe(false)
    expect(validateVoiceSource({ kind: 'blend', parts: [] }).ok).toBe(false)
  })

  it('weighted sum, keys, stock fallback voice and row offsets', () => {
    const a = new Float32Array([1, 2, 3])
    const b = new Float32Array([5, 6, 7])
    const out = blendStyleTensors([
      { tensor: a, weight: 0.7 },
      { tensor: b, weight: 0.3 }
    ])
    expect(Array.from(out).map((v) => Number(v.toFixed(5)))).toEqual([2.2, 3.2, 4.2])
    expect(() => blendStyleTensors([{ tensor: a, weight: 1 }, { tensor: new Float32Array(2), weight: 0 }])).toThrow()
    expect(voiceSourceKey(PERSONA_VOICE_PROFILES.avatar.voice)).toBe('blend:am_onyx=0.7+am_fenrir=0.3')
    expect(stockVoiceFor(PERSONA_VOICE_PROFILES.avatar.voice)).toBe('am_onyx')
    expect(stockVoiceFor(PERSONA_VOICE_PROFILES['moss-verdin'].voice)).toBe('af_heart')
    expect(styleRowOffset(1)).toBe(0)
    expect(styleRowOffset(10)).toBe(256 * 8)
    expect(styleRowOffset(10_000)).toBe(256 * 509)
  })
})

describe('splitClauses', () => {
  it('splits the B6 line into its five clauses keeping punctuation', () => {
    expect(splitClauses('Adapt. Hold the line. Strain stable. Cut the delay. Advance.')).toEqual([
      'Adapt.',
      'Hold the line.',
      'Strain stable.',
      'Cut the delay.',
      'Advance.'
    ])
  })

  it('keeps commas inside clauses, splits on ! ? ; and handles missing final punctuation', () => {
    expect(splitClauses('Breathe, slowly, and listen.')).toEqual(['Breathe, slowly, and listen.'])
    expect(splitClauses('Go! Now? Wait; then rise')).toEqual(['Go!', 'Now?', 'Wait;', 'then rise'])
    expect(splitClauses('He said "stop." Then left.')).toEqual(['He said "stop."', 'Then left.'])
    expect(splitClauses('  ... ')).toEqual([])
  })
})

describe('applyPersonaRadio', () => {
  const input = Float32Array.from({ length: 2400 }, (_, i) => 0.3 * Math.sin((2 * Math.PI * 180 * i) / 24000) + 0.1 * Math.sin((2 * Math.PI * 2500 * i) / 24000))

  it('null persona and radio personas equal modulateRadio with DEFAULT_RADIO byte for byte', () => {
    const base = modulateRadio(input, { sampleRate: 24000, ...DEFAULT_RADIO })
    expect(Array.from(applyPersonaRadio(input, 24000, null))).toEqual(Array.from(base))
    expect(Array.from(applyPersonaRadio(input, 24000, PERSONA_VOICE_PROFILES.ordis))).toEqual(Array.from(base))
  })

  it('returns the input untouched for radio:false personas', () => {
    expect(applyPersonaRadio(input, 24000, PERSONA_VOICE_PROFILES.avatar)).toBe(input)
    expect(applyPersonaRadio(input, 24000, PERSONA_VOICE_PROFILES['moss-verdin'])).toBe(input)
  })
})
