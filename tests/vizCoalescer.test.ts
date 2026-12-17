import { describe, expect, it } from 'vitest'
import { Coalescer, VIZ_FRAME_INTERVAL_MS, VIZ_FRAME_MAX_BYTES } from '../src/main/viz/coalescer'
import type { VizEvent } from '../src/main/viz/redactor'

/** Manual clock + timer queue so rate checks are exact. */
function harness(opts: { maxQueue?: number; maxBytes?: number; writeOk?: () => boolean } = {}) {
  let now = 0
  const timers: Array<{ at: number; fn: () => void }> = []
  const lines: Array<{ at: number; line: string }> = []
  const c = new Coalescer({
    write: (line) => {
      lines.push({ at: now, line })
      return opts.writeOk ? opts.writeOk() : true
    },
    now: () => now,
    setTimer: (fn, ms) => {
      const t = { at: now + ms, fn }
      timers.push(t)
      return t
    },
    clearTimer: (h) => {
      const i = timers.indexOf(h as { at: number; fn: () => void })
      if (i >= 0) timers.splice(i, 1)
    },
    ...(opts.maxQueue ? { maxQueue: opts.maxQueue } : {}),
    ...(opts.maxBytes ? { maxBytes: opts.maxBytes } : {})
  })
  const advance = (ms: number): void => {
    const end = now + ms
    for (;;) {
      timers.sort((a, b) => a.at - b.at)
      const next = timers[0]
      if (!next || next.at > end) break
      timers.shift()
      now = next.at
      next.fn()
    }
    now = end
  }
  return { c, lines, advance, setNow: (t: number) => (now = t), get now() { return now } }
}

const tool = (i: number): VizEvent => ({ k: 'tool', tool: 'read_text_file', fx: 'read', d: 'allowed-read', ok: i % 2 === 0, ms: 25 })

describe('viz coalescer', () => {
  it('defaults: 34 ms interval (<= 30 Hz) and 4096-byte frames', () => {
    expect(VIZ_FRAME_INTERVAL_MS).toBe(34)
    expect(1000 / VIZ_FRAME_INTERVAL_MS).toBeLessThanOrEqual(30)
    expect(VIZ_FRAME_MAX_BYTES).toBe(4096)
  })

  it('rate cap: a 10 s flood at 1 kHz produces <= 30 frames per second', () => {
    const h = harness({ maxQueue: 100000 })
    for (let ms = 0; ms < 10000; ms++) {
      h.c.push(tool(ms))
      h.advance(1)
    }
    h.advance(200)
    const times = h.lines.map((l) => l.at)
    for (let i = 1; i < times.length; i++) expect(times[i]! - times[i - 1]!).toBeGreaterThanOrEqual(34)
    // Any 1000 ms window holds at most 30 frames.
    for (let i = 0; i < times.length; i++) expect(times.filter((t) => t >= times[i]! && t < times[i]! + 1000).length).toBeLessThanOrEqual(30)
  })

  it('size cap: every frame is <= 4096 UTF-8 bytes including the newline, and NDJSON-valid', () => {
    const h = harness({ maxQueue: 100000 })
    for (let i = 0; i < 5000; i++) h.c.push(tool(i))
    h.advance(60000)
    expect(h.lines.length).toBeGreaterThan(10)
    let events = 0
    for (const { line } of h.lines) {
      expect(Buffer.byteLength(line, 'utf8')).toBeLessThanOrEqual(4096)
      expect(line.endsWith('\n')).toBe(true)
      expect(line.indexOf('\n')).toBe(line.length - 1)
      const f = JSON.parse(line) as { v: number; ev: unknown[] }
      expect(f.v).toBe(1)
      events += f.ev.length
    }
    expect(events).toBe(5000)
  })

  it('drop-oldest under backpressure: bounded queue keeps the newest events and reports drops', () => {
    let ok = false
    const h = harness({ maxQueue: 8, writeOk: () => ok })
    h.c.push({ k: 'persona', p: 'ordis' })
    h.advance(40) // first write returns false -> blocked
    for (let i = 0; i < 50; i++) h.c.push({ k: 'tool', tool: 'list_dir', fx: 'read', d: 'allowed-read', ok: true, ms: i < 49 ? 0 : 6400 })
    expect(h.c.pending).toBe(8)
    h.advance(1000)
    expect(h.lines.length).toBe(1) // still blocked
    ok = true
    h.c.resume()
    h.advance(100)
    const last = JSON.parse(h.lines[h.lines.length - 1]!.line) as { drop: number; ev: Array<{ ms: number }> }
    expect(last.drop).toBe(42)
    expect(last.ev.length).toBe(8)
    expect(last.ev[7]!.ms).toBe(6400) // newest survived
    expect(h.c.stats.dropped).toBe(42)
  })

  it('token events merge into one cadence event per frame (counts re-bucketed)', () => {
    const h = harness()
    for (let i = 0; i < 5; i++) h.c.push({ k: 'tok', n: 1, gap: 50 })
    h.c.push({ k: 'tok', n: 1, gap: 25 })
    h.advance(50)
    const f = JSON.parse(h.lines[0]!.line) as { ev: VizEvent[] }
    expect(f.ev).toEqual([{ k: 'tok', n: 4, gap: 25 }])
  })

  it('an event that can never fit is dropped, not split', () => {
    const h = harness({ maxBytes: 60 })
    h.c.push({ k: 'mem', mode: 'ranked', total: 16, items: Array.from({ length: 8 }, (_, i) => ({ id: String(i).repeat(16), s: 1 })) })
    h.c.push({ k: 'tier', tier: 'local' })
    h.advance(100)
    expect(h.lines.length).toBe(1)
    expect(JSON.parse(h.lines[0]!.line).ev).toEqual([{ k: 'tier', tier: 'local' }])
    expect(h.c.stats.oversize).toBe(1)
  })

  it('flush() writes everything queued; stop() clears timers and ignores later pushes', () => {
    const h = harness({ maxQueue: 1000 })
    for (let i = 0; i < 300; i++) h.c.push(tool(i))
    h.c.flush()
    const n = h.lines.length
    expect(h.c.pending).toBe(0)
    h.c.stop()
    h.c.push(tool(1))
    h.advance(1000)
    expect(h.lines.length).toBe(n)
  })
})
