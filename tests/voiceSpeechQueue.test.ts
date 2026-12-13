import { describe, expect, it } from 'vitest'
import { concatPcm, SpeechQueue, type PlayHandle, type PlayInfo, type SpeechPcm } from '../src/shared/voice/speechQueue'

const RATE = 24_000

function clip(tag: number, samples = 4): SpeechPcm {
  return { sampleRate: RATE, pcm: new Int16Array(samples).fill(tag) }
}

interface Rig {
  queue: SpeechQueue
  synthCalls: string[]
  plays: Array<{ tags: number[]; handle: PlayHandle; finish: () => void }>
  infos: PlayInfo[]
  skips: Array<[string, string]>
  errors: unknown[]
  resolveSynth: (text: string, pcm: SpeechPcm | null) => void
  cancelSynthCalls: () => number
}

function rig(opts: { autoSynth?: boolean; player?: 'ok' | 'none' | 'reject-once'; lookahead?: number; onPlay?: (info: PlayInfo) => void; onTiming?: () => void } = {}): Rig {
  const synthCalls: string[] = []
  const pending = new Map<string, (pcm: SpeechPcm | null) => void>()
  const plays: Rig['plays'] = []
  const infos: PlayInfo[] = []
  const skips: Array<[string, string]> = []
  const errors: unknown[] = []
  let cancelSynth = 0
  let rejectOnce = opts.player === 'reject-once'
  const queue = new SpeechQueue({
    lookahead: opts.lookahead,
    synth: (text) => {
      synthCalls.push(text)
      if (opts.autoSynth !== false) return Promise.resolve(clip(Number(text.replace(/\D/g, '')) || 1))
      return new Promise((resolve) => pending.set(text, resolve))
    },
    play: (pcm) => {
      if (opts.player === 'none') return null
      if (rejectOnce) {
        rejectOnce = false
        const failed = Promise.reject(new Error('player failed'))
        void failed.catch(() => undefined) // the queue must also catch; this only keeps the test runner clean
        plays.push({ tags: [...new Set(pcm.pcm)], handle: { done: failed, stop: () => undefined }, finish: () => undefined })
        return { done: failed, stop: () => undefined }
      }
      let finish = (): void => undefined
      const done = new Promise<void>((resolve) => {
        finish = resolve
      })
      const handle: PlayHandle = { done, stop: () => finish() }
      plays.push({ tags: [...new Set(pcm.pcm)], handle, finish })
      return handle
    },
    onError: (error) => errors.push(error),
    cancelSynth: () => {
      cancelSynth += 1
    },
    onPlay: (info) => {
      infos.push(info)
      opts.onPlay?.(info)
    },
    onTiming: opts.onTiming,
    onSkip: (text, reason) => skips.push([text, reason])
  })
  return {
    queue,
    synthCalls,
    plays,
    infos,
    skips,
    errors,
    resolveSynth: (text, pcm) => pending.get(text)?.(pcm),
    cancelSynthCalls: () => cancelSynth
  }
}

const tick = async (n = 6): Promise<void> => {
  for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r))
}

describe('SpeechQueue', () => {
  it('starts playing as soon as sentence 1 is ready, while later ones are still synthesizing', async () => {
    const r = rig({ autoSynth: false })
    r.queue.enqueue('s1')
    r.queue.enqueue('s2')
    r.queue.enqueue('s3')
    await tick()
    expect(r.synthCalls).toEqual(['s1', 's2']) // default lookahead is 2; s3 waits
    expect(r.plays).toHaveLength(0)
    r.resolveSynth('s1', clip(1))
    await tick()
    expect(r.plays).toHaveLength(1)
    expect(r.plays[0]!.tags).toEqual([1])
    expect(r.infos[0]).toMatchObject({ sentences: 1, firstOfTurn: true, started: true })
    expect(r.synthCalls).toEqual(['s1', 's2', 's3']) // s3 starts once s1 is playing
  })

  it('keeps order even when a later sentence finishes synthesis first', async () => {
    const r = rig({ autoSynth: false })
    r.queue.enqueue('s1')
    r.queue.enqueue('s2')
    await tick()
    r.resolveSynth('s2', clip(2))
    await tick()
    expect(r.plays).toHaveLength(0)
    r.resolveSynth('s1', clip(1))
    await tick()
    // s2 was already synthesized, so it is joined behind s1 in one gapless buffer
    expect(r.plays).toHaveLength(1)
    expect(r.plays[0]!.tags).toEqual([1, 2])
    expect(r.infos[0]!.sentences).toBe(2)
  })

  it('joins already-synthesized sentences into one buffer; plays slow ones as they arrive', async () => {
    const r = rig({ autoSynth: false })
    r.queue.enqueue('s1')
    await tick()
    r.resolveSynth('s1', clip(1))
    await tick()
    expect(r.plays).toHaveLength(1)
    r.queue.enqueue('s2')
    r.queue.enqueue('s3')
    await tick()
    r.resolveSynth('s2', clip(2))
    r.resolveSynth('s3', clip(3))
    await tick()
    expect(r.plays).toHaveLength(1) // s1 still playing
    r.plays[0]!.finish()
    await tick()
    expect(r.plays).toHaveLength(2)
    expect(r.plays[1]!.tags).toEqual([2, 3])
    expect(r.infos[1]!.firstOfTurn).toBe(false)
  })

  it('caps in-flight synthesis at lookahead, not lookahead plus one', async () => {
    const r = rig({ autoSynth: false, lookahead: 1 })
    for (const t of ['s1', 's2', 's3', 's4']) r.queue.enqueue(t)
    await tick()
    expect(r.synthCalls).toEqual(['s1'])
    r.resolveSynth('s1', clip(1))
    await tick()
    expect(r.plays).toHaveLength(1)
    expect(r.synthCalls).toEqual(['s1', 's2']) // one sentence ahead of the one playing
    r.resolveSynth('s2', clip(2))
    await tick()
    expect(r.synthCalls).toEqual(['s1', 's2']) // s2 is ready but s1 is still playing
    r.plays[0]!.finish()
    await tick()
    expect(r.plays).toHaveLength(2)
    expect(r.synthCalls).toEqual(['s1', 's2', 's3']) // s2 now playing, s3 is the one ahead
  })

  it('logs runPlayer rejections and continues with the rest of the queue', async () => {
    const r = rig({ autoSynth: false, player: 'reject-once' })
    r.queue.enqueue('s1')
    r.queue.enqueue('s2')
    await tick()
    r.resolveSynth('s1', clip(1))
    await tick()
    expect(r.errors).toHaveLength(1)
    expect(String(r.errors[0])).toMatch(/player failed/)
    expect(r.plays).toHaveLength(1)
    r.resolveSynth('s2', clip(2))
    await tick()
    expect(r.plays).toHaveLength(2)
    expect(r.plays[1]!.tags).toEqual([2])
    r.plays[1]!.finish()
    await tick()
    r.queue.enqueue('s3')
    await tick()
    r.resolveSynth('s3', clip(3))
    await tick()
    expect(r.plays.at(-1)!.tags).toEqual([3])
    expect(r.infos.at(-1)).toMatchObject({ firstOfTurn: true })
  })

  it('cancel stops the player, drops queued sentences and ignores in-flight synthesis', async () => {
    const r = rig({ autoSynth: false })
    r.queue.enqueue('s1')
    r.queue.enqueue('s2')
    await tick()
    r.resolveSynth('s1', clip(1))
    await tick()
    expect(r.plays).toHaveLength(1)
    let stopped = false
    void r.plays[0]!.handle.done.then(() => {
      stopped = true
    })
    r.queue.cancel()
    await tick()
    expect(stopped).toBe(true)
    expect(r.cancelSynthCalls()).toBe(1)
    r.resolveSynth('s2', clip(2)) // late result from before the cancel
    await tick()
    expect(r.plays).toHaveLength(1)
    expect(r.queue.size).toBe(0)
    // the queue is reusable and the next turn counts as a new first-audio
    r.queue.enqueue('s3')
    await tick()
    r.resolveSynth('s3', clip(3))
    await tick()
    expect(r.plays).toHaveLength(2)
    expect(r.infos[1]).toMatchObject({ firstOfTurn: true })
  })

  it('skips a sentence whose synthesis failed and keeps going', async () => {
    const r = rig({ autoSynth: false })
    r.queue.enqueue('s1')
    r.queue.enqueue('s2')
    await tick()
    r.resolveSynth('s1', null)
    r.resolveSynth('s2', clip(2))
    await tick()
    expect(r.skips).toEqual([['s1', 'synth-failed']])
    expect(r.plays).toHaveLength(1)
    expect(r.plays[0]!.tags).toEqual([2])
  })

  it('reports started=false when no native player exists so the caller can fall back', async () => {
    const r = rig({ player: 'none' })
    r.queue.enqueue('s1')
    await tick()
    expect(r.infos[0]).toMatchObject({ started: false, firstOfTurn: true })
    expect(r.skips[0]).toEqual(['s1', 'no-player'])
  })

  it('ignores blank sentences and marks a new turn after the queue drains', async () => {
    const r = rig()
    r.queue.enqueue('   ')
    expect(r.queue.size).toBe(0)
    r.queue.enqueue('s1')
    await tick()
    r.plays[0]!.finish()
    await tick()
    r.queue.enqueue('s2')
    await tick()
    expect(r.infos.map((i) => i.firstOfTurn)).toEqual([true, true])
  })

  it('emits per-sentence timings with a zero gap for coalesced clips and a measured gap after playback', async () => {
    const timings: Array<{ index: number; synthMs: number; audioMs: number; gapMs: number }> = []
    let clock = 0
    // dedicated queue so we control the clock
    const pending = new Map<string, (pcm: SpeechPcm | null) => void>()
    const plays: Array<() => void> = []
    const queue = new SpeechQueue({
      now: () => clock,
      lookahead: 3,
      synth: (text) =>
        new Promise((resolve) => {
          pending.set(text, (pcm) => {
            clock += 10
            resolve(pcm)
          })
        }),
      play: (_pcm) => {
        let finish = (): void => undefined
        const done = new Promise<void>((resolve) => {
          finish = resolve
        })
        plays.push(() => {
          clock += 50
          finish()
        })
        return { done, stop: () => finish() }
      },
      onTiming: (t) => timings.push(t)
    })
    queue.enqueue('s1')
    queue.enqueue('s2')
    await tick()
    pending.get('s1')?.(clip(1, 2400)) // 100 ms
    pending.get('s2')?.(clip(2, 4800)) // 200 ms
    await tick()
    // s1+s2 both ready before play, so they join: s1 gap 0, s2 gap 0 (same buffer)
    expect(timings.map(({ index, audioMs, gapMs }) => ({ index, audioMs, gapMs }))).toEqual([
      { index: 1, audioMs: 100, gapMs: 0 },
      { index: 2, audioMs: 200, gapMs: 0 }
    ])
    expect(timings[0]!.synthMs).toBeGreaterThan(0)
    expect(timings[1]!.synthMs).toBeGreaterThan(0)
    queue.enqueue('s3')
    await tick()
    expect(timings).toHaveLength(2) // s3 not synthesized yet, s1 still playing
    plays[0]!()
    await tick()
    expect(timings).toHaveLength(2) // waiting for s3
    clock += 30 // pipeline delay after playback ended
    pending.get('s3')?.(clip(3, 2400))
    await tick()
    expect(timings).toHaveLength(3)
    // 30 ms idle after playback plus 10 ms to finish s3's synth, all after lastPlayEnd
    expect(timings[2]).toMatchObject({ index: 3, audioMs: 100, gapMs: 40 })
  })

  it('concatPcm joins in order', () => {
    expect([...concatPcm([clip(1, 2), clip(2, 1)]).pcm]).toEqual([1, 1, 2])
    expect(concatPcm([]).pcm.length).toBe(0)
  })

  it('keeps the player cancelable when onPlay throws, and reports the error', async () => {
    let boom = true
    const r = rig({
      onPlay: () => {
        if (boom) {
          boom = false
          throw new Error('onPlay exploded')
        }
      }
    })
    r.queue.enqueue('s1')
    r.queue.enqueue('s2')
    await tick()
    expect(r.plays).toHaveLength(1)
    expect(r.errors).toHaveLength(1)
    expect(String(r.errors[0])).toMatch(/onPlay exploded/)
    // The handle was registered before onPlay ran, so cancel() still stops it.
    let stopped = false
    void r.plays[0]!.handle.done.then(() => {
      stopped = true
    })
    expect(r.queue.size).toBeGreaterThan(0)
    r.queue.cancel()
    await tick()
    expect(stopped).toBe(true)
    expect(r.queue.size).toBe(0)
    // Lifecycle is intact: the queue plays the next turn and drains.
    r.queue.enqueue('s3')
    await tick()
    expect(r.plays).toHaveLength(2)
    r.plays[1]!.finish()
    await tick()
    await expect(r.queue.idle()).resolves.toBeUndefined()
  })

  it('does not overlap players or lose later sentences when onPlay throws', async () => {
    const r = rig({
      autoSynth: false,
      onPlay: (info) => {
        if (info.firstOfTurn) throw new Error('first onPlay fails')
      }
    })
    r.queue.enqueue('s1')
    r.queue.enqueue('s2')
    await tick()
    r.resolveSynth('s1', clip(1))
    await tick()
    expect(r.plays).toHaveLength(1)
    expect(r.errors).toHaveLength(1)
    r.resolveSynth('s2', clip(2))
    await tick()
    expect(r.plays).toHaveLength(1) // s2 waits for s1's player, as without the throw
    r.plays[0]!.finish()
    await tick()
    expect(r.plays).toHaveLength(2)
    expect(r.plays[1]!.tags).toEqual([2])
    r.plays[1]!.finish()
    await tick()
    expect(r.queue.size).toBe(0)
  })

  it('does not let an onTiming throw orphan the player either', async () => {
    const r = rig({
      onTiming: () => {
        throw new Error('timing exploded')
      }
    })
    r.queue.enqueue('s1')
    await tick()
    expect(r.plays).toHaveLength(1)
    expect(r.errors.length).toBeGreaterThan(0)
    let stopped = false
    void r.plays[0]!.handle.done.then(() => {
      stopped = true
    })
    r.queue.cancel()
    await tick()
    expect(stopped).toBe(true)
  })

  describe('streams', () => {
    it('a stream enqueues normally while it is current', async () => {
      const r = rig()
      const s = r.queue.beginStream()
      expect(s.active).toBe(true)
      expect(s.enqueue('s1')).toBe(true)
      await tick()
      expect(r.synthCalls).toEqual(['s1'])
      expect(r.plays).toHaveLength(1)
    })

    it('drops chunks from a stream after cancel()', async () => {
      const r = rig()
      const old = r.queue.beginStream()
      old.enqueue('s1')
      await tick()
      r.queue.cancel()
      expect(old.active).toBe(false)
      expect(old.enqueue('s2')).toBe(false)
      await tick()
      expect(r.synthCalls).toEqual(['s1'])
      expect(r.plays).toHaveLength(1)
      expect(r.queue.size).toBe(0)
    })

    it('a late chunk from the older reply cannot enter the newer reply', async () => {
      const r = rig()
      const older = r.queue.beginStream()
      older.enqueue('s1')
      await tick()
      r.queue.cancel() // new reply starts
      const newer = r.queue.beginStream()
      newer.enqueue('s2')
      older.enqueue('s9') // late token from the old reply
      await tick()
      expect(r.synthCalls).toEqual(['s1', 's2'])
      expect(newer.active).toBe(true)
      expect(older.active).toBe(false)
    })

    it('unscoped enqueue still works after a cancel', async () => {
      const r = rig()
      r.queue.cancel()
      r.queue.enqueue('s1')
      await tick()
      expect(r.synthCalls).toEqual(['s1'])
    })

    it('draining naturally does not make a stream stale', async () => {
      const r = rig()
      const s = r.queue.beginStream()
      s.enqueue('s1')
      await tick()
      r.plays[0]!.finish()
      await tick()
      expect(r.queue.size).toBe(0)
      expect(s.active).toBe(true)
      expect(s.enqueue('s2')).toBe(true)
    })
  })
})
