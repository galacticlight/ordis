import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import {
  classifyCitations,
  countSourceMarkers,
  makesClaim,
  replyUsesMemory,
} from '../src/main/viz/citations'
import { Coalescer, VIZ_FRAME_INTERVAL_MS, VIZ_FRAME_MAX_BYTES } from '../src/main/viz/coalescer'
import { createRedactor, type VizEvent } from '../src/main/viz/redactor'
import { VizTap } from '../src/main/viz/vizTap'
import { itemsFromMemory } from '../src/shared/memory/retrieval'
import { composeMessages } from '../src/shared/personality/engine'
import { DEFAULT_MEMORY } from '../src/shared/types'
import { demoCycle, mulberry32 } from '../src/vizWindow/demo'
import { parseEvent } from '../src/vizWindow/protocol'

// OATE-11 citation rails hook (brief 05 item 7).
const CANARY = 'CANARY_SECRET_9912'
const URL_CANARY = 'https://secret.internal/api?token=xyz'
const PATH_MAC = '/Users/operator/Desktop/private-tax-2026.xlsx'
const PATH_WS = '/srv/projects/ordis-private/notes.md'
const LEAKS = [CANARY, 'secret.internal', 'token=xyz', 'https', 'operator', 'private-tax', '/Users', '/srv/projects', 'xlsx', '.md', 'Desktop']

const memory = {
  ...DEFAULT_MEMORY,
  likes: ['jazz'],
  notes: ['keeps bonsai on the desk', CANARY + ' lives in ' + PATH_MAC, 'reads ' + URL_CANARY],
  facts: { file: PATH_WS }
}
const items = itemsFromMemory(memory)
const idOf = (needle: string): string => items.find((i) => i.text.includes(needle))!.id

const okTool = (name: string) => ({ name, ok: true, decision: 'allowed-read' })

describe('citation classification', () => {
  it('tool-backed: a successful read tool on a live tier is a grounded tool mark', () => {
    const marks = classifyCitations({ reply: 'Operator, the folder holds three notes.', tier: 'local', tools: [okTool('list_dir')], memory: null })
    expect(marks).toEqual([{ source: 'tool', verified: true, key: 'tool:list_dir', count: 1 }])
  })

  it('tool-backed: failed or denied tools do not ground; repeats of one tool are counted', () => {
    const tools = [
      { name: 'read_text_file', ok: false, decision: 'allowed-read' },
      { name: 'search_files', ok: true, decision: 'denied-bad-args' },
      okTool('list_dir'),
      okTool('list_dir')
    ]
    const marks = classifyCitations({ reply: 'Two folders, Operator.', tier: 'harbor', tools, memory: null })
    expect(marks).toEqual([{ source: 'tool', verified: true, key: 'tool:list_dir', count: 2 }])
  })

  it('tool-backed: an offline / canned reply is never tool-grounded', () => {
    const marks = classifyCitations({ reply: 'Operator, the live link is quiet.', tier: 'offline', tools: [okTool('list_dir')], memory: null })
    expect(marks.map((m) => m.source)).toEqual(['unverified'])
  })

  it('memory-backed: ranked retrieval whose item the reply echoes is a grounded memory mark', () => {
    const id = idOf('bonsai')
    const marks = classifyCitations(
      { reply: 'Your bonsai is doing well, Operator.', tier: 'local', tools: [], memory: { mode: 'ranked', items: [{ id }, { id: idOf('jazz') }] } },
      items
    )
    expect(marks).toEqual([{ source: 'memory', verified: true, key: id, count: 1 }])
  })

  it('memory-backed: injected memory the reply does not echo is not counted as a citation', () => {
    const marks = classifyCitations(
      { reply: 'The sky is clear tonight.', tier: 'local', tools: [], memory: { mode: 'ranked', items: [{ id: idOf('bonsai') }] } },
      items
    )
    expect(marks.map((m) => m.source)).toEqual(['unverified'])
  })

  it("memory-backed: 'all' mode gives one aggregate mark when the reply echoes any pasted item", () => {
    const marks = classifyCitations(
      { reply: 'Jazz again, Operator?', tier: 'local', tools: [], memory: { mode: 'all', items: items.map((i) => ({ id: i.id })) } },
      items
    )
    expect(marks).toHaveLength(1)
    expect(marks[0]).toMatchObject({ source: 'memory', verified: true })
  })

  it('explicit source markers are counted but reported unverified (claimed provenance is not checked)', () => {
    const replies = [
      'The build passed [1].',
      'It rained (source: forecast).',
      'According to the notes, tea is best.',
      'See ' + URL_CANARY + ' for details.',
      'Saved in ' + PATH_MAC + ' today.',
      'Open notes.md for the list.'
    ]
    for (const reply of replies) {
      expect(countSourceMarkers(reply), reply).toBeGreaterThan(0)
      const marks = classifyCitations({ reply, tier: 'local', tools: [], memory: null })
      expect(marks.map((m) => [m.source, m.verified]), reply).toEqual([['source', false]])
    }
    expect(countSourceMarkers('Plain words with no marker at all.')).toBe(0)
  })

  it('unverified: a claim with no tool, memory or marker; questions and empty replies emit nothing', () => {
    expect(classifyCitations({ reply: 'The capital of France is Paris.', tier: 'local', tools: [], memory: null })).toEqual([
      { source: 'unverified', verified: false, key: null, count: 1 }
    ])
    expect(classifyCitations({ reply: 'Shall I continue, Operator?', tier: 'local', tools: [], memory: null })).toEqual([])
    expect(classifyCitations({ reply: '   ', tier: 'local', tools: [], memory: null })).toEqual([])
    expect(makesClaim('Yes. Shall I continue?')).toBe(true)
  })

  it('memory echo ignores stop words and short tokens', () => {
    expect(replyUsesMemory('You are the one', 'the a of')).toBe(false)
    expect(replyUsesMemory('Bonsai!', 'keeps bonsai on the desk')).toBe(true)
  })
})

describe('citation tap: off by default', () => {
  it('with no listener, beginCitationTurn returns null and citation emits nothing', () => {
    const tap = new VizTap()
    const emit = vi.spyOn(tap, 'emit')
    expect(tap.beginCitationTurn()).toBeNull()
    tap.citation(1, { source: 'tool', verified: true, key: 'tool:list_dir', count: 1 })
    tap.retrieval({ mode: 'all', total: 1, items: [{ id: 'like:0', score: 1 }] })
    tap.tool({ name: 'list_dir', effect: 'read', decision: 'allowed-read', ok: true, ms: 1 })
    expect(emit).not.toHaveBeenCalled()
  })

  it('with a listener, the turn state collects retrieval ids and tool records without changing existing events', () => {
    const tap = new VizTap()
    const seen: unknown[] = []
    tap.on('event', (e) => seen.push(e))
    const turn = tap.beginCitationTurn()!
    expect(turn).not.toBeNull()
    tap.retrieval({ mode: 'ranked', total: 9, items: [{ id: 'note:0', score: 2 }] })
    tap.tool({ name: 'list_dir', effect: 'read', decision: 'allowed-read', ok: true, ms: 3 })
    expect(turn.memory).toEqual({ mode: 'ranked', total: 9, items: [{ id: 'note:0', score: 2 }] })
    expect(turn.tools).toEqual([{ name: 'list_dir', ok: true, decision: 'allowed-read' }])
    expect(seen).toHaveLength(2)
    const next = tap.beginCitationTurn()!
    expect(next.seq).toBe(turn.seq + 1)
    expect(next.tools).toEqual([])
  })

  it('prompts are byte-identical with and without the retrieval observer (prompt hash unchanged)', async () => {
    const { createHash } = await import('node:crypto')
    const h = (v: unknown): string => createHash('sha256').update(JSON.stringify(v)).digest('hex')
    for (const q of ['what about jazz', 'bonsai', 'hello']) {
      expect(h(composeMessages(memory, [], q, () => undefined))).toBe(h(composeMessages(memory, [], q)))
    }
  })

  it('index.ts wiring: begin before compose, classify only when active and not failed, inside try/catch', () => {
    const src = readFileSync(join(__dirname, '../src/main/index.ts'), 'utf8')
    const begin = src.indexOf('const citeTurn = vizTap.beginCitationTurn()')
    const compose = src.indexOf('const messages = composeMessages(memory, history.slice(0, -1), trimmed, vizTap.active')
    expect(begin).toBeGreaterThan(0)
    expect(compose).toBeGreaterThan(begin)
    expect(src).toContain('if (citeTurn && vizTap.active && !citeFailed) {')
    expect(src).toMatch(/if \(citeTurn && vizTap\.active && !citeFailed\) \{\s*\/\/[^\n]*\n\s*try \{/)
  })
})

function pipeline(): { tap: VizTap; lines: string[]; red: ReturnType<typeof createRedactor> } {
  const red = createRedactor(Buffer.alloc(32, 7))
  const lines: string[] = []
  const co = new Coalescer({ write: (l) => (lines.push(l), true) })
  const tap = new VizTap()
  tap.on('event', (raw) => {
    const ev = red.redact(raw)
    if (ev) co.push(ev)
  })
  return { tap, lines, red }
}

describe('citation redaction: canary leak tests', () => {
  it('canary secrets, private URLs and paths in reply, memory and tool names never reach a frame', () => {
    const { tap, lines } = pipeline()
    const turn = tap.beginCitationTurn()!
    tap.retrieval({ mode: 'ranked', total: 9, items: items.map((i) => ({ id: i.id, score: 1 })) })
    tap.tool({ name: 'read_text_file ' + PATH_WS, effect: 'read', decision: 'allowed-read', ok: true, ms: 5 })
    tap.tool({ name: CANARY, effect: 'read', decision: 'allowed-read', ok: true, ms: 5 })
    const reply = 'Operator, ' + CANARY + ' is in ' + PATH_MAC + ' and ' + PATH_WS + '; see ' + URL_CANARY + ' [1] and notes.md. Bonsai too.'
    const marks = classifyCitations({ reply, tier: 'local', tools: turn.tools, memory: turn.memory }, items)
    expect(marks.length).toBeGreaterThan(1)
    for (const m of marks) tap.citation(turn.seq, m)
    // Also feed hostile raw citation events straight into the redactor.
    const red = createRedactor(Buffer.alloc(32, 7))
    const raws: unknown[] = []
    const tap2 = new VizTap()
    tap2.on('event', (r) => raws.push(r))
    const t2 = tap2.beginCitationTurn()!
    tap2.retrieval({ mode: 'ranked', total: 9, items: items.map((i) => ({ id: i.id, score: 1 })) })
    for (const m of marks) tap2.citation(t2.seq, m)
    tap2.emit('event', { kind: 'citation', turn: 3, source: 'memory', key: PATH_MAC + CANARY, count: 1, reply, url: URL_CANARY })
    tap2.emit('event', { kind: 'citation', turn: 4, source: 'source', key: URL_CANARY, count: 2, verified: true })
    tap2.emit('event', { kind: 'citation', turn: 5, source: 'tool', key: CANARY + PATH_WS, count: 1 })
    const out: VizEvent[] = raws.map((r) => red.redact(r)).filter((e): e is VizEvent => e !== null)
    const wire = JSON.stringify(out) + lines.join('')
    for (const needle of LEAKS) expect(wire.includes(needle), 'leaked ' + needle + ' in ' + wire).toBe(false)
    const cites = out.filter((e) => e.k === 'cite')
    expect(cites.length).toBeGreaterThanOrEqual(4)
    for (const c of cites) {
      if (c.k !== 'cite') continue
      expect(Object.keys(c).sort()).toEqual(['id', 'k', 'n', 'ok', 'src', 'turn'])
      expect(c.id).toMatch(/^[0-9a-f]{16}$/)
      expect(c.turn).toMatch(/^[0-9a-f]{16}$/)
      expect(c.ok).toBe(c.src === 'tool' || c.src === 'memory')
    }
    // The 'source' mark claimed verified:true in raw input; the redactor derives ok from the category.
    expect(cites.find((c) => c.k === 'cite' && c.src === 'source')).toMatchObject({ ok: false })
  })

  it('ids are session-keyed: a different session key gives different citation ids', () => {
    const raw = { kind: 'citation', turn: 1, source: 'memory', key: 'note:0', count: 1 }
    const a = createRedactor(Buffer.alloc(32, 1)).redact(raw) as { id: string; turn: string }
    const b = createRedactor(Buffer.alloc(32, 2)).redact(raw) as { id: string; turn: string }
    expect(a.id).not.toBe(b.id)
    expect(a.turn).not.toBe(b.turn)
    expect(a.id).not.toBe(a.turn)
  })
})

describe('citation bursts: coalescer <= 30 Hz and <= 4096 B', () => {
  it('5,000 citation events in one burst: frames stay <= 4096 B, spaced >= 34 ms, queue bounded', () => {
    let now = 0
    const timers: Array<{ at: number; fn: () => void }> = []
    const lines: Array<{ at: number; line: string }> = []
    const co = new Coalescer({
      write: (line) => (lines.push({ at: now, line }), true),
      now: () => now,
      setTimer: (fn, ms) => {
        const t = { at: now + ms, fn }
        timers.push(t)
        return t
      },
      clearTimer: (h) => {
        const i = timers.indexOf(h as { at: number; fn: () => void })
        if (i >= 0) timers.splice(i, 1)
      }
    })
    const red = createRedactor(Buffer.alloc(32, 3))
    const srcs = ['tool', 'memory', 'source', 'unverified']
    for (let i = 0; i < 5000; i++) {
      const ev = red.redact({ kind: 'citation', turn: i % 50, source: srcs[i % 4], key: 'k' + i, count: i })
      co.push(ev!)
      expect(co.pending).toBeLessThanOrEqual(256)
    }
    for (let step = 0; step < 400 && (co.pending > 0 || timers.length > 0); step++) {
      timers.sort((a, b) => a.at - b.at)
      const next = timers.shift()
      if (!next) break
      now = next.at
      next.fn()
    }
    co.flush()
    expect(lines.length).toBeGreaterThan(0)
    for (const l of lines) expect(Buffer.byteLength(l.line, 'utf8')).toBeLessThanOrEqual(VIZ_FRAME_MAX_BYTES)
    for (let i = 1; i < lines.length; i++) expect(lines[i]!.at - lines[i - 1]!.at).toBeGreaterThanOrEqual(VIZ_FRAME_INTERVAL_MS)
    expect(VIZ_FRAME_INTERVAL_MS).toBeGreaterThanOrEqual(1000 / 30)
    // Overflow drops oldest and reports them.
    const drops = lines.reduce((s, l) => s + (JSON.parse(l.line) as { drop: number }).drop, 0)
    expect(drops).toBeGreaterThan(0)
  })

  it('steady stream: 200 citation events 1 ms apart never exceed 30 frames in any 1 s window', () => {
    let now = 0
    const timers: Array<{ at: number; fn: () => void }> = []
    const at: number[] = []
    const co = new Coalescer({
      write: () => (at.push(now), true),
      now: () => now,
      setTimer: (fn, ms) => {
        const t = { at: now + ms, fn }
        timers.push(t)
        return t
      },
      clearTimer: (h) => {
        const i = timers.indexOf(h as { at: number; fn: () => void })
        if (i >= 0) timers.splice(i, 1)
      }
    })
    const red = createRedactor()
    for (let i = 0; i < 200; i++) {
      co.push(red.redact({ kind: 'citation', turn: i, source: 'tool', key: 'tool:list_dir', count: 1 })!)
      const end = now + 1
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
    for (const start of at) expect(at.filter((x) => x >= start && x < start + 1000).length).toBeLessThanOrEqual(30)
  })
})

describe('citation page protocol and demo', () => {
  const turn = '0123456789abcdef'
  const id = 'fedcba9876543210'
  it('accepts well-formed cite events, re-derives ok, rejects bad ids / categories / extra text is dropped', () => {
    expect(parseEvent({ k: 'cite', turn, id, src: 'memory', ok: true, n: 1 })).toEqual({ k: 'cite', turn, id, src: 'memory', ok: true, n: 1 })
    expect(parseEvent({ k: 'cite', turn, id, src: 'unverified', ok: true, n: 1 })).toMatchObject({ ok: false })
    expect(parseEvent({ k: 'cite', turn, id, src: 'source', ok: true, n: 1, text: CANARY })).toEqual({ k: 'cite', turn, id, src: 'source', ok: false, n: 1 })
    expect(parseEvent({ k: 'cite', turn, id: PATH_MAC, src: 'tool', ok: true, n: 1 })).toBeNull()
    expect(parseEvent({ k: 'cite', turn: URL_CANARY, id, src: 'tool', ok: true, n: 1 })).toBeNull()
    expect(parseEvent({ k: 'cite', turn, id, src: CANARY, ok: true, n: 1 })).toBeNull()
    expect(parseEvent({ k: 'cite', turn, src: 'tool', ok: true, n: 1 })).toBeNull()
  })

  it('demo trace carries grounded and unverified citation marks, all accepted by the page allowlist', () => {
    const rand = mulberry32(17)
    const cites: Array<Record<string, unknown>> = []
    for (let c = 0; c < 2; c++) for (const [, ev] of demoCycle(rand, 'ordis', c)) if (ev.k === 'cite') cites.push(ev)
    expect(cites.length).toBe(6)
    expect(cites.some((e) => e.ok === true)).toBe(true)
    expect(cites.some((e) => e.ok === false)).toBe(true)
    for (const e of cites) expect(parseEvent(e)).not.toBeNull()
  })

  const dir = mkdtempSync(join(tmpdir(), 'ordis-viz-cite-'))
  afterAll(() => rmSync(dir, { recursive: true, force: true }))
  it('built ordis-viz.html contains the citation rail code and demo marks, CSP intact, no external URLs', () => {
    const out = join(dir, 'ordis-viz.html')
    execFileSync(process.execPath, ['scripts/buildVizWindow.mjs', '--out', out])
    const html = readFileSync(out, 'utf8')
    expect(html).toContain("connect-src 'none'")
    expect(html).toContain('"cite"')
    expect(html).toContain('unverified')
    const urls = html.match(/https?:\/\/[^\s"'<>)]+/g) ?? []
    const external = urls.filter((u) => !/^https?:\/\/(www\.)?(w3\.org|github\.com\/mrdoob|threejs\.org)/.test(u))
    expect(external, external.join(' ')).toEqual([])
  })
})

