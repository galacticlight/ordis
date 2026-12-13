import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { writePcm16Wav } from '@shared/audio/wav'
import { splitSentences } from '../src/shared/voice/sentences'
import { SpeechQueue } from '../src/shared/voice/speechQueue'
import { playbackTimeoutMs, startOsPlayback } from '../src/main/playback'
import type * as TtsModule from '../src/main/tts'

// End-to-end on Linux with no audio device and no model: stub Kokoro, fake `espeak-ng` and fake
// `paplay` scripts on PATH. Sentence 2 misses in Kokoro so it must come out of the espeak fallback.
const kokoro = vi.hoisted(() => ({ calls: [] as string[], failOn: new Set<string>() }))
vi.mock('../src/main/kokoro', () => ({
  kokoroReady: () => true,
  warmupKokoro: () => undefined,
  synthesizeKokoro: async (text: string) => {
    kokoro.calls.push(text)
    if (kokoro.failOn.has(text)) return null
    return { sampleRate: 24000, pcm: new Int16Array(2400).fill(text.length) }
  }
}))

let dir = ''
const savedPath = process.env.PATH
const linux = process.platform === 'linux'
const repoRoot = process.cwd()

function script(name: string, body: string): void {
  const bin = join(dir, 'bin')
  mkdirSync(bin, { recursive: true })
  writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`)
  chmodSync(join(bin, name), 0o755)
  process.env.PATH = `${bin}${delimiter}${savedPath ?? ''}`
}

async function loadTts(): Promise<typeof TtsModule> {
  vi.resetModules()
  return import('../src/main/tts')
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ordis-sentence-tts-'))
  vi.spyOn(process, 'cwd').mockReturnValue(dir)
  kokoro.calls = []
  kokoro.failOn = new Set()
})
afterEach(() => {
  vi.restoreAllMocks()
  process.env.PATH = savedPath
  rmSync(dir, { recursive: true, force: true })
})

const tick = async (ms = 20): Promise<void> => {
  await new Promise((r) => setTimeout(r, ms))
}

async function until(cond: () => boolean, ms = 4000): Promise<void> {
  const end = Date.now() + ms
  while (!cond() && Date.now() < end) await tick(10)
  expect(cond()).toBe(true)
}

describe.skipIf(!linux)('sentence-by-sentence TTS (Linux)', () => {
  it('plays sentences in order through the OS player, with an espeak-ng fallback per sentence', async () => {
    const espeakWav = join(dir, 'espeak.wav')
    writeFileSync(espeakWav, writePcm16Wav(new Int16Array(2205).fill(99), 22050))
    script('espeak-ng', `if [ "$1" = "--version" ]; then echo fake; exit 0; fi\ncat '${espeakWav}'`)
    const playLog = join(dir, 'play.log')
    script('paplay', `cp "$1" "${dir}/clip-$(date +%s%N).wav"\necho played >> '${playLog}'\nsleep 0.05`)
    const reply = 'Operator, the first sentence is here. The second sentence misses in Kokoro. The third arrives last.'
    const sentences = splitSentences(reply)
    expect(sentences).toHaveLength(3)
    kokoro.failOn.add(sentences[1]!)

    const tts = await loadTts()
    const order: number[] = []
    const rates: number[] = []
    const queue = new SpeechQueue({
      synth: (s) => tts.enqueueSynthesize(s),
      cancelSynth: tts.cancelTtsQueue,
      play: (clip) => startOsPlayback(clip.pcm, clip.sampleRate, dir),
      onPlay: ({ pcm }) => {
        rates.push(pcm.sampleRate)
        order.push(pcm.pcm[0] ?? -1)
      }
    })
    for (const s of sentences) queue.enqueue(s)
    await until(() => existsSync(playLog) && readFileSync(playLog, 'utf8').split('\n').filter(Boolean).length >= 1)
    await queue.idle()
    await tick(100)

    expect(kokoro.calls).toEqual(sentences) // every sentence went through Kokoro first, in order
    // Kokoro marks each stub clip with its text length; the espeak clip is 99 at 22050 Hz.
    const flat = order.flatMap((v) => [v])
    expect(flat[0]).toBe(sentences[0]!.length)
    expect(rates).toContain(22050) // sentence 2 spoke via the espeak-ng fallback
    expect(readdirSync(join(dir, 'tts-playback'))).toEqual([]) // temp wavs cleaned up
  })

  it('cancel kills the running player immediately and drops the rest', async () => {
    script('paplay', `exec sleep 30`)
    const tts = await loadTts()
    const played: number[] = []
    const queue = new SpeechQueue({
      synth: (s) => tts.enqueueSynthesize(s),
      cancelSynth: tts.cancelTtsQueue,
      play: (clip) => startOsPlayback(clip.pcm, clip.sampleRate, dir),
      onPlay: ({ sentences }) => played.push(sentences)
    })
    queue.enqueue('Operator, this sentence is long enough to play.')
    await until(() => played.length === 1)
    queue.enqueue('Operator, this one should never be spoken at all.')
    const t0 = Date.now()
    queue.cancel()
    await queue.idle()
    expect(Date.now() - t0).toBeLessThan(2000) // not the fake player's 30 s
    await tick(100)
    expect(played).toEqual([1])
  })

  it('startOsPlayback returns null for no samples, and a stop() handle otherwise', async () => {
    script('paplay', 'exec sleep 30')
    expect(startOsPlayback(new Int16Array(0), 24000, dir)).toBeNull()
    const h = startOsPlayback(new Int16Array(100), 24000, dir)
    expect(h).not.toBeNull()
    h!.stop()
    h!.stop()
    await h!.done
  })
})

describe('playbackTimeoutMs', () => {
  it('scales with clip length but never drops below the 30 s floor', () => {
    expect(playbackTimeoutMs(24000, 24000)).toBe(30_000)
    expect(playbackTimeoutMs(24000 * 60, 24000)).toBe(70_000)
    expect(playbackTimeoutMs(10, 0)).toBe(30_000)
  })
})

describe('main-process wiring', () => {
  it('routes speak() and streamed replies through the sentence queue and cancels both player and synth', () => {
    const main = readFileSync(join(repoRoot, 'src/main/index.ts'), 'utf8')
    expect(main).toContain('new SpeechQueue(')
    expect(main).toContain('splitSentences(trimmed)')
    expect(main).toContain('const chunker = new SpeechChunker()')
    expect(main).toContain('speakLiveEnd(chunker, speech)')
    expect(main).toContain('applyLiveDelta(chunker')
    expect(main).toContain('speakLiveDelta(live.text, prefix, chunker, speech)')
    expect(main).not.toContain('liveChunker')
    expect(main).toContain('onError:')
    expect(main).toContain('logSpeechDebug')
    expect(readFileSync(join(repoRoot, 'docs/voice-in.md'), 'utf8')).toContain('ORDIS_SPEECH_DEBUG')
    expect(main).toContain('startOsPlayback')
    expect(main).toContain('voiceIn.noteAudioStarted()')
    expect(main).toMatch(/function cancelSpeech\(\): void \{[\s\S]*?cancelSpeechAndRenderer\(speechQueue, voiceStopper\)/) // queue.cancel() lives in speechRouting.ts, covered by speechRouting.test.ts
    expect(main).not.toMatch(/\n\s+cancelTtsQueue\(\)/) // only reachable through cancelSpeech
  })
})
