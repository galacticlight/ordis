/**
 * Coalescer for the visualizer stream (XDE-17, brief 05 §2 #1, assumptions A2/A3).
 *
 * - At most one NDJSON frame per `intervalMs` (default 34 ms, so <= 30 frames per second).
 * - Each frame is at most `maxBytes` UTF-8 bytes including the trailing newline (default 4096).
 * - Bounded queue (`maxQueue` events); on overflow, or while the sink reports backpressure, the oldest
 *   events are dropped and counted in the next frame's `drop` field.
 */
import type { VizEvent } from './redactor'
import { bucketCount } from './redactor'

export interface CoalescerOptions {
  /** Writes one NDJSON line (with its trailing newline). Returns false on backpressure (stream.write semantics). */
  write: (line: string) => boolean
  intervalMs?: number
  maxBytes?: number
  maxQueue?: number
  now?: () => number
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (handle: unknown) => void
}

export const VIZ_FRAME_INTERVAL_MS = 34
export const VIZ_FRAME_MAX_BYTES = 4096
export const VIZ_QUEUE_MAX = 256

export interface VizFrame {
  v: 1
  seq: number
  drop: number
  ev: VizEvent[]
}

const utf8 = (s: string): number => Buffer.byteLength(s, 'utf8')

export class Coalescer {
  private readonly opts: Required<Omit<CoalescerOptions, 'write'>> & Pick<CoalescerOptions, 'write'>
  private queue: VizEvent[] = []
  private timer: unknown = null
  private lastFlush = -Infinity
  private blocked = false
  private stopped = false
  private seq = 0
  private dropped = 0
  /** Raw (unbucketed) token count behind a merged 'tok' event, so repeated merges do not under-count. */
  private readonly tokRaw = new WeakMap<VizEvent, number>()
  /** Totals for tests and diagnostics. */
  readonly stats = { frames: 0, events: 0, dropped: 0, oversize: 0 }

  constructor(options: CoalescerOptions) {
    this.opts = {
      intervalMs: VIZ_FRAME_INTERVAL_MS,
      maxBytes: VIZ_FRAME_MAX_BYTES,
      maxQueue: VIZ_QUEUE_MAX,
      now: () => Date.now(),
      setTimer: (fn, ms) => setTimeout(fn, ms),
      clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
      ...options
    }
  }

  push(event: VizEvent): void {
    if (this.stopped) return
    const last = this.queue[this.queue.length - 1]
    if (event.k === 'tok' && last?.k === 'tok') {
      // Token cadence merges: counts add (re-bucketed), the shorter gap wins.
      const raw = (this.tokRaw.get(last) ?? last.n) + event.n
      this.tokRaw.set(last, raw)
      last.n = bucketCount(raw) ?? last.n
      last.gap = Math.min(last.gap, event.gap)
    } else {
      this.queue.push(event)
    }
    while (this.queue.length > this.opts.maxQueue) {
      this.queue.shift()
      this.dropped++
      this.stats.dropped++
    }
    this.schedule()
  }

  /** The sink drained (stream 'drain'): resume flushing. */
  resume(): void {
    this.blocked = false
    this.schedule()
  }

  /** Write out everything queued now, ignoring the rate cap (used on toggle-off and quit). */
  flush(): void {
    while (this.queue.length > 0 && !this.blocked) this.flushOne()
  }

  stop(): void {
    this.stopped = true
    if (this.timer !== null) this.opts.clearTimer(this.timer)
    this.timer = null
    this.queue = []
  }

  get pending(): number {
    return this.queue.length
  }

  private schedule(): void {
    if (this.stopped || this.blocked || this.timer !== null || this.queue.length === 0) return
    const wait = Math.max(0, this.lastFlush + this.opts.intervalMs - this.opts.now())
    this.timer = this.opts.setTimer(() => {
      this.timer = null
      if (this.stopped || this.blocked) return
      this.flushOne()
      this.schedule()
    }, wait)
  }

  private envelope(events: VizEvent[]): string {
    const frame: VizFrame = { v: 1, seq: this.seq, drop: this.dropped, ev: events }
    return JSON.stringify(frame) + '\n'
  }

  private flushOne(): void {
    if (this.queue.length === 0) return
    const events: VizEvent[] = []
    let line = this.envelope(events)
    while (this.queue.length > 0) {
      const next = this.queue[0]!
      const candidate = this.envelope([...events, next])
      if (utf8(candidate) <= this.opts.maxBytes) {
        events.push(next)
        line = candidate
        this.queue.shift()
        continue
      }
      if (events.length === 0) {
        // A single event that can never fit is dropped rather than split.
        this.queue.shift()
        this.dropped++
        this.stats.dropped++
        this.stats.oversize++
        continue
      }
      break
    }
    if (events.length === 0) return
    this.seq++
    this.dropped = 0
    this.lastFlush = this.opts.now()
    this.stats.frames++
    this.stats.events += events.length
    const ok = this.opts.write(line)
    if (!ok) this.blocked = true
  }
}
