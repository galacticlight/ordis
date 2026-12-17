/**
 * Allowlist redactor for the visualizer stream (XDE-17, brief 05 §2 #1).
 *
 * Input is treated as untrusted `unknown`. Output objects are built field by field from literals:
 * - event kinds are a closed enum; anything else is dropped;
 * - string-valued fields are enums only, or salted per-session HMAC-SHA256 ids (memory item ids, file paths);
 * - numbers are bucketed;
 * - no raw text, prompts, replies, file paths or passthrough fields ever reach the output.
 */
import { createHmac, randomBytes } from 'node:crypto'
import { isVizPersona, type VizPersona } from '../../shared/viz/persona'
import { CITATION_SOURCES, type CitationSource } from './citations'

export const VIZ_TIERS = ['local', 'harbor', 'offline'] as const
export type VizTier = (typeof VIZ_TIERS)[number]
export const VIZ_TOOLS = ['list_dir', 'read_text_file', 'search_files', 'list_timers', 'list_reminders', 'other'] as const
export type VizTool = (typeof VIZ_TOOLS)[number]
export const VIZ_EFFECTS = ['read', 'write', 'unknown'] as const
export type VizEffect = (typeof VIZ_EFFECTS)[number]
export const VIZ_DECISIONS = [
  'allowed-read',
  'confirmed',
  'denied-by-user',
  'denied-no-confirmer',
  'denied-confirm-error',
  'denied-unknown-tool',
  'denied-bad-args'
] as const
export type VizDecision = (typeof VIZ_DECISIONS)[number] | 'other'

/** Latency buckets (ms): a value maps to the largest edge not above it. */
export const MS_BUCKETS = [0, 25, 50, 100, 200, 400, 800, 1600, 3200, 6400] as const
/** Count buckets. */
export const COUNT_BUCKETS = [0, 1, 2, 4, 8, 16, 32, 64, 128, 256] as const
/** Relative retrieval score steps (score / best score in the list), eighths. */
export const SCORE_STEPS = 8
/** At most this many retrieval items per event (MEMORY_INJECT_K is 5). */
export const MAX_RETRIEVAL_ITEMS = 8
/** Hex characters kept from each HMAC (64 bits). */
export const ID_HEX = 16

/** Output: the only shapes that may cross the process boundary. */
export type VizEvent =
  | { k: 'tier'; tier: VizTier }
  | { k: 'ft'; tier: VizTier; ms: number }
  | { k: 'tok'; n: number; gap: number }
  | { k: 'tool'; tool: VizTool; fx: VizEffect; d: VizDecision; ok: boolean; ms: number }
  | { k: 'mem'; mode: 'ranked' | 'all'; total: number; items: Array<{ id: string; s: number }> }
  | { k: 'ref'; id: string; tool: VizTool }
  | { k: 'persona'; p: VizPersona }
  /** Citation rail mark (OATE-11): turn id, optional salted source id, category, verified, bucketed count. */
  | { k: 'cite'; turn: string; id: string; src: CitationSource; ok: boolean; n: number }

export type VizEventKind = VizEvent['k']
export const VIZ_EVENT_KINDS: readonly VizEventKind[] = ['tier', 'ft', 'tok', 'tool', 'mem', 'ref', 'persona', 'cite']

function bucket(edges: readonly number[], value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  const v = Math.max(0, value)
  let out = edges[0]!
  for (const e of edges) if (v >= e) out = e
  return out
}

export function bucketMs(value: unknown): number | null {
  return bucket(MS_BUCKETS, value)
}

export function bucketCount(value: unknown): number | null {
  return bucket(COUNT_BUCKETS, value)
}

/** Own-property read only, so prototype-polluted or inherited keys are never seen. */
function own(obj: unknown, key: string): unknown {
  if (obj === null || typeof obj !== 'object') return undefined
  return Object.prototype.hasOwnProperty.call(obj, key) ? (obj as Record<string, unknown>)[key] : undefined
}

function oneOf<T extends string>(list: readonly T[], value: unknown): T | null {
  return typeof value === 'string' && (list as readonly string[]).includes(value) ? (value as T) : null
}

export interface Redactor {
  redact(raw: unknown): VizEvent | null
  /** Salted id for tests and diagnostics; never exposes the key. */
  idFor(domain: 'mem' | 'ref' | 'cite', raw: string): string
}

/** A fresh 32-byte key per session (per helper launch) unless a key is injected (tests). */
export function createRedactor(key: Buffer = randomBytes(32)): Redactor {
  const sessionKey = Buffer.from(key)
  const idFor = (domain: 'mem' | 'ref' | 'cite', raw: string): string =>
    createHmac('sha256', sessionKey).update(domain).update('\u0000').update(raw).digest('hex').slice(0, ID_HEX)

  const redact = (raw: unknown): VizEvent | null => {
    switch (own(raw, 'kind')) {
      case 'tier': {
        const tier = oneOf(VIZ_TIERS, own(raw, 'tier'))
        return tier ? { k: 'tier', tier } : null
      }
      case 'firstToken': {
        const tier = oneOf(VIZ_TIERS, own(raw, 'tier'))
        const ms = bucketMs(own(raw, 'ms'))
        return tier && ms !== null ? { k: 'ft', tier, ms } : null
      }
      case 'tokens': {
        const n = bucketCount(own(raw, 'count'))
        if (n === null || n === 0) return null
        return { k: 'tok', n, gap: bucketMs(own(raw, 'gapMs')) ?? 0 }
      }
      case 'tool': {
        const tool = oneOf(VIZ_TOOLS, own(raw, 'name')) ?? 'other'
        const fx = oneOf(VIZ_EFFECTS, own(raw, 'effect')) ?? 'unknown'
        const d: VizDecision = oneOf(VIZ_DECISIONS, own(raw, 'decision')) ?? 'other'
        const ok = own(raw, 'ok') === true
        return { k: 'tool', tool, fx, d, ok, ms: bucketMs(own(raw, 'ms')) ?? 0 }
      }
      case 'retrieval': {
        const mode = oneOf(['ranked', 'all'] as const, own(raw, 'mode'))
        const total = bucketCount(own(raw, 'total'))
        const list = own(raw, 'items')
        if (!mode || total === null || !Array.isArray(list)) return null
        const picked: Array<{ id: string; score: number }> = []
        for (const entry of list.slice(0, MAX_RETRIEVAL_ITEMS)) {
          const id = own(entry, 'id')
          const score = own(entry, 'score')
          if (typeof id !== 'string' || id.length === 0) continue
          picked.push({ id, score: typeof score === 'number' && Number.isFinite(score) ? Math.max(0, score) : 0 })
        }
        const best = picked.reduce((m, p) => Math.max(m, p.score), 0)
        const items = picked.map((p) => ({
          id: idFor('mem', p.id),
          s: best > 0 ? Math.round((p.score / best) * SCORE_STEPS) / SCORE_STEPS : 1
        }))
        return { k: 'mem', mode, total, items }
      }
      case 'fileRef': {
        const path = own(raw, 'path')
        if (typeof path !== 'string' || path.length === 0) return null
        return { k: 'ref', id: idFor('ref', path), tool: oneOf(VIZ_TOOLS, own(raw, 'tool')) ?? 'other' }
      }
      case 'citation': {
        // OATE-11 citation rail. verified is derived from the category, never trusted from input:
        // only tool- and memory-backed marks are grounded; explicit source markers are claims, unverified is unverified.
        const src = oneOf(CITATION_SOURCES, own(raw, 'source'))
        const turn = own(raw, 'turn')
        if (!src || typeof turn !== 'number' || !Number.isFinite(turn)) return null
        const key = own(raw, 'key')
        const out: VizEvent = {
          k: 'cite',
          turn: idFor('cite', 'turn\u0000' + String(Math.trunc(turn))),
          src,
          ok: src === 'tool' || src === 'memory',
          n: bucketCount(own(raw, 'count')) ?? 0,
          // Salted source id; aggregate marks (source / unverified, or a missing key) get a per-category id.
          id:
            (src === 'tool' || src === 'memory') && typeof key === 'string' && key.length > 0
              ? idFor('cite', src + '\u0000' + key)
              : idFor('cite', 'agg\u0000' + src)
        }
        return out
      }
      case 'persona': {
        const p = own(raw, 'persona')
        return isVizPersona(p) ? { k: 'persona', p } : null
      }
      default:
        return null
    }
  }
  return { redact, idFor }
}
