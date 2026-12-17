/**
 * ?demo=1 replay (XDE-17): a realistic synthetic NDJSON stream in the exact wire format the main-process coalescer
 * writes ({v:1,seq,drop,ev:[...]}), pushed through the same window.__ordisVizPushLine entrypoint the Swift helper
 * calls. Every id is a random 16-hex string, like a salted HMAC id; nothing here is real data.
 */
import { PAGE_PERSONAS, type PagePersona } from './palette'

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const hexId = (rand: () => number): string => {
  let s = ''
  for (let i = 0; i < 16; i++) s += Math.floor(rand() * 16).toString(16)
  return s
}

type Ev = Record<string, unknown>

/** One cycle of a turn: [secondsFromCycleStart, event]. Token cadence ~22 tok/s (assumption, box CPU first-token ~122 ms). */
export function demoCycle(rand: () => number, persona: PagePersona, cycle: number): Array<[number, Ev]> {
  const out: Array<[number, Ev]> = []
  const memPool = Array.from({ length: 18 }, () => hexId(rand))
  const pick = (n: number): string[] => {
    const ids = new Set<string>()
    while (ids.size < n) ids.add(memPool[Math.floor(rand() * memPool.length)]!)
    return [...ids]
  }
  if (cycle === 0) out.push([0.1, { k: 'persona', p: persona }])
  out.push([1.6, { k: 'tier', tier: 'local' }])
  const ranked = pick(5).map((id, i) => ({ id, s: [1, 0.875, 0.625, 0.5, 0.375][i] }))
  out.push([1.9, { k: 'mem', mode: 'ranked', total: 16, items: ranked }])
  out.push([2.15, { k: 'ft', tier: 'local', ms: 100 }])
  const tokens = (from: number, to: number) => {
    for (let t = from; t < to; t += 1 / 22) out.push([t + rand() * 0.01, { k: 'tok', n: 1, gap: 25 + Math.floor(rand() * 2) * 25 }])
  }
  tokens(2.2, 5.6)
  out.push([5.8, { k: 'tool', tool: 'read_text_file', fx: 'read', d: 'allowed-read', ok: true, ms: 50 }])
  out.push([5.85, { k: 'ref', id: hexId(rand), tool: 'read_text_file' }])
  out.push([6.6, { k: 'tool', tool: 'search_files', fx: 'read', d: 'allowed-read', ok: true, ms: 200 }])
  out.push([6.65, { k: 'ref', id: hexId(rand), tool: 'search_files' }])
  out.push([6.75, { k: 'ref', id: hexId(rand), tool: 'search_files' }])
  out.push([7.2, { k: 'mem', mode: 'ranked', total: 16, items: pick(2).map((id, i) => ({ id, s: i === 0 ? 1 : 0.5 })) }])
  tokens(7.4, 10.8)
  out.push([11.0, { k: 'tool', tool: 'list_timers', fx: 'read', d: 'allowed-read', ok: true, ms: 25 }])
  tokens(11.3, 12.9)
  // Citation rails (OATE-11): the finished reply's grounding marks, one knot each on the rail.
  const turn = hexId(rand)
  out.push([13.1, { k: 'cite', turn, id: ranked[0]!.id, src: 'memory', ok: true, n: 1 }])
  out.push([13.25, { k: 'cite', turn, id: hexId(rand), src: 'tool', ok: true, n: 2 }])
  if (cycle % 2 === 0) out.push([13.6, { k: 'cite', turn, id: hexId(rand), src: 'source', ok: false, n: 1 }])
  else out.push([13.6, { k: 'cite', turn, id: hexId(rand), src: 'unverified', ok: false, n: 1 }])
  return out.sort((a, b) => a[0] - b[0])
}

export const DEMO_CYCLE_S = 16

export interface DemoPlayer {
  stop(): void
}

/** Plays cycles forever at <= 30 frames/s, batching events per frame like the coalescer. */
export function startDemo(
  push: (line: string) => boolean,
  persona: PagePersona,
  seed = 17,
  cyclePersonas = false
): DemoPlayer {
  const rand = mulberry32(seed)
  let cycle = 0
  let events = demoCycle(rand, persona, cycle)
  let cursor = 0
  let cycleStart = performance.now()
  let seq = 0
  const timer = setInterval(() => {
    const t = (performance.now() - cycleStart) / 1000
    const batch: Ev[] = []
    while (cursor < events.length && events[cursor]![0] <= t) {
      const ev = events[cursor++]![1]
      const last = batch[batch.length - 1]
      if (ev.k === 'tok' && last?.k === 'tok') last.n = Math.min(256, (last.n as number) + 1)
      else batch.push({ ...ev })
    }
    if (batch.length > 0) push(JSON.stringify({ v: 1, seq: ++seq, drop: 0, ev: batch }))
    if (t >= DEMO_CYCLE_S) {
      cycle++
      // persona=cycle: rotate through all four personas, announcing each at the start of its cycle.
      const p = cyclePersonas ? PAGE_PERSONAS[cycle % PAGE_PERSONAS.length]! : persona
      events = demoCycle(rand, p, cycle)
      if (cyclePersonas) events = [[0, { k: 'persona', p }], ...events]
      cursor = 0
      cycleStart = performance.now()
    }
  }, 34)
  return { stop: () => clearInterval(timer) }
}
