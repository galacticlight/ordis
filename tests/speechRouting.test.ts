import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  VOICE_STOP_CHANNEL,
  VoiceStopper,
  applyVoiceEffect,
  cancelSpeechAndRenderer,
  clipDurationMs,
  overlaySpeakersFlag,
  routePlayback,
  startRendererTimedPlayback
} from '../src/main/speechRouting'
import { SpeechQueue, type PlayHandle, type SpeechPcm } from '../src/shared/voice/speechQueue'

const RATE = 24_000
const SLIP = 'Ordis would enjoy SCRAPPING THIS ...uh, tidying the desk, but sadly this clutter serves you. A necessary evil.'
const root = process.cwd()

function sine(samples = RATE): SpeechPcm {
  const pcm = new Int16Array(samples)
  for (let i = 0; i < samples; i++) pcm[i] = Math.round(Math.sin((2 * Math.PI * 440 * i) / RATE) * 16000)
  return { sampleRate: RATE, pcm }
}

/** A manual scheduler so no real time passes. */
function scheduler() {
  const timers: Array<{ fn: () => void; ms: number; cleared: boolean }> = []
  return {
    timers,
    setTimer: (fn: () => void, ms: number): unknown => {
      const t = { fn, ms, cleared: false }
      timers.push(t)
      return t
    },
    clearTimer: (t: unknown): void => {
      const timer = t as { cleared: boolean }
      timer.cleared = true
    },
    fire: (i = 0): void => {
      const t = timers[i]!
      if (!t.cleared) t.fn()
    }
  }
}

afterEach(() => vi.useRealTimers())

describe('F-6: the timed renderer handle has no built-in inter-sentence gap', () => {
  it('schedules exactly the clip duration', () => {
    const s = scheduler()
    expect(clipDurationMs(sine(RATE))).toBe(1000)
    startRendererTimedPlayback(sine(RATE / 2), { sendStop: () => undefined, setTimer: s.setTimer, clearTimer: s.clearTimer })
    expect(s.timers.map((t) => t.ms)).toEqual([500])
  })

  it('resolves at the clip duration on the default timer, not a millisecond later', async () => {
    vi.useFakeTimers()
    const handle = startRendererTimedPlayback(sine(RATE), { sendStop: () => undefined })
    let done = false
    void handle.done.then(() => {
      done = true
    })
    await vi.advanceTimersByTimeAsync(999)
    expect(done).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(done).toBe(true)
  })

  it('a back-to-back queue starts the next clip the moment the previous clip ends', async () => {
    vi.useFakeTimers()
    const starts: number[] = []
    const queue = new SpeechQueue({
      synth: async () => sine(RATE / 4),
      play: (clip) => {
        starts.push(Date.now())
        return startRendererTimedPlayback(clip, { sendStop: () => undefined })
      }
    })
    queue.enqueue('One.')
    await vi.advanceTimersByTimeAsync(0)
    queue.enqueue('Two.')
    await vi.advanceTimersByTimeAsync(250)
    await vi.advanceTimersByTimeAsync(0)
    expect(starts.length).toBe(2)
    expect(starts[1]! - starts[0]!).toBe(250)
  })

  it('stop() sends ordis:voice-stop, settles the handle and cancels the timer', async () => {
    const s = scheduler()
    const sent: string[] = []
    const handle = startRendererTimedPlayback(sine(), { sendStop: () => sent.push(VOICE_STOP_CHANNEL), setTimer: s.setTimer, clearTimer: s.clearTimer })
    handle.stop()
    await handle.done
    expect(sent).toEqual([VOICE_STOP_CHANNEL])
    expect(s.timers[0]!.cleared).toBe(true)
  })

  it('stop() after the timer already fired still sends ordis:voice-stop', async () => {
    const s = scheduler()
    const sent: string[] = []
    const handle = startRendererTimedPlayback(sine(), { sendStop: () => sent.push('stop'), setTimer: s.setTimer, clearTimer: s.clearTimer })
    s.fire()
    await handle.done
    handle.stop()
    expect(sent).toEqual(['stop'])
  })

  it('the channel name is the one the preload and overlay listen on', () => {
    expect(VOICE_STOP_CHANNEL).toBe('ordis:voice-stop')
    expect(readFileSync(join(root, 'src/preload/index.ts'), 'utf8')).toContain("'ordis:voice-stop'")
  })
})

describe('F-6: no double play (the speakers flag)', () => {
  it('tells the overlay to stay silent only when main already started the native player', () => {
    expect(overlaySpeakersFlag(true, false)).toBe(true)
    expect(overlaySpeakersFlag(true, true)).toBe(false)
    expect(overlaySpeakersFlag(false, true)).toBe(false)
    expect(overlaySpeakersFlag(false, false)).toBe(false)
  })
})

describe('F-6: the effect-off path is the native player, untouched', () => {
  const handle = (): PlayHandle => ({ done: Promise.resolve(), stop: () => undefined })

  it('effect off: native player only, the renderer is never started', () => {
    const native = handle()
    const startRenderer = vi.fn(handle)
    const startNative = vi.fn(() => native)
    expect(routePlayback(sine(), { effectOn: false, startRenderer, startNative })).toBe(native)
    expect(startNative).toHaveBeenCalledTimes(1)
    expect(startRenderer).not.toHaveBeenCalled()
  })

  it('effect off with no native player: returns null so the overlay plays it dry', () => {
    const startRenderer = vi.fn(handle)
    expect(routePlayback(sine(), { effectOn: false, startRenderer, startNative: () => null })).toBeNull()
    expect(startRenderer).not.toHaveBeenCalled()
  })

  it('effect on: renderer handle only, the native player is never started', () => {
    const renderer = handle()
    const startNative = vi.fn(() => handle())
    expect(routePlayback(sine(), { effectOn: true, startRenderer: () => renderer, startNative })).toBe(renderer)
    expect(startNative).not.toHaveBeenCalled()
  })

  it('effect off: the slip flutter is never applied, the very clip comes back', () => {
    const clip = sine()
    expect(applyVoiceEffect(clip, SLIP, false, 0.5)).toBe(clip)
  })

  it('effect on: only a slip sentence changes, and only inside the slip span', () => {
    const clip = sine()
    const plain = applyVoiceEffect(clip, 'Welcome back, Operator. Wonderful.', true, 0.5)
    expect(Array.from(plain.pcm)).toEqual(Array.from(clip.pcm))
    const slipped = applyVoiceEffect(clip, SLIP, true, 0.5)
    expect(slipped.sampleRate).toBe(RATE)
    expect(slipped.pcm.length).toBe(clip.pcm.length)
    expect(Array.from(slipped.pcm)).not.toEqual(Array.from(clip.pcm))
    const safety = applyVoiceEffect(clip, 'Timer set. Ordis would enjoy SCRAPPING THIS ...uh, setting it, Operator.', true, 0.5)
    expect(Array.from(safety.pcm)).toEqual(Array.from(clip.pcm))
  })
})

describe('F-5: barge-in always tells the renderer to stop', () => {
  it('effect on: sends a stop even though no handle is current (main timer already fired)', async () => {
    const s = scheduler()
    const stops: string[] = []
    const sendStop = (): number => stops.push('stop')
    let effectOn = true
    const stopper = new VoiceStopper({ effectOn: () => effectOn, sendStop })
    const queue = new SpeechQueue({
      synth: async () => sine(RATE / 10),
      play: (clip) => startRendererTimedPlayback(clip, { sendStop, setTimer: s.setTimer, clearTimer: s.clearTimer }),
      onPlay: () => stopper.noteClip(false)
    })
    queue.enqueue('One.')
    await vi.waitFor(() => expect(s.timers.length).toBe(1))
    s.fire()
    await queue.idle()
    // The queue has no current handle now, so cancel() alone would stop nothing in the renderer.
    queue.cancel()
    expect(stops).toEqual([])
    cancelSpeechAndRenderer(queue, stopper)
    expect(stops).toEqual(['stop'])
    effectOn = false
  })

  it('cancelSpeechAndRenderer cancels the queue first, then stops the renderer', () => {
    const order: string[] = []
    const stopper = new VoiceStopper({ effectOn: () => true, sendStop: () => order.push('stop') })
    cancelSpeechAndRenderer({ cancel: () => order.push('cancel') }, stopper)
    expect(order).toEqual(['cancel', 'stop'])
  })

  it('effect on: every cancel sends a stop', () => {
    const stop = vi.fn()
    const stopper = new VoiceStopper({ effectOn: () => true, sendStop: stop })
    stopper.afterCancel()
    stopper.afterCancel()
    expect(stop).toHaveBeenCalledTimes(2)
  })

  it('effect off with the native player: no stop is sent', () => {
    const stop = vi.fn()
    const stopper = new VoiceStopper({ effectOn: () => false, sendStop: stop })
    stopper.noteClip(true)
    stopper.afterCancel()
    expect(stop).not.toHaveBeenCalled()
  })

  it('effect off but the renderer played a dry fallback clip: one stop, then quiet again', () => {
    const stop = vi.fn()
    const stopper = new VoiceStopper({ effectOn: () => false, sendStop: stop })
    stopper.noteClip(false)
    stopper.afterCancel()
    stopper.afterCancel()
    expect(stop).toHaveBeenCalledTimes(1)
  })

  it('stops the renderer when the effect was switched off mid-clip', () => {
    const stop = vi.fn()
    let on = true
    const stopper = new VoiceStopper({ effectOn: () => on, sendStop: stop })
    stopper.noteClip(false)
    on = false
    stopper.afterCancel()
    expect(stop).toHaveBeenCalledTimes(1)
  })
})

describe('index.ts is wired to the tested routing', () => {
  const main = readFileSync(join(root, 'src/main/index.ts'), 'utf8')
  it('uses the routing helpers on every speech path', () => {
    expect(main).toContain("from './speechRouting'")
    expect(main).toContain('applyVoiceEffect(clip, sentence, voiceEffectOn(), settings.cephalonVoiceIntensity)')
    expect(main).toContain('effectOn: voiceEffectOn()')
    expect(main).toContain('startNative: (c) => startOsPlayback(c.pcm, c.sampleRate, app.getPath')
    expect(main).toContain('overlaySpeakersFlag(started, rendererSpeakers)')
    expect(main).toContain('voiceStopper.noteClip(speakers)')
    expect(main).toMatch(/function cancelSpeech\(\): void \{[^}]*cancelSpeechAndRenderer\(speechQueue, voiceStopper\)/)
    expect(main).toContain('new VoiceStopper({ effectOn: voiceEffectOn, sendStop: sendVoiceStop })')
  })
  it('no longer carries its own copy of the timed handle or a direct flutter call', () => {
    expect(main).not.toContain('applySlipGlitch(')
    expect(main).not.toContain('function startRendererTimedPlayback')
  })
})
