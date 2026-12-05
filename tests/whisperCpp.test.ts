import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { parsePcm16Wav } from '@shared/audio/wav'
import { createWhisperStt, parseWhisperStdout, whisperArgs } from '../src/main/voice/whisperCpp'
import { voicedBurst } from './helpers/voiceSynth'

// Fake whisper-cli: copies the WAV it was given (to inspect format) and prints a transcript.
let dir = ''
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ordis-whisper-'))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

function fakeCli(body: string): string {
  const bin = join(dir, 'whisper-cli')
  writeFileSync(bin, `#!/bin/sh\n${body}\n`)
  chmodSync(bin, 0o755)
  return bin
}

describe('whisper.cpp adapter', () => {
  it('builds English, no-timestamp, quiet args (GPU/Metal left at the default)', () => {
    const args = whisperArgs('/m/ggml-base.en.bin', '/tmp/a.wav', 4)
    expect(args).toEqual(['-m', '/m/ggml-base.en.bin', '-f', '/tmp/a.wav', '-l', 'en', '-nt', '-np', '-t', '4'])
    expect(args).not.toContain('-ng')
  })

  it('joins segment lines', () => {
    expect(parseWhisperStdout('\n Set a timer\n for five minutes.\n\n')).toBe('Set a timer for five minutes.')
  })

  it('writes a 16 kHz mono 16-bit WAV, returns stdout text, and deletes the scratch file', async () => {
    const copy = join(dir, 'seen.wav')
    // $4 is the -f value in whisperArgs order (-m M -f FILE ...)
    const bin = fakeCli(`cp "$4" "${copy}"\necho " What timers are running?"`)
    const scratch = join(dir, 'scratch')
    const stt = createWhisperStt({ bin, model: join(dir, 'model.bin'), scratchDir: scratch, threads: 1 })
    const text = await stt(voicedBurst(500))
    expect(text).toBe('What timers are running?')
    const wav = parsePcm16Wav(readFileSync(copy))
    expect(wav.sampleRate).toBe(16_000)
    expect(wav.channels).toBe(1)
    expect(wav.pcm.length).toBe(8000)
    expect(readdirSync(scratch)).toEqual([])
  })

  it('rejects on non-zero exit and still deletes the scratch file', async () => {
    const bin = fakeCli('echo boom >&2\nexit 3')
    const scratch = join(dir, 'scratch')
    const stt = createWhisperStt({ bin, model: 'x', scratchDir: scratch })
    await expect(stt(voicedBurst(100))).rejects.toThrow(/exited 3/)
    expect(existsSync(scratch) ? readdirSync(scratch) : []).toEqual([])
  })

  it('kills a hung whisper-cli at the timeout', async () => {
    const bin = fakeCli('sleep 5')
    const stt = createWhisperStt({ bin, model: 'x', scratchDir: join(dir, 's'), timeoutMs: 200 })
    await expect(stt(voicedBurst(100))).rejects.toThrow(/timed out/)
  })
})
