import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  joinClausesWithSilence,
  applyClauseFades,
  personaStyleLoadCountForTests,
  resetKokoroForTests,
  resetPersonaVoiceForTests,
  setKokoroCache,
  setKokoroEngineLoaderForTests,
  setPersonaVoiceLoaderForTests,
  synthesizeKokoro,
  warmupKokoro
} from '../src/main/kokoro'
import { DEFAULT_RADIO, modulateRadio } from '../src/shared/audio/radioFilter'
import { float32ToInt16 } from '../src/shared/audio/wav'
import { PERSONA_VOICE_PROFILES, KOKORO_STYLE_LENGTH, voiceSourceKey } from '../src/shared/audio/personaVoice'

const SR = 24000

function tone(ms: number, hz = 150, amp = 0.3): Float32Array {
  const n = Math.round((SR * ms) / 1000)
  const out = new Float32Array(n)
  for (let i = 0; i < n; i++) out[i] = amp * Math.sin((2 * Math.PI * hz * i) / SR)
  return out
}

type Call = { text: string; voice: string; speed: number; styleRow: Float32Array | null }

let dir = ''
let calls: Call[] = []
let loads = 0
let voiceLoads: string[] = []

function styleTensor(seed: number): Float32Array {
  const t = new Float32Array(KOKORO_STYLE_LENGTH)
  for (let i = 0; i < t.length; i++) t[i] = Math.sin(seed + i * 0.001)
  return t
}
const onyx = styleTensor(1)
const fenrir = styleTensor(2)
const heart = styleTensor(3)
const nicole = styleTensor(4)

/** Fake kokoro-js handle: model records the style row it receives; generate mimics generate_from_ids. */
function installEngine(withModel = true): void {
  calls = []
  const handle: Record<string, unknown> = {}
  // Callable-style: a function object whose bind is undefined, like transformers.js models.
  const model = Object.assign(async (inputs: { style: { data: Float32Array } }) => {
    lastStyle = Float32Array.from(inputs.style.data)
    return {}
  }, { bind: undefined })
  let lastStyle: Float32Array | null = null
  handle.generate = async (text: string, opts: { voice: string; speed: number }) => {
    lastStyle = null
    const tokens = 12
    if (typeof handle.model === 'function') {
      await (handle.model as (i: unknown) => Promise<unknown>)({
        input_ids: { dims: [1, tokens] },
        style: { data: new Float32Array(256) }
      })
    }
    calls.push({ text, voice: opts.voice, speed: opts.speed, styleRow: lastStyle })
    return { audio: tone(400), sampling_rate: SR }
  }
  if (withModel) handle.model = model
  setKokoroEngineLoaderForTests(async () => handle as never)
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ordis-persona-kokoro-'))
  resetKokoroForTests()
  resetPersonaVoiceForTests()
  setKokoroCache(dir, { appVersion: '1.0.0-persona-test', arch: 'x64' })
  loads = 0
  voiceLoads = []
  setPersonaVoiceLoaderForTests(async (id) => {
    loads++
    voiceLoads.push(id)
    return { am_onyx: onyx, am_fenrir: fenrir, af_heart: heart, af_nicole: nicole }[id as 'am_onyx'] ?? onyx
  })
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
})

afterEach(() => {
  vi.restoreAllMocks()
  resetKokoroForTests()
  resetPersonaVoiceForTests()
  rmSync(dir, { recursive: true, force: true })
})

async function ready(): Promise<void> {
  warmupKokoro()
  // self-test runs inside load; wait until ready by calling synth once
  await synthesizeKokoro('warm')
}

describe('default path stays byte-identical', () => {
  it('no persona, null persona and default personas call generate(am_michael, 1) and apply DEFAULT_RADIO', async () => {
    installEngine()
    await ready()
    const raw = tone(400)
    const expected = Array.from(float32ToInt16(modulateRadio(raw, { sampleRate: SR, ...DEFAULT_RADIO })))
    for (const persona of [undefined, null, PERSONA_VOICE_PROFILES.ordis, PERSONA_VOICE_PROFILES['ship-cephalon']]) {
      calls = []
      const out = persona === undefined ? await synthesizeKokoro('Operator, status.') : await synthesizeKokoro('Operator, status.', persona)
      expect(out).not.toBeNull()
      expect(calls.map((c) => [c.text, c.voice, c.speed])).toEqual([['Operator, status.', 'am_michael', 1]])
      expect(Array.from(out!.pcm)).toEqual(expected)
      expect(Object.keys(out!).sort()).toEqual(['pcm', 'sampleRate'])
    }
    expect(loads).toBe(0)
  })
})

describe('persona synthesis', () => {
  it('Avatar: blend style override, speed 1.16, clause split with 260 ms silence, no radio', async () => {
    installEngine()
    await ready()
    calls = []
    const out = await synthesizeKokoro('Adapt. Hold the line. Advance.', PERSONA_VOICE_PROFILES.avatar)
    expect(out).not.toBeNull()
    expect(calls.map((c) => [c.text, c.voice, c.speed])).toEqual([
      ['Adapt.', 'am_onyx', 1.16],
      ['Hold the line.', 'am_onyx', 1.16],
      ['Advance.', 'am_onyx', 1.16]
    ])
    const off = 256 * (12 - 2)
    const row = calls[0]!.styleRow!
    for (let i = 0; i < 256; i += 17) {
      expect(row[i]).toBeCloseTo(0.7 * onyx[off + i]! + 0.3 * fenrir[off + i]!, 5)
    }
    const clause = 400 * 24
    const gap = 260 * 24
    expect(out!.pcm.length).toBe(3 * clause + 2 * gap)
    // inserted silence is digital zero
    for (let i = clause; i < clause + gap; i++) expect(out!.pcm[i]).toBe(0)
    // raw (no radio): middle of first clause equals the faded? interior equals source tone
    const mid = clause >> 1
    expect(out!.pcm[mid]! / 32768).toBeCloseTo(tone(400)[mid]!, 3)
  })

  it('Moss Verdin: one utterance, speed 0.88, blend 0.5/0.5, raw', async () => {
    installEngine()
    await ready()
    calls = []
    const out = await synthesizeKokoro('Rest now. Breathe, slowly.', PERSONA_VOICE_PROFILES['moss-verdin'])
    expect(calls.map((c) => [c.text, c.voice, c.speed])).toEqual([['Rest now. Breathe, slowly.', 'af_heart', 0.88]])
    const off = 256 * 10
    expect(calls[0]!.styleRow![3]).toBeCloseTo(0.5 * heart[off + 3]! + 0.5 * nicole[off + 3]!, 5)
    expect(out!.pcm.length).toBe(400 * 24)
    expect(out!.pcm[4800]! / 32768).toBeCloseTo(tone(400)[4800]!, 3)
  })

  it('blend tensors load once across many syntheses and persona switches', async () => {
    installEngine()
    await ready()
    for (let i = 0; i < 3; i++) {
      await synthesizeKokoro('One. Two.', PERSONA_VOICE_PROFILES.avatar)
      await synthesizeKokoro('Softly.', PERSONA_VOICE_PROFILES['moss-verdin'])
      await synthesizeKokoro('Default.')
    }
    expect(loads).toBe(4)
    expect(voiceLoads.sort()).toEqual(['af_heart', 'af_nicole', 'am_fenrir', 'am_onyx'])
    expect(personaStyleLoadCountForTests(voiceSourceKey(PERSONA_VOICE_PROFILES.avatar.voice))).toBe(1)
  })

  it('falls back to the heaviest stock voice when the internal model API is missing', async () => {
    installEngine(false)
    await ready()
    calls = []
    const out = await synthesizeKokoro('Adapt. Hold.', PERSONA_VOICE_PROFILES.avatar)
    expect(out).not.toBeNull()
    expect(calls.every((c) => c.voice === 'am_onyx' && c.speed === 1.16)).toBe(true)
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('blend unavailable'))
  })

  it('persona output still goes through the sanity gate', async () => {
    installEngine()
    await ready()
    const handle = {
      model: async () => ({}),
      generate: async (text: string) =>
        text === 'Bad.' ? { audio: new Float32Array(4000).fill(Number.NaN), sampling_rate: SR } : { audio: tone(400), sampling_rate: SR }
    }
    resetKokoroForTests()
    setKokoroCache(dir, { appVersion: '1.0.0-persona-test', arch: 'x64' })
    setKokoroEngineLoaderForTests(async () => handle as never)
    warmupKokoro()
    expect(await synthesizeKokoro('Good. Bad.', PERSONA_VOICE_PROFILES.avatar)).toBeNull()
    expect(await synthesizeKokoro('Good. Fine.', PERSONA_VOICE_PROFILES.avatar)).not.toBeNull()
  })
})

describe('clause helpers', () => {
  it('joinClausesWithSilence inserts exactly gapMs of zeros', () => {
    const a = new Float32Array(100).fill(0.5)
    const out = joinClausesWithSilence([a, a, a], SR, 260)
    expect(out.length).toBe(300 + 2 * 6240)
    expect(out[100]).toBe(0)
    expect(out[100 + 6240]).toBe(0.5)
  })

  it('applyClauseFades applies a 10 ms (240 sample) linear ramp at both edges', () => {
    const a = new Float32Array(2400).fill(1)
    const out = applyClauseFades(a, SR, 10)
    expect(out[0]).toBe(0)
    expect(out[120]).toBeCloseTo(0.5, 6)
    expect(out[240]).toBe(1)
    expect(out[2399]).toBe(0)
    expect(a[0]).toBe(1)
  })
})
