import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { writePcm16Wav } from '@shared/audio/wav'
import type * as TtsModule from '../src/main/tts'

// Behavioral check of the Kokoro -> espeak-ng fallback with a stub kokoro module and a fake
// `espeak-ng` script on PATH. No model download, no real audio device, no network.
const kokoro = vi.hoisted(() => ({
  ready: false,
  result: null as { sampleRate: number; pcm: Int16Array } | null,
  calls: 0
}))
vi.mock('../src/main/kokoro', () => ({
  kokoroReady: () => kokoro.ready,
  warmupKokoro: () => undefined,
  synthesizeKokoro: async () => {
    kokoro.calls += 1
    return kokoro.result
  }
}))

let dir = ''
const savedPath = process.env.PATH

function installFakeEspeak(stdoutFile: string | null): void {
  const bin = join(dir, 'bin')
  mkdirSync(bin, { recursive: true })
  const body = stdoutFile
    ? `#!/bin/sh\nif [ "$1" = "--version" ]; then echo fake; exit 0; fi\ncat '${stdoutFile}'\n`
    : '#!/bin/sh\nif [ "$1" = "--version" ]; then echo fake; exit 0; fi\nprintf x\n'
  writeFileSync(join(bin, 'espeak-ng'), body)
  chmodSync(join(bin, 'espeak-ng'), 0o755)
  process.env.PATH = `${bin}${delimiter}${savedPath ?? ''}`
}

async function loadTts(): Promise<typeof TtsModule> {
  vi.resetModules()
  return import('../src/main/tts')
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ordis-tts-'))
  vi.spyOn(process, 'cwd').mockReturnValue(dir) // keeps a vendored vendor/voice from shadowing the stub
  kokoro.ready = false
  kokoro.result = null
  kokoro.calls = 0
})
afterEach(() => {
  vi.restoreAllMocks()
  process.env.PATH = savedPath
  rmSync(dir, { recursive: true, force: true })
})

describe('steward TTS fallback', () => {
  it('uses Kokoro when it is ready and returns audio', async () => {
    kokoro.ready = true
    kokoro.result = { sampleRate: 24000, pcm: new Int16Array(64).fill(7) }
    const { synthesizeRadio } = await loadTts()
    const out = await synthesizeRadio('Operator.')
    expect(out).toEqual(kokoro.result)
    expect(kokoro.calls).toBe(1)
  })

  it('falls back to espeak-ng when Kokoro is ready but synthesis misses', async () => {
    const wavFile = join(dir, 'speech.wav')
    const pcm = Int16Array.from({ length: 2205 }, (_, i) => Math.round(Math.sin(i / 6) * 8000))
    writeFileSync(wavFile, writePcm16Wav(pcm, 22050))
    installFakeEspeak(wavFile)
    kokoro.ready = true
    kokoro.result = null
    const { synthesizeRadio, ttsAvailable } = await loadTts()
    const out = await synthesizeRadio('Operator, the timer is complete.')
    expect(kokoro.calls).toBe(1)
    expect(out).not.toBeNull()
    expect(out!.sampleRate).toBe(22050)
    expect(out!.pcm.length).toBe(pcm.length)
    expect(out!.pcm.some((v) => v !== 0)).toBe(true)
    expect(ttsAvailable()).toBe(true)
  })

  it('returns null, not a throw, when espeak-ng emits unusable audio', async () => {
    installFakeEspeak(null)
    const { synthesizeRadio } = await loadTts()
    await expect(synthesizeRadio('Operator.')).resolves.toBeNull()
  })

  it('skips synthesis for blank text', async () => {
    kokoro.ready = true
    const { synthesizeRadio, enqueueSynthesize } = await loadTts()
    await expect(synthesizeRadio('   ')).resolves.toBeNull()
    await expect(enqueueSynthesize('')).resolves.toBeNull()
    expect(kokoro.calls).toBe(0)
  })
})
