import { describe, expect, it } from 'vitest'
import {
  bucketCount,
  bucketMs,
  COUNT_BUCKETS,
  createRedactor,
  MS_BUCKETS,
  VIZ_DECISIONS,
  VIZ_EFFECTS,
  VIZ_EVENT_KINDS,
  VIZ_TIERS,
  VIZ_TOOLS,
  type VizEvent
} from '../src/main/viz/redactor'
import { VIZ_PERSONAS } from '../src/shared/viz/persona'

// XDE-17 leak prevention (brief 05 §7 risk "Redaction bug leaks paths or memory text").
const SECRET_TEXT = 'Operator true name Jun Kessler likes jazz; prompt: tell me about /Users/op-home/Documents/taxes-2026.pdf'
const PATHS = ['/Users/op-home/Documents/taxes-2026.pdf', '/Users/op-home/.ssh/id_ed25519', 'C:\\Users\\op-home\\secret.txt']
const HEX16 = /^[0-9a-f]{16}$/

const adversarial: unknown[] = [
  { kind: 'tier', tier: 'local', text: SECRET_TEXT, prompt: SECRET_TEXT },
  { kind: 'tier', tier: SECRET_TEXT },
  { kind: 'firstToken', tier: 'harbor', ms: 123.4, reply: SECRET_TEXT },
  { kind: 'firstToken', tier: 'local', ms: SECRET_TEXT },
  { kind: 'tokens', count: 1, gapMs: 31, value: SECRET_TEXT, token: 'Operator' },
  { kind: 'tokens', count: SECRET_TEXT },
  { kind: 'tool', name: 'read_text_file', effect: 'read', decision: 'allowed-read', ok: true, ms: 40, callId: SECRET_TEXT, args: { path: PATHS[0] } },
  { kind: 'tool', name: PATHS[0], effect: SECRET_TEXT, decision: SECRET_TEXT, ok: 'yes', ms: -5 },
  { kind: 'retrieval', mode: 'ranked', total: 16, items: [{ id: 'note:3', score: 4.2, text: SECRET_TEXT }, { id: 'fact:home', score: 2.1 }] },
  { kind: 'retrieval', mode: 'ranked', total: 3, items: [{ id: PATHS[1], score: 'x' }, { notId: 1 }, 'junk', null] },
  { kind: 'retrieval', mode: SECRET_TEXT, total: 1, items: [] },
  { kind: 'fileRef', path: PATHS[0], tool: 'read_text_file', content: SECRET_TEXT },
  { kind: 'fileRef', path: PATHS[2], tool: SECRET_TEXT },
  { kind: 'persona', persona: 'avatar', label: SECRET_TEXT },
  { kind: 'persona', persona: 'crimson' },
  { kind: SECRET_TEXT },
  { kind: 'raw', text: SECRET_TEXT },
  JSON.parse('{"kind":"tier","tier":"local","__proto__":{"text":"POLLUTED ' + 'Operator' + '"}}'),
  Object.assign(Object.create({ kind: 'tier', tier: 'local' }), { extra: SECRET_TEXT }),
  { constructor: { prototype: { polluted: SECRET_TEXT } }, kind: 'persona', persona: 'ordis' },
  null,
  undefined,
  42,
  SECRET_TEXT,
  [SECRET_TEXT]
]

const ALLOWED_KEYS: Record<VizEvent['k'], string[]> = {
  tier: ['k', 'tier'],
  ft: ['k', 'tier', 'ms'],
  tok: ['k', 'n', 'gap'],
  tool: ['k', 'tool', 'fx', 'd', 'ok', 'ms'],
  mem: ['k', 'mode', 'total', 'items'],
  ref: ['k', 'id', 'tool'],
  persona: ['k', 'p'],
  cite: ['k', 'turn', 'src', 'ok', 'n']
}

/** Every string leaf must be an allowlisted enum value or a 16-hex id. */
function assertAllowlisted(ev: VizEvent): void {
  expect(VIZ_EVENT_KINDS).toContain(ev.k)
  expect(Object.keys(ev).sort()).toEqual([...ALLOWED_KEYS[ev.k]].sort())
  const enums = new Set<string>([
    ...VIZ_EVENT_KINDS,
    ...VIZ_TIERS,
    ...VIZ_TOOLS,
    ...VIZ_EFFECTS,
    ...VIZ_DECISIONS,
    'other',
    ...VIZ_PERSONAS,
    'ranked',
    'all',
    'tool',
    'memory',
    'source',
    'unverified'
  ])
  const walk = (v: unknown, key: string): void => {
    if (typeof v === 'string') {
      if (key === 'id' || key === 'turn') expect(v).toMatch(HEX16)
      else expect(enums.has(v), 'string ' + JSON.stringify(v) + ' at ' + key).toBe(true)
    } else if (typeof v === 'number') {
      expect(Number.isFinite(v)).toBe(true)
      if (key === 'ms' || key === 'gap') expect(MS_BUCKETS as readonly number[]).toContain(v)
      if (key === 'n' || key === 'total') expect(COUNT_BUCKETS as readonly number[]).toContain(v)
      if (key === 's') expect(v * 8).toBe(Math.round(v * 8))
    } else if (Array.isArray(v)) {
      v.forEach((x) => walk(x, key))
    } else if (v && typeof v === 'object') {
      if (key === 'items') expect(Object.keys(v).sort()).toEqual(['id', 's'])
      for (const [k, x] of Object.entries(v)) walk(x, k === 'id' || k === 's' ? k : key === 'items' ? k : k)
    } else {
      expect(typeof v === 'boolean').toBe(true)
    }
  }
  for (const [k, v] of Object.entries(ev)) walk(v, k)
}

describe('viz allowlist redactor', () => {
  it('adversarial payloads: no raw text, prompts, replies, paths or unknown keys ever leave', () => {
    const r = createRedactor()
    const out = adversarial.map((a) => r.redact(a)).filter((e): e is VizEvent => e !== null)
    expect(out.length).toBeGreaterThan(0)
    const wire = JSON.stringify(out)
    for (const needle of ['Kessler', 'op-home', 'jazz', 'Operator', 'Users', 'taxes', 'ssh', 'POLLUTED', 'note:3', 'fact:home', '/', '\\', 'prompt', '"text"', 'reply', 'callId', 'content', 'label', 'crimson', 'polluted']) {
      expect(wire.includes(needle), 'leaked ' + needle + ' in ' + wire).toBe(false)
    }
    out.forEach(assertAllowlisted)
  })

  it('unknown kinds, inherited (prototype) fields and non-objects are dropped', () => {
    const r = createRedactor()
    expect(r.redact({ kind: 'raw', text: 'x' })).toBeNull()
    expect(r.redact(Object.create({ kind: 'tier', tier: 'local' }))).toBeNull()
    expect(r.redact(null)).toBeNull()
    expect(r.redact('tier')).toBeNull()
    expect(r.redact({ kind: 'persona', persona: 'crimson' })).toBeNull()
    expect(({} as Record<string, unknown>).text).toBeUndefined()
  })

  it('ids are salted per session: same input, same id within a session, different across sessions', () => {
    const a = createRedactor()
    const b = createRedactor()
    const refA1 = a.redact({ kind: 'fileRef', path: PATHS[0], tool: 'read_text_file' })
    const refA2 = a.redact({ kind: 'fileRef', path: PATHS[0], tool: 'read_text_file' })
    const refB = b.redact({ kind: 'fileRef', path: PATHS[0], tool: 'read_text_file' })
    expect(refA1).toEqual(refA2)
    expect(refA1 && 'id' in refA1 && refA1.id).toMatch(HEX16)
    expect((refA1 as { id: string }).id).not.toBe((refB as { id: string }).id)
    // Domain separation: a memory id and a path with the same string hash differently.
    expect(a.idFor('mem', 'x')).not.toBe(a.idFor('ref', 'x'))
  })

  it('numbers are bucketed', () => {
    expect(bucketMs(123.4)).toBe(100)
    expect(bucketMs(99999)).toBe(6400)
    expect(bucketMs(-3)).toBe(0)
    expect(bucketMs(Number.NaN)).toBeNull()
    expect(bucketCount(3)).toBe(2)
    expect(bucketCount(1000)).toBe(256)
    const r = createRedactor()
    expect(r.redact({ kind: 'firstToken', tier: 'local', ms: 187 })).toEqual({ k: 'ft', tier: 'local', ms: 100 })
    const mem = r.redact({ kind: 'retrieval', mode: 'ranked', total: 23, items: [{ id: 'a', score: 4 }, { id: 'b', score: 1.1 }] })
    expect(mem).toMatchObject({ k: 'mem', mode: 'ranked', total: 16 })
    expect((mem as { items: Array<{ s: number }> }).items.map((i) => i.s)).toEqual([1, 0.25])
  })

  it('a non-allowlisted tool name collapses to "other" (model-supplied names never pass through)', () => {
    const r = createRedactor()
    expect(r.redact({ kind: 'tool', name: 'exfiltrate /Users/op-home', effect: 'write', decision: 'confirmed', ok: true, ms: 5 })).toEqual({
      k: 'tool',
      tool: 'other',
      fx: 'write',
      d: 'confirmed',
      ok: true,
      ms: 0
    })
  })
})
