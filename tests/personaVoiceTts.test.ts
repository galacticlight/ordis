import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { float32ToInt16, int16ToFloat32 } from '../src/shared/audio/wav'
import { DEFAULT_RADIO, modulateRadio } from '../src/shared/audio/radioFilter'
import { PERSONA_VOICE_PROFILES } from '../src/shared/audio/personaVoice'
import type * as TtsModule from '../src/main/tts'

// Persona espeak fallback with a stub kokoro module and a fake espeak-ng on PATH.
const kokoro = vi.hoisted(() => ({
  ready: false,
  calls: [] as Array<{ text: string; persona: unknown }>,
  result: null as { sampleRate: number; pcm: Int16Array } | null
}))
vi.mock('../src/main/kokoro', () => ({
  kokoroReady: () => kokoro.ready,
  warmupKokoro: () => undefined,
  synthesizeKokoro: async (text: string, persona?: unknown) => {
    kokoro.calls.push({ text, persona })
    return kokoro.result
  }
}))

let dir = ''
const savedPath = process.env.PATH

function sourcePcm(): Int16Array {
  const pcm = new Int16Array(2205)
  for (let i = 0; i < pcm.length; i++) pcm[i] = Math.round(8000 * Math.sin((2 * Math.PI * 200 * i) / 22050))
  return pcm
}

function wavBytes(): Buffer {
  const pcm = sourcePcm()
  const buf = Buffer.alloc(44 + pcm.length * 2)
  buf.write('RIFF', 0)
  buf.writeUInt32LE(36 + pcm.length * 2, 4)
  buf.write('WAVEfmt ', 8)
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20)
  buf.writeUInt16LE(1, 22)
  buf.writeUInt32LE(22050, 24)
  buf.writeUInt32LE(44100, 28)
  buf.writeUInt16LE(2, 32)
  buf.writeUInt16LE(16, 34)
  buf.write('data', 36)
  buf.writeUInt32LE(pcm.length * 2, 40)
  Buffer.from(pcm.buffer).copy(buf, 44)
  return buf
}

/** Fake espeak: logs argv; f3Fails controls how en+f3 fails ('exit' | 'empty' | null = works). */
function installFakeEspeak(f3Fails: 'exit' | 'empty' | null): string {
  const bin = join(dir, 'bin')
  mkdirSync(bin, { recursive: true })
  const wav = join(dir, 'voice.wav')
  writeFileSync(wav, wavBytes())
  const log = join(dir, 'args.log')
  const f3 = f3Fails === 'exit' ? 'echo unsupported >&2; exit 1' : f3Fails === 'empty' ? 'exit 0' : `cat '${wav}'`
  const body = [
    '#!/bin/sh',
    'if [ "$1" = "--version" ]; then echo fake; exit 0; fi',
    `echo "$*" >> '${log}'`,
    `if [ "$2" = "en+f3" ]; then ${f3}; exit $?; fi`,
    `cat '${wav}'`,
    ''
  ].join('\n')
  writeFileSync(join(bin, 'espeak-ng'), body)
  chmodSync(join(bin, 'espeak-ng'), 0o755)
  process.env.PATH = `${bin}${delimiter}${savedPath ?? ''}`
  return log
}

function argLog(log: string): string[] {
  try {
    return readFileSync(log, 'utf8').trim().split('\n').filter(Boolean)
  } catch {
    return []
  }
}

async function loadTts(): Promise<typeof TtsModule> {
  vi.resetModules()
  return import('../src/main/tts')
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ordis-persona-tts-'))
  vi.spyOn(process, 'cwd').mockReturnValue(dir)
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  kokoro.ready = false
  kokoro.calls = []
  kokoro.result = null
})
afterEach(() => {
  vi.restoreAllMocks()
  process.env.PATH = savedPath
  rmSync(dir, { recursive: true, force: true })
})

function radioOfWav(): number[] {
  return Array.from(float32ToInt16(modulateRadio(int16ToFloat32(sourcePcm()), { sampleRate: 22050, ...DEFAULT_RADIO })))
}

describe('default espeak path unchanged', () => {
  it('no persona argument: en+m3 args, radio output, no engine key', async () => {
    const log = installFakeEspeak(null)
    const tts = await loadTts()
    const out = await tts.synthesizeRadio('Hello there.')
    expect(argLog(log)).toEqual(['-v en+m3 -s 138 -p 38 --stdout -- Hello there.'])
    expect(Array.from(out!.pcm)).toEqual(radioOfWav())
    expect(Object.keys(out!).sort()).toEqual(['pcm', 'sampleRate'])
    expect(kokoro.calls).toEqual([])
  })

  it('enqueueSynthesize without persona keeps the default call', async () => {
    const log = installFakeEspeak(null)
    const tts = await loadTts()
    const out = await tts.enqueueSynthesize('Queued.')
    expect(argLog(log)).toEqual(['-v en+m3 -s 138 -p 38 --stdout -- Queued.'])
    expect(Object.keys(out!).sort()).toEqual(['pcm', 'sampleRate'])
  })
})

describe('Moss Verdin espeak fallback', () => {
  it('uses en+f3 when it works', async () => {
    const log = installFakeEspeak(null)
    const tts = await loadTts()
    const out = await tts.enqueueSynthesize('Rest now.', PERSONA_VOICE_PROFILES['moss-verdin'])
    expect(argLog(log)).toEqual(['-v en+f3 -s 138 -p 38 --stdout -- Rest now.'])
    expect(out!.engine).toBe('espeak')
    expect(Array.from(out!.pcm)).toEqual(radioOfWav())
  })

  for (const mode of ['exit', 'empty'] as const) {
    it(`falls back once to default args when en+f3 fails (${mode}) and remembers the miss`, async () => {
      const log = installFakeEspeak(mode)
      const tts = await loadTts()
      const out = await tts.enqueueSynthesize('Rest now.', PERSONA_VOICE_PROFILES['moss-verdin'])
      expect(out).not.toBeNull()
      expect(out!.engine).toBe('espeak')
      expect(Array.from(out!.pcm)).toEqual(radioOfWav())
      expect(argLog(log)).toEqual([
        '-v en+f3 -s 138 -p 38 --stdout -- Rest now.',
        '-v en+m3 -s 138 -p 38 --stdout -- Rest now.'
      ])
      await tts.enqueueSynthesize('Again.', PERSONA_VOICE_PROFILES['moss-verdin'])
      expect(argLog(log).slice(2)).toEqual(['-v en+m3 -s 138 -p 38 --stdout -- Again.'])
    })
  }
})

describe('persona Kokoro results are marked', () => {
  it('marks engine kokoro and passes the persona to synthesizeKokoro', async () => {
    installFakeEspeak(null)
    kokoro.ready = true
    kokoro.result = { sampleRate: 24000, pcm: new Int16Array(64).fill(3) }
    const tts = await loadTts()
    const out = await tts.enqueueSynthesize('Adapt.', PERSONA_VOICE_PROFILES.avatar)
    expect(out!.engine).toBe('kokoro')
    expect(kokoro.calls).toEqual([{ text: 'Adapt.', persona: PERSONA_VOICE_PROFILES.avatar }])
  })

  it('captures the persona at enqueue time and honours cancel epochs', async () => {
    installFakeEspeak(null)
    kokoro.ready = true
    kokoro.result = { sampleRate: 24000, pcm: new Int16Array(64).fill(3) }
    const tts = await loadTts()
    const first = tts.enqueueSynthesize('A.', PERSONA_VOICE_PROFILES.avatar)
    const second = tts.enqueueSynthesize('B.', PERSONA_VOICE_PROFILES['moss-verdin'])
    await first
    await second
    expect(kokoro.calls.map((c) => (c.persona as { id: string }).id)).toEqual(['avatar', 'moss-verdin'])
    const third = tts.enqueueSynthesize('C.', PERSONA_VOICE_PROFILES.avatar)
    tts.cancelTtsQueue()
    expect(await third).toBeNull()
  })
})
