import { describe, expect, it } from 'vitest'
import {
  formatSpeechDebug,
  logSpeechDebug,
  SPEECH_DEBUG_ENV,
  speechDebugEnabled,
  type SentenceTiming
} from '../src/shared/voice/speechDebug'
import { SpeechQueue, type PlayHandle, type SpeechPcm } from '../src/shared/voice/speechQueue'

const RATE = 24_000
const SECRET = 'OperatorSecretPhraseMustNeverAppear'

function clip(_tag: number, samples = RATE): SpeechPcm {
  return { sampleRate: RATE, pcm: new Int16Array(samples).fill(1) }
}

const sample: SentenceTiming = { index: 2, synthMs: 842.4, audioMs: 2100.2, gapMs: 35.6 }

const tick = async (n = 8): Promise<void> => {
  for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r))
}

describe('ORDIS_SPEECH_DEBUG', () => {
  it('is off by default and only enables for 1/true/yes', () => {
    expect(speechDebugEnabled({})).toBe(false)
    expect(speechDebugEnabled({ [SPEECH_DEBUG_ENV]: undefined })).toBe(false)
    expect(speechDebugEnabled({ [SPEECH_DEBUG_ENV]: '' })).toBe(false)
    expect(speechDebugEnabled({ [SPEECH_DEBUG_ENV]: '0' })).toBe(false)
    expect(speechDebugEnabled({ [SPEECH_DEBUG_ENV]: '1' })).toBe(true)
    expect(speechDebugEnabled({ [SPEECH_DEBUG_ENV]: 'true' })).toBe(true)
    expect(speechDebugEnabled({ [SPEECH_DEBUG_ENV]: 'YES' })).toBe(true)
  })

  it('is silent when the flag is off, and logs index and timings with no content when on', () => {
    const off: string[] = []
    logSpeechDebug(sample, {}, (line) => off.push(line))
    expect(off).toEqual([])

    const on: string[] = []
    logSpeechDebug(sample, { [SPEECH_DEBUG_ENV]: '1' }, (line) => on.push(line))
    expect(on).toEqual(['[speech] sentence=2 synth_ms=842 audio_ms=2100 gap_ms=36'])
    expect(formatSpeechDebug(sample)).toBe(on[0])
    expect(formatSpeechDebug(sample)).toMatch(/^\[speech\] sentence=\d+ synth_ms=\d+ audio_ms=\d+ gap_ms=\d+$/)
  })

  it('queue timings never include sentence text, even when the flag is on', async () => {
    const lines: string[] = []
    let clock = 1_000
    let finish = (): void => undefined
    const queue = new SpeechQueue({
      now: () => clock,
      synth: async () => {
        clock += 40
        return clip(1, RATE)
      },
      play: () => {
        const done = new Promise<void>((resolve) => {
          finish = () => {
            clock += 50
            resolve()
          }
        })
        return { done, stop: () => finish() } satisfies PlayHandle
      },
      onTiming: (t) => logSpeechDebug(t, { [SPEECH_DEBUG_ENV]: '1' }, (line) => lines.push(line))
    })
    queue.enqueue(SECRET)
    await tick()
    expect(lines).toEqual(['[speech] sentence=1 synth_ms=40 audio_ms=1000 gap_ms=0'])
    queue.enqueue('A second sentence is long enough.')
    await tick()
    expect(lines).toHaveLength(1) // first clip still playing
    finish()
    await tick()
    expect(lines[1]).toMatch(/^\[speech\] sentence=2 synth_ms=40 audio_ms=1000 gap_ms=\d+$/)
    // s2 was already synthesized while s1 played, so gap_ms is 0 (pipeline kept up)
    expect(lines[1]).toBe('[speech] sentence=2 synth_ms=40 audio_ms=1000 gap_ms=0')
    expect(lines.join('\n')).not.toContain(SECRET)
    expect(lines.join('\n')).not.toMatch(/Operator|Phrase|MustNever|second sentence/)
  })
})
