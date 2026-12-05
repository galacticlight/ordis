import { describe, expect, it, vi } from 'vitest'
import { processUtterance } from '@shared/voice/pipeline'
import { normalizeTranscript, isUsableTranscript } from '@shared/voice/transcript'
import { createEnergyVad } from '@shared/voice/vad'
import { PttSession } from '@shared/voice/ptt'
import { LatencyTracker, percentile, summarize } from '@shared/voice/latency'
import { FIXTURE_FORMAT, parseManifest, wordErrorRate } from '@shared/voice/fixtures'
import { createVoiceIn } from '../src/main/voice/voiceIn'
import { join, silence, voicedBurst } from './helpers/voiceSynth'

function clock(start = 10_000): { now: () => number; advance: (ms: number) => void } {
  let t = start
  return { now: () => t, advance: (ms) => (t += ms) }
}

describe('processUtterance', () => {
  it('trims with VAD, transcribes only the speech span, and back-dates end of speech', async () => {
    const pcm = join(silence(300), voicedBurst(800), silence(500))
    const c = clock()
    const stt = vi.fn(async (trimmed: Float32Array) => {
      c.advance(120)
      expect(trimmed.length).toBeLessThan(pcm.length)
      return ' Set a timer for five minutes. '
    })
    const result = await processUtterance(pcm, c.now(), { vad: createEnergyVad(), stt, now: c.now })
    expect(result.kind).toBe('transcript')
    if (result.kind !== 'transcript') return
    expect(result.text).toBe('Set a timer for five minutes.')
    const trailing = result.marks.releaseAt - result.marks.endOfSpeechAt
    expect(trailing).toBeGreaterThan(450)
    expect(trailing).toBeLessThan(550)
    expect(result.marks.sttDoneAt - result.marks.vadDoneAt).toBe(120)
  })

  it('never calls STT or chat when VAD hears nothing', async () => {
    const stt = vi.fn(async () => 'should not happen')
    const result = await processUtterance(silence(1200), 0, { vad: createEnergyVad(), stt, now: () => 0 })
    expect(result).toMatchObject({ kind: 'no-speech', reason: 'vad' })
    expect(stt).not.toHaveBeenCalled()
  })

  it('treats whisper non-speech tags as no speech', async () => {
    const result = await processUtterance(join(silence(200), voicedBurst(600)), 0, {
      vad: createEnergyVad(),
      stt: async () => ' [BLANK_AUDIO] ',
      now: () => 0
    })
    expect(result).toMatchObject({ kind: 'no-speech', reason: 'empty-transcript' })
  })
})

describe('transcript cleanup', () => {
  it('drops whisper tags and keeps words', () => {
    expect(normalizeTranscript(' (music) Hello [BLANK_AUDIO] Ordis *cough*')).toBe('Hello Ordis')
    expect(isUsableTranscript('...')).toBe(false)
    expect(isUsableTranscript('Hi.')).toBe(true)
  })
})

describe('PttSession', () => {
  it('only accepts audio between begin and end, caps length, and drops on cancel', () => {
    const s = new PttSession(1000)
    s.push(new Float32Array(10))
    expect(s.capturedSamples).toBe(0)
    expect(s.begin()).toBe(true)
    expect(s.begin()).toBe(false)
    s.push(new Float32Array(600))
    s.push(new Float32Array(600))
    expect(s.truncated).toBe(true)
    const pcm = s.end()!
    expect(pcm.length).toBe(1000)
    expect(s.state).toBe('processing')
    s.done()
    s.begin()
    s.push(new Float32Array(50))
    s.cancel()
    expect(s.end()).toBeNull()
  })
})

describe('latency tracking', () => {
  it('measures end-of-speech to first audio once per turn', () => {
    const t = new LatencyTracker()
    expect(t.markFirstAudio(5)).toBeNull()
    t.start({ endOfSpeechAt: 1000, releaseAt: 1300, sttDoneAt: 1700 })
    expect(t.markFirstAudio(2100)!.eosToAudioMs).toBe(1100)
    expect(t.markFirstAudio(2500)).toBeNull()
  })

  it('summarizes with nearest-rank percentiles', () => {
    const s = summarize([5, 1, 4, 2, 3, Number.NaN])
    expect(s).toMatchObject({ n: 5, min: 1, median: 3, max: 5, mean: 3 })
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 90)).toBe(9)
    expect(summarize([]).n).toBe(0)
  })
})

describe('fixture manifest', () => {
  const good = { format: FIXTURE_FORMAT, source: 'm1-recorded', utterances: [{ id: 'u01', file: 'u01.wav', text: 'hello' }] }
  it('accepts the documented format', () => {
    expect(parseManifest(JSON.stringify(good)).utterances).toHaveLength(1)
  })
  it('rejects bad format, paths, and duplicates', () => {
    expect(() => parseManifest(JSON.stringify({ ...good, format: 'x' }))).toThrow()
    expect(() => parseManifest(JSON.stringify({ ...good, utterances: [{ id: 'a', file: '../a.wav', text: '' }] }))).toThrow()
    expect(() => parseManifest(JSON.stringify({ ...good, utterances: [good.utterances[0], good.utterances[0]] }))).toThrow()
  })
  it('computes word error rate', () => {
    expect(wordErrorRate('Set a timer for five minutes.', 'set a timer for five minutes')).toBe(0)
    expect(wordErrorRate('remind me to stretch', 'remind me stretch')).toBeCloseTo(0.25)
  })
})

describe('createVoiceIn (main orchestration with mocks)', () => {
  function rig(opts: { released: boolean; setting: boolean; engines?: boolean }) {
    const c = clock()
    const statuses: string[] = []
    const captions: string[] = []
    const logs: string[] = []
    const chat = vi.fn(async () => undefined)
    const vi_ = createVoiceIn({
      voiceInSetting: () => opts.setting,
      released: opts.released,
      loadVad: async () => (opts.engines === false ? null : createEnergyVad()),
      loadStt: () => (opts.engines === false ? null : async () => 'what timers'),
      onStatus: (s) => statuses.push(s),
      onCaption: (t) => captions.push(t),
      onTranscript: chat,
      now: c.now,
      log: (l) => logs.push(l)
    })
    return { c, statuses, captions, logs, chat, vi: vi_ }
  }

  it('refuses to start while unreleased even if the setting says on', async () => {
    const r = rig({ released: false, setting: true })
    expect(await r.vi.start()).toBe(false)
    r.vi.chunk(voicedBurst(500))
    expect(await r.vi.end()).toBeNull()
    expect(r.chat).not.toHaveBeenCalled()
  })

  it('fails closed when models are missing', async () => {
    const r = rig({ released: true, setting: true, engines: false })
    expect(await r.vi.start()).toBe(false)
    expect(r.captions[0]).toMatch(/listening models are missing/)
  })

  it('feeds the transcript into chat and logs end-of-speech to first audio without the transcript', async () => {
    const r = rig({ released: true, setting: true })
    expect(await r.vi.start()).toBe(true)
    expect(r.vi.isCapturing()).toBe(true)
    r.vi.chunk(join(silence(200), voicedBurst(700)))
    r.vi.chunk(silence(400))
    r.vi.chunk('not audio')
    await r.vi.end()
    expect(r.chat).toHaveBeenCalledWith('what timers')
    expect(r.statuses).toEqual(['listening', 'thinking'])
    r.c.advance(350)
    r.vi.noteAudioStarted()
    const line = r.logs.find((l) => l.includes('first TTS audio'))!
    expect(line).toMatch(/end-of-speech to first TTS audio (7[0-9]{2}|8[0-9]{2}) ms/)
    expect(r.logs.join('\n')).not.toContain('what timers')
  })
})
