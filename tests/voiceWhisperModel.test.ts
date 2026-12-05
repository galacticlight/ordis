import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_SETTINGS } from '@shared/types'
import {
  DEFAULT_VOICE_IN_WHISPER_MODEL,
  parseVoiceInWhisperModel,
  WHISPER_MODEL_IDS,
  WHISPER_MODEL_INFO,
  whisperModelFile
} from '@shared/voice/whisperModels'
import { findWhisperModel, whisperModelCandidates } from '../src/main/voice/whisperCpp'
import { createVoiceIn } from '../src/main/voice/voiceIn'
import { createEnergyVad } from '@shared/voice/vad'
import { voicedBurst } from './helpers/voiceSynth'

describe('voiceInWhisperModel setting', () => {
  it('defaults to base.en (smallest English model with acceptable command WER)', () => {
    expect(DEFAULT_VOICE_IN_WHISPER_MODEL).toBe('base.en')
    expect(DEFAULT_SETTINGS.voiceInWhisperModel).toBe('base.en')
  })

  it('accepts the documented ids and rejects everything else', () => {
    expect(WHISPER_MODEL_IDS).toEqual(['tiny.en', 'base.en', 'small.en', 'medium.en', 'large-v3-turbo'])
    expect(parseVoiceInWhisperModel('base.en')).toBe('base.en')
    expect(parseVoiceInWhisperModel('large-v3-turbo')).toBe('large-v3-turbo')
    expect(parseVoiceInWhisperModel('large-v3')).toBe('base.en')
    expect(parseVoiceInWhisperModel('tiny')).toBe('base.en') // not an allowed id
    expect(parseVoiceInWhisperModel('ggml-tiny.en.bin')).toBe('base.en')
    expect(parseVoiceInWhisperModel(undefined)).toBe('base.en')
    expect(parseVoiceInWhisperModel('small.en', 'base.en')).toBe('small.en')
    expect(parseVoiceInWhisperModel('nope', 'base.en')).toBe('base.en')
  })

  it('maps ids to ggml filenames and carries published disk/mem figures', () => {
    expect(whisperModelFile('tiny.en')).toBe('ggml-tiny.en.bin')
    expect(whisperModelFile('base.en')).toBe('ggml-base.en.bin')
    expect(whisperModelFile('small.en')).toBe('ggml-small.en.bin')
    expect(whisperModelFile('medium.en')).toBe('ggml-medium.en.bin')
    expect(whisperModelFile('large-v3-turbo')).toBe('ggml-large-v3-turbo.bin')
    expect(WHISPER_MODEL_INFO['tiny.en']).toMatchObject({ disk: '75 MiB', mem: '~273 MB', memRow: 'tiny' })
    expect(WHISPER_MODEL_INFO['base.en']).toMatchObject({ disk: '142 MiB', mem: '~388 MB', memRow: 'base' })
    expect(WHISPER_MODEL_INFO['small.en']).toMatchObject({ disk: '466 MiB', mem: '~852 MB', memRow: 'small' })
    expect(WHISPER_MODEL_INFO['medium.en']).toMatchObject({ disk: '1.5 GiB', mem: '~2.1 GB', memRow: 'medium' })
    expect(WHISPER_MODEL_INFO['large-v3-turbo']).toMatchObject({ disk: '1.5 GiB', mem: null, memRow: null })
  })
})

describe('findWhisperModel (no download, fail closed)', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true })
    dirs.length = 0
  })
  function scratch(): string {
    const d = mkdtempSync(join(tmpdir(), 'ordis-wmodel-'))
    dirs.push(d)
    return d
  }

  it('looks up ggml-<id>.bin under voice-in folders and returns null when missing', () => {
    const cwd = scratch()
    const vendor = join(cwd, 'vendor', 'voice', 'voice-in')
    mkdirSync(vendor, { recursive: true })
    expect(findWhisperModel(undefined, undefined, 'tiny.en', cwd)).toBeNull()
    expect(findWhisperModel(undefined, undefined, 'base.en', cwd)).toBeNull()
    writeFileSync(join(vendor, 'ggml-tiny.en.bin'), 'tiny')
    writeFileSync(join(vendor, 'ggml-base.en.bin'), 'base')
    expect(findWhisperModel(undefined, undefined, 'tiny.en', cwd)).toBe(join(vendor, 'ggml-tiny.en.bin'))
    expect(findWhisperModel(undefined, undefined, 'base.en', cwd)).toBe(join(vendor, 'ggml-base.en.bin'))
    expect(findWhisperModel(undefined, undefined, 'small.en', cwd)).toBeNull()
    const names = whisperModelCandidates(undefined, undefined, cwd, 'medium.en')
    expect(names.some((p) => p.endsWith('ggml-medium.en.bin'))).toBe(true)
    expect(names.some((p) => p.endsWith('ggml-tiny.en.bin'))).toBe(false)
  })

  it('does not invent a path for a missing env override', () => {
    const cwd = scratch()
    const previous = process.env.ORDIS_WHISPER_MODEL
    process.env.ORDIS_WHISPER_MODEL = join(cwd, 'no-such-model.bin')
    try {
      expect(findWhisperModel(undefined, undefined, 'tiny.en', cwd)).toBeNull()
    } finally {
      if (previous === undefined) delete process.env.ORDIS_WHISPER_MODEL
      else process.env.ORDIS_WHISPER_MODEL = previous
    }
  })
})

describe('createVoiceIn reloads STT when the model setting changes', () => {
  it('fails closed after a switch to a missing model, and uses the new STT when present', async () => {
    let key = 'tiny.en'
    const sttByKey: Record<string, (pcm: Float32Array) => Promise<string>> = {
      'tiny.en': async () => 'heard tiny',
      'base.en': async () => 'heard base'
    }
    const chat: string[] = []
    const vi = createVoiceIn({
      voiceInSetting: () => true,
      released: true,
      loadVad: async () => createEnergyVad(),
      loadStt: () => sttByKey[key] ?? null,
      sttKey: () => key,
      onStatus: () => undefined,
      onCaption: () => undefined,
      onTranscript: async (t) => {
        chat.push(t)
      },
      now: () => 0
    })
    expect(await vi.start()).toBe(true)
    vi.chunk(voicedBurst(800))
    await vi.end()
    expect(chat).toEqual(['heard tiny'])
    key = 'missing'
    expect(await vi.start()).toBe(false)
    key = 'base.en'
    expect(await vi.start()).toBe(true)
    vi.chunk(voicedBurst(800))
    await vi.end()
    expect(chat).toEqual(['heard tiny', 'heard base'])
  })
})
