/**
 * Page-side frame validation (XDE-17). The page trusts nothing it is handed: it re-checks the same allowlist the
 * main-process redactor enforces (src/main/viz/redactor.ts) and ignores anything else.
 */
import { isPagePersona, type PagePersona } from './palette'

export type PageEvent =
  | { k: 'tier'; tier: 'local' | 'harbor' | 'offline' }
  | { k: 'ft'; tier: string; ms: number }
  | { k: 'tok'; n: number; gap: number }
  | { k: 'tool'; tool: string; fx: string; d: string; ok: boolean; ms: number }
  | { k: 'mem'; mode: 'ranked' | 'all'; total: number; items: Array<{ id: string; s: number }> }
  | { k: 'ref'; id: string; tool: string }
  | { k: 'persona'; p: PagePersona }
  | { k: 'cite'; turn: string; id: string; src: CiteSource; ok: boolean; n: number }

export type CiteSource = 'tool' | 'memory' | 'source' | 'unverified'
export const CITE_SOURCES: readonly string[] = ['tool', 'memory', 'source', 'unverified']

export const MAX_LINE_BYTES = 4096
export const MAX_EVENTS_PER_FRAME = 128
const TIERS = ['local', 'harbor', 'offline']
const TOOLS = ['list_dir', 'read_text_file', 'search_files', 'list_timers', 'list_reminders', 'other']
const FX = ['read', 'write', 'unknown']
const DECISIONS = [
  'allowed-read',
  'confirmed',
  'denied-by-user',
  'denied-no-confirmer',
  'denied-confirm-error',
  'denied-unknown-tool',
  'denied-bad-args',
  'other'
]
const HEX_ID = /^[0-9a-f]{16}$/

function num(v: unknown, max: number): number | null {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= max ? v : null
}

function one(list: readonly string[], v: unknown): string | null {
  return typeof v === 'string' && list.includes(v) ? v : null
}

export function parseEvent(e: unknown): PageEvent | null {
  if (e === null || typeof e !== 'object') return null
  const o = e as Record<string, unknown>
  switch (o.k) {
    case 'tier': {
      const tier = one(TIERS, o.tier)
      return tier ? { k: 'tier', tier: tier as 'local' | 'harbor' | 'offline' } : null
    }
    case 'ft': {
      const tier = one(TIERS, o.tier)
      const ms = num(o.ms, 600000)
      return tier && ms !== null ? { k: 'ft', tier, ms } : null
    }
    case 'tok': {
      const n = num(o.n, 4096)
      return n !== null && n > 0 ? { k: 'tok', n, gap: num(o.gap, 600000) ?? 0 } : null
    }
    case 'tool': {
      const tool = one(TOOLS, o.tool) ?? 'other'
      return {
        k: 'tool',
        tool,
        fx: one(FX, o.fx) ?? 'unknown',
        d: one(DECISIONS, o.d) ?? 'other',
        ok: o.ok === true,
        ms: num(o.ms, 600000) ?? 0
      }
    }
    case 'mem': {
      if ((o.mode !== 'ranked' && o.mode !== 'all') || !Array.isArray(o.items)) return null
      const items: Array<{ id: string; s: number }> = []
      for (const it of o.items.slice(0, 8)) {
        const r = it as Record<string, unknown> | null
        if (!r || typeof r.id !== 'string' || !HEX_ID.test(r.id)) continue
        items.push({ id: r.id, s: num(r.s, 1) ?? 0 })
      }
      return { k: 'mem', mode: o.mode, total: num(o.total, 1e6) ?? 0, items }
    }
    case 'ref': {
      if (typeof o.id !== 'string' || !HEX_ID.test(o.id)) return null
      return { k: 'ref', id: o.id, tool: one(TOOLS, o.tool) ?? 'other' }
    }
    case 'cite': {
      // Citation rail mark: ids must be 16-hex; `ok` is re-derived from the category (tool/memory grounded).
      const src = one(CITE_SOURCES, o.src)
      if (!src || typeof o.turn !== 'string' || !HEX_ID.test(o.turn)) return null
      if (typeof o.id !== 'string' || !HEX_ID.test(o.id)) return null
      return { k: 'cite', turn: o.turn, id: o.id, src: src as CiteSource, ok: src === 'tool' || src === 'memory', n: num(o.n, 4096) ?? 0 }
    }
    case 'persona':
      return isPagePersona(o.p) ? { k: 'persona', p: o.p } : null
    default:
      return null
  }
}

/** A frame object -> its valid events, or null when the frame itself is malformed. */
export function parseFrame(frame: unknown): PageEvent[] | null {
  if (frame === null || typeof frame !== 'object') return null
  const f = frame as Record<string, unknown>
  if (f.v !== 1 || !Array.isArray(f.ev) || f.ev.length > MAX_EVENTS_PER_FRAME) return null
  const out: PageEvent[] = []
  for (const e of f.ev) {
    const p = parseEvent(e)
    if (p) out.push(p)
  }
  return out
}

/** One NDJSON line -> events (null when rejected). */
export function parseLine(line: unknown): PageEvent[] | null {
  if (typeof line !== 'string' || line.length === 0 || line.length > MAX_LINE_BYTES) return null
  try {
    return parseFrame(JSON.parse(line))
  } catch {
    return null
  }
}

/** FNV-1a 32-bit, for stable seed / knot placement from an id. */
export function hash32(s: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return h >>> 0
}
