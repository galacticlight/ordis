import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { demoCycle, mulberry32 } from '../src/vizWindow/demo'
import { Governor, QUALITY_SPECS } from '../src/vizWindow/governor'
import { parseEvent, parseLine } from '../src/vizWindow/protocol'

// XDE-17 viz page: protocol re-validation, governor, demo stream, and the offline single-file build.
describe('viz page protocol', () => {
  it('accepts a coalescer frame and drops anything off the allowlist', () => {
    const line = JSON.stringify({
      v: 1,
      seq: 3,
      drop: 0,
      ev: [
        { k: 'tier', tier: 'local' },
        { k: 'mem', mode: 'ranked', total: 16, items: [{ id: '0123456789abcdef', s: 1 }, { id: '/Users/x', s: 1 }] },
        { k: 'ref', id: 'not-hex' },
        { k: 'script', code: 'alert(1)' },
        { k: 'persona', p: 'crimson' }
      ]
    })
    const ev = parseLine(line)!
    expect(ev).toEqual([
      { k: 'tier', tier: 'local' },
      { k: 'mem', mode: 'ranked', total: 16, items: [{ id: '0123456789abcdef', s: 1 }] }
    ])
  })
  it('rejects malformed, oversize and wrong-version lines', () => {
    expect(parseLine('{')).toBeNull()
    expect(parseLine(42)).toBeNull()
    expect(parseLine(JSON.stringify({ v: 2, ev: [] }))).toBeNull()
    expect(parseLine('x'.repeat(5000))).toBeNull()
    expect(parseEvent({ k: 'tok', n: -1 })).toBeNull()
  })
})

describe('viz governor', () => {
  it('downgrades under sustained cost and recovers when relaxed', () => {
    const g = new Governor('high')
    let t = 0
    for (let i = 0; i < 200; i++) g.sample(30, 1, 30, (t += 33))
    expect(g.quality).toBe('low')
    for (let i = 0; i < 1000; i++) g.sample(1, 1, 30, (t += 33))
    expect(g.quality).toBe('high')
  })
  it('a locked quality never changes; tiers cap fps at 30 active / 10 idle', () => {
    const g = new Governor('mid', {}, true)
    for (let i = 0; i < 200; i++) g.sample(40, 3, 30, i * 33)
    expect(g.quality).toBe('mid')
    for (const s of Object.values(QUALITY_SPECS)) {
      expect(s.activeFps).toBeLessThanOrEqual(30)
      expect(s.idleFps).toBeLessThanOrEqual(10)
    }
  })
})

describe('viz demo stream', () => {
  it('every synthetic event passes the page allowlist; covers all event kinds', () => {
    const rand = mulberry32(17)
    const kinds = new Set<string>()
    for (let c = 0; c < 3; c++) {
      for (const [, ev] of demoCycle(rand, 'ordis', c)) {
        expect(parseEvent(ev)).not.toBeNull()
        kinds.add(ev.k as string)
      }
    }
    expect([...kinds].sort()).toEqual(['cite', 'ft', 'mem', 'persona', 'ref', 'tier', 'tok', 'tool'])
  })
})

describe('viz offline page build', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ordis-viz-build-'))
  afterAll(() => rmSync(dir, { recursive: true, force: true }))
  it('produces one self-contained HTML file with the strict no-network CSP and vendored three 0.170.0', () => {
    const out = join(dir, 'ordis-viz.html')
    const log = execFileSync(process.execPath, ['scripts/buildVizWindow.mjs', '--out', out], { encoding: 'utf8' })
    expect(log).toContain('three 0.170.0')
    const html = readFileSync(out, 'utf8')
    expect(html).toContain(
      '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'unsafe-inline\'; style-src \'unsafe-inline\'; img-src data:; connect-src \'none\'; font-src \'none\'; media-src \'none\'; frame-src \'none\'; object-src \'none\'; base-uri \'none\'">'
    )
    expect(html.match(/<script/g)?.length).toBe(1)
    expect(html).not.toMatch(/<script[^>]+src=|<link\b|<img\b|@import|<iframe/i)
    expect(html).toContain('__ordisVizPushLine')
    expect(html).toContain('Copyright 2010-2024 Three.js Authors')
    // Deterministic: a second build is byte-identical.
    const out2 = join(dir, 'again.html')
    execFileSync(process.execPath, ['scripts/buildVizWindow.mjs', '--out', out2])
    expect(readFileSync(out2, 'utf8')).toBe(html)
  })
})
