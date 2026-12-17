/**
 * Citation rails hook (OATE-11, brief 05 §1 Q1 "Steering Harness citations" + §4 "Citation rails").
 *
 * Ordis has no citation emitter: models are never asked to cite. This module is the brief's proxy. When a reply
 * finishes (only while the visualizer is on), it classifies which grounding the turn had:
 * - 'tool'       a read-only tool ran successfully this turn and the tier was live (tool-backed output);
 * - 'memory'     memory items were injected into this turn's prompt (memory lookup);
 * - 'source'     the reply itself carries an explicit source marker ([n], (source: ...), "according to ...", a URL,
 *                a file name). The marker's claimed provenance is NOT checked, so it is reported verified: false;
 * - 'unverified' the reply makes a claim with none of the above.
 *
 * Pure and side-effect free. It reads reply text and memory item text in-process only; the result carries no text.
 * The memory check is lexical overlap, a proxy for "the reply used the memory", not proof (assumption).
 */
import type { MemoryItem } from '../../shared/memory/retrieval'

export const CITATION_SOURCES = ['tool', 'memory', 'source', 'unverified'] as const
export type CitationSource = (typeof CITATION_SOURCES)[number]

export interface CitationMark {
  source: CitationSource
  verified: boolean
  /** Raw per-source key, hashed by the redactor (session HMAC). null for aggregate marks (source / unverified). */
  key: string | null
  /** Number of sources (or markers) behind this mark. */
  count: number
}

export interface CitationTurnInput {
  reply: string
  /** 'local' | 'harbor' | 'offline' | null. Offline / canned replies never count as tool- or memory-grounded. */
  tier: string | null
  tools: ReadonlyArray<{ name: string; ok: boolean; decision: string }>
  memory: { mode: 'ranked' | 'all'; items: ReadonlyArray<{ id: string }> } | null
}

/** At most this many per-source marks per category per turn (keeps a burst small). */
export const MAX_CITATION_MARKS = 8
/** Replies are scanned up to this many characters. */
export const MAX_SCAN_CHARS = 8000

const SUCCESS_DECISIONS = new Set(['allowed-read', 'confirmed'])

const STOP = new Set(
  (
    'the a an and or but of to in on at for with by from is are was were be been am i me my you your we our they them ' +
    'it its this that these those as so if then than there here what which who whom how when where why do does did ' +
    'have has had not no yes can could will would should may might must about into over also just very more most ' +
    'operator ordis likes dislikes notes facts preferred address true name rarely use'
  ).split(' ')
)

function terms(text: string): Set<string> {
  const out = new Set<string>()
  for (const w of text.toLowerCase().normalize('NFKC').split(/[^\p{L}\p{N}]+/u)) {
    if (w.length >= 3 && !STOP.has(w)) out.add(w)
  }
  return out
}

/** True when the reply shares at least one meaningful term with the memory item. */
export function replyUsesMemory(reply: string, itemText: string): boolean {
  const r = terms(reply.slice(0, MAX_SCAN_CHARS))
  for (const t of terms(itemText)) if (r.has(t)) return true
  return false
}

const MARKERS: ReadonlyArray<RegExp> = [
  /\[\d{1,3}\]/g, // [1]
  /\[(?:source|sources|cite|citation|ref)s?\s*:[^\]\n]{0,200}\]/gi, // [source: ...]
  /\((?:source|sources|via|cited in)\s*:[^)\n]{0,200}\)/gi, // (source: ...)
  /\baccording to\b/gi,
  /\bhttps?:\/\/[^\s<>"')\]]+/gi,
  /(?:^|[\s(/"'\u0060])(?:~|\.{1,2})?\/(?:[\w.-]+\/)*[\w.-]+\.[A-Za-z0-9]{1,8}\b/g, // /path/file.ext
  /\b[\w-]+\.(?:md|txt|pdf|json|csv|xlsx|docx|ya?ml|html?|tsx?|jsx?|py)\b/gi // bare file name
]

/** Number of explicit source markers in the reply (count only; matched text is discarded). */
export function countSourceMarkers(reply: string): number {
  const text = reply.slice(0, MAX_SCAN_CHARS)
  let n = 0
  for (const re of MARKERS) {
    re.lastIndex = 0
    for (const m of text.matchAll(re)) if (m[0].length > 0) n++
  }
  return n
}

/** A reply that makes no claim: empty, or a question back to the Operator with no statement. */
export function makesClaim(reply: string): boolean {
  const t = reply.trim()
  if (t.length === 0) return false
  const sentences = t.split(/(?<=[.!?…])\s+/).filter((s) => s.trim().length > 0)
  return sentences.some((s) => !s.trim().endsWith('?'))
}

/**
 * Classify one finished reply. `items` resolves memory item ids to their text (in-process lookup).
 */
export function classifyCitations(input: CitationTurnInput, items: ReadonlyArray<MemoryItem> = []): CitationMark[] {
  const live = input.tier === 'local' || input.tier === 'harbor'
  const marks: CitationMark[] = []
  if (live) {
    const ok = input.tools.filter((t) => t.ok === true && SUCCESS_DECISIONS.has(t.decision))
    const names = [...new Set(ok.map((t) => t.name))]
    for (const name of names.slice(0, MAX_CITATION_MARKS)) {
      marks.push({ source: 'tool', verified: true, key: 'tool:' + name, count: ok.filter((t) => t.name === name).length })
    }
    const mem = input.memory
    if (mem) {
      const byId = new Map(items.map((i) => [i.id, i.text]))
      const echoes = (id: string): boolean => {
        const text = byId.get(id)
        return text !== undefined && replyUsesMemory(input.reply, text)
      }
      const used =
        mem.mode === 'ranked'
          ? mem.items.filter((i) => echoes(i.id))
          : // 'all' mode pastes the whole memory block (<= 5 items): one aggregate mark if the reply echoes any of them.
            mem.items.some((i) => echoes(i.id))
            ? mem.items.slice(0, 1)
            : []
      for (const i of used.slice(0, MAX_CITATION_MARKS)) marks.push({ source: 'memory', verified: true, key: i.id, count: 1 })
    }
  }
  const markers = countSourceMarkers(input.reply)
  if (markers > 0) marks.push({ source: 'source', verified: false, key: null, count: markers })
  if (marks.length === 0 && makesClaim(input.reply)) marks.push({ source: 'unverified', verified: false, key: null, count: 1 })
  return marks
}
