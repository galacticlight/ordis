/**
 * Ordered, cancelable, gapless-when-possible speech queue (G6 sentence-by-sentence TTS).
 *
 * enqueue(sentence) starts synthesis right away (a bounded number of sentences ahead of playback)
 * and playback starts as soon as the FIRST sentence is ready; later sentences synthesize while
 * earlier ones play. Sentences that are already synthesized when the player frees up are joined
 * into one buffer so there is no player restart gap between them. cancel() stops the player,
 * drops everything queued and invalidates in-flight synthesis (hook for barge-in).
 * Pure orchestration: synthesis and playback are injected. No I/O, no network.
 */
import type { SentenceTiming } from './speechDebug'
export type { SentenceTiming } from './speechDebug'
export interface SpeechPcm {
  sampleRate: number
  pcm: Int16Array
}

export interface PlayHandle {
  /** Resolves when playback ends (naturally or after stop()). Must not reject. */
  done: Promise<void>
  stop: () => void
}

export interface PlayInfo {
  pcm: SpeechPcm
  /** How many queued sentences were joined into this buffer. */
  sentences: number
  /** True for the first buffer after the queue was idle or cancelled (first audio of a turn). */
  firstOfTurn: boolean
  /** False when no native player could start; caller may fall back to another output. */
  started: boolean
}

export interface SpeechQueueDeps {
  synth: (text: string) => Promise<SpeechPcm | null>
  /** Return null when no player could start. */
  play: (pcm: SpeechPcm) => PlayHandle | null
  /** Called by cancel() so the synthesizer can drop its own queue (tts.ts cancelTtsQueue). */
  cancelSynth?: () => void
  onPlay?: (info: PlayInfo) => void
  onSkip?: (text: string, reason: 'synth-failed' | 'no-player') => void
  /** Unexpected player-loop failures (runPlayer is otherwise fire-and-forget). */
  onError?: (error: unknown) => void
  /** Per-sentence synth/audio/gap timings; no text. Used by ORDIS_SPEECH_DEBUG. */
  onTiming?: (timing: SentenceTiming) => void
  now?: () => number
  /** Sentences allowed to be synthesized (or in synthesis) ahead of the one playing. Default 2. */
  lookahead?: number
}

interface Item {
  text: string
  epoch: number
  started: boolean
  settled: boolean
  result: SpeechPcm | null
  synthStartedAt: number
  synthMs: number
  ready: Promise<void>
  markReady: () => void
}

/**
 * Enqueue handle scoped to one reply. It is valid until the queue is cancelled; after that the
 * reply it belonged to is stale and anything it tries to enqueue is silently dropped, so a late
 * chunk from an older or cancelled stream cannot speak over a newer one.
 */
export interface SpeechStream {
  /** False once cancel() has run since this stream began. */
  readonly active: boolean
  /** Enqueue a sentence for this stream. Returns false (and does nothing) when the stream is stale. */
  enqueue: (text: string) => boolean
}

export function concatPcm(parts: readonly SpeechPcm[]): SpeechPcm {
  const first = parts[0]
  if (!first) return { sampleRate: 16_000, pcm: new Int16Array(0) }
  let total = 0
  for (const p of parts) total += p.pcm.length
  const pcm = new Int16Array(total)
  let at = 0
  for (const p of parts) {
    pcm.set(p.pcm, at)
    at += p.pcm.length
  }
  return { sampleRate: first.sampleRate, pcm }
}

export class SpeechQueue {
  private items: Item[] = []
  private epoch = 0
  private loopEpoch = -1
  private current: PlayHandle | null = null
  private turnOpen = false
  private idleWaiters: Array<() => void> = []
  private readonly lookahead: number
  private readonly now: () => number
  private sentenceIndex = 0
  private lastPlayEndAt: number | null = null

  constructor(private readonly deps: SpeechQueueDeps) {
    this.lookahead = Math.max(0, deps.lookahead ?? 2)
    this.now = deps.now ?? (() => Date.now())
  }

  /** Sentences waiting or playing. */
  get size(): number {
    return this.items.length + (this.current ? 1 : 0)
  }

  /**
   * Open an enqueue handle bound to the current cancel generation. A cancel() (new reply, barge-in,
   * voice-out turned off) makes every earlier stream stale.
   */
  beginStream(): SpeechStream {
    const generation = this.epoch
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const self = this
    return {
      get active(): boolean {
        return generation === self.epoch
      },
      enqueue: (text: string): boolean => {
        if (generation !== this.epoch) return false
        this.enqueue(text)
        return true
      }
    }
  }

  enqueue(text: string): void {
    const trimmed = text.trim()
    if (!trimmed) return
    let markReady = (): void => undefined
    const ready = new Promise<void>((resolve) => {
      markReady = resolve
    })
    this.items.push({ text: trimmed, epoch: this.epoch, started: false, settled: false, result: null, synthStartedAt: 0, synthMs: 0, ready, markReady })
    this.pumpSynth()
    this.kickPlayer()
  }

  /** Resolves when everything queued so far has finished playing (or was cancelled). */
  idle(): Promise<void> {
    if (this.size === 0) return Promise.resolve()
    return new Promise((resolve) => this.idleWaiters.push(resolve))
  }

  private notifyIdle(): void {
    if (this.size > 0) return
    const waiters = this.idleWaiters
    this.idleWaiters = []
    for (const w of waiters) w()
  }

  cancel(): void {
    this.epoch += 1
    const dropped = this.items
    this.items = []
    this.turnOpen = false
    this.sentenceIndex = 0
    this.lastPlayEndAt = null
    for (const item of dropped) item.markReady()
    const handle = this.current
    this.current = null
    try {
      handle?.stop()
    } catch {
      // stopping a player that already exited is fine
    }
    this.deps.cancelSynth?.()
    this.notifyIdle()
  }

  private pumpSynth(): void {
    let ahead = 0
    for (const item of this.items) {
      if (item.started) {
        if (!item.settled || item.result) ahead += 1
        continue
      }
      if (ahead >= this.lookahead) break
      this.startSynth(item)
      ahead += 1
    }
  }

  private startSynth(item: Item): void {
    item.started = true
    item.synthStartedAt = this.now()
    void this.deps
      .synth(item.text)
      .catch(() => null)
      .then((result) => {
        item.settled = true
        item.synthMs = this.now() - item.synthStartedAt
        item.result = item.epoch === this.epoch ? result : null
        item.markReady()
        if (item.epoch === this.epoch) this.pumpSynth()
      })
  }

  private emitTimings(batch: readonly Item[], firstGapMs: number): void {
    if (!this.deps.onTiming) return
    for (let i = 0; i < batch.length; i++) {
      const item = batch[i]!
      const clip = item.result
      const audioMs = clip && clip.sampleRate > 0 ? (clip.pcm.length / clip.sampleRate) * 1000 : 0
      this.sentenceIndex += 1
      this.deps.onTiming({
        index: this.sentenceIndex,
        synthMs: item.synthMs,
        audioMs,
        gapMs: i === 0 ? firstGapMs : 0
      })
    }
  }

  /** Run an observer callback; a throw is reported to onError and never escapes into the player loop. */
  private safely(fn: () => void): void {
    try {
      fn()
    } catch (error) {
      try {
        this.deps.onError?.(error)
      } catch {
        // onError must not take down the queue
      }
    }
  }

  /** Start or resume the player loop; rejections are logged and the loop can restart. */

  private kickPlayer(): void {
    void this.runPlayer().catch((error) => {
      try {
        this.deps.onError?.(error)
      } catch {
        // onError must not take down the queue
      }
      // runPlayer's finally already cleared loopEpoch and kicked a successor if work remains
    })
  }

  private async runPlayer(): Promise<void> {

    if (this.loopEpoch === this.epoch) return
    const mine = this.epoch
    this.loopEpoch = mine
    try {
      while (this.epoch === mine) {
        const head = this.items[0]
        if (!head) break
        if (!head.started) this.pumpSynth()
        await head.ready
        if (this.epoch !== mine) return
        this.items.shift()
        if (!head.result) {
          this.deps.onSkip?.(head.text, 'synth-failed')
          this.pumpSynth()
          continue
        }
        const batch: Item[] = [head]
        for (;;) {
          const next = this.items[0]
          if (!next || !next.settled) break
          this.items.shift()
          if (!next.result) {
            this.deps.onSkip?.(next.text, 'synth-failed')
            continue
          }
          if (next.result.sampleRate !== head.result.sampleRate) {
            this.items.unshift(next)
            break
          }
          batch.push(next)
        }
        this.pumpSynth()
        const parts = batch.map((item) => item.result!)
        const pcm = parts.length === 1 ? parts[0]! : concatPcm(parts)
        const handle = this.deps.play(pcm)
        const firstOfTurn = !this.turnOpen
        this.turnOpen = true
        const startedAt = this.now()
        const gapMs = firstOfTurn || this.lastPlayEndAt === null ? 0 : Math.max(0, startedAt - this.lastPlayEndAt)
        // Register the handle BEFORE any observer runs, so cancel() can always stop the player even
        // if onTiming/onPlay throws. Observer failures go to onError and must not break the loop.
        if (handle) this.current = handle
        this.safely(() => this.emitTimings(batch, gapMs))
        this.safely(() => this.deps.onPlay?.({ pcm, sentences: batch.length, firstOfTurn, started: handle !== null }))
        if (!handle) {
          this.deps.onSkip?.(head.text, 'no-player')
          this.lastPlayEndAt = this.now()
          continue
        }
        try {
          await handle.done
        } catch (error) {
          this.deps.onError?.(error)
        }
        this.lastPlayEndAt = this.now()
        if (this.current === handle) this.current = null
      }
    } finally {
      if (this.loopEpoch === mine) this.loopEpoch = -1
      if (this.epoch === mine && this.items.length > 0) this.kickPlayer()
      else if (this.epoch === mine && this.items.length === 0) {
        this.turnOpen = false
        this.sentenceIndex = 0
        this.lastPlayEndAt = null
      }
      this.notifyIdle()
    }
  }
}
