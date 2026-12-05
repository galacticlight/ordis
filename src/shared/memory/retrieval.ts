import type { OperatorMemory } from '../types'
import { memoryItemKey } from './operatorMemory'

/**
 * Memory retrieval (G9 spike). Pure and Electron-free. Ranks memory items for a query and returns
 * the top k, so the prompt can carry only relevant items instead of every note.
 * Embedding ranking is used when a local embedder is supplied and works; otherwise BM25 keyword
 * ranking. Nothing here performs I/O; the embedder is injected (see src/main/localEmbedder.ts).
 */

export interface MemoryItem {
  id: string
  text: string
  /**
   * Recency (larger = newer): ms epoch from memory schema v2 itemMeta (see itemsFromMemory), or an
   * ordinal for legacy data. When absent, the item's position in the list passed to retrieval is used.
   */
  createdAt?: number
}

export interface Embedder {
  embed(texts: readonly string[]): Promise<number[][]>
}

export type RetrievalMethod = 'embedding' | 'bm25'

export interface Retrieved {
  method: RetrievalMethod
  items: { item: MemoryItem; score: number }[]
  /** Why embeddings were skipped, when method is bm25. */
  fallbackReason?: string
}

export function itemsFromMemory(memory: OperatorMemory): MemoryItem[] {
  const items: MemoryItem[] = []
  // Schema v2: createdAt from itemMeta. Items saved this turn and not stamped yet count as newest
  // (memory.updatedAt). A legacy object without itemMeta falls back to append order.
  const meta = memory.itemMeta
  const at = (key: string, i: number): number => (meta ? (meta[key]?.createdAt ?? memory.updatedAt) : i)
  memory.likes.forEach((v, i) =>
    items.push({ id: `like:${i}`, text: `Operator likes ${v}`, createdAt: at(memoryItemKey('like', v), i) })
  )
  memory.dislikes.forEach((v, i) =>
    items.push({ id: `dislike:${i}`, text: `Operator dislikes ${v}`, createdAt: at(memoryItemKey('dislike', v), i) })
  )
  memory.notes.forEach((v, i) => items.push({ id: `note:${i}`, text: v, createdAt: at(memoryItemKey('note', v), i) }))
  Object.entries(memory.facts).forEach(([k, v], i) =>
    items.push({ id: `fact:${k}`, text: `${k}: ${v}`, createdAt: at(memoryItemKey('fact', v, k), i) })
  )
  return items
}

const STOP = new Set(
  'a an and are at be but by do does for from has have i in is it its me my of on or so that the this to was what when where which who why with you your'.split(
    ' '
  )
)

export function tokenize(text: string): string[] {
  return (text.toLowerCase().match(/[a-z0-9]+/g) ?? [])
    .filter((t) => !STOP.has(t))
    .map((t) => (t.length > 4 && t.endsWith('s') ? t.slice(0, -1) : t))
}

/** Okapi BM25 (k1 = 1.2, b = 0.75). Items with score 0 are dropped. */
export function bm25Rank(query: string, items: readonly MemoryItem[], k = 5): Retrieved['items'] {
  const q = [...new Set(tokenize(query))]
  if (q.length === 0 || items.length === 0) return []
  const docs = items.map((item) => tokenize(item.text))
  const avg = docs.reduce((s, d) => s + d.length, 0) / docs.length || 1
  const df = new Map<string, number>()
  for (const d of docs) for (const t of new Set(d)) df.set(t, (df.get(t) ?? 0) + 1)
  const n = docs.length
  const scored = items.map((item, i) => {
    const d = docs[i]
    let score = 0
    for (const t of q) {
      const f = d.filter((x) => x === t).length
      if (f === 0) continue
      const idf = Math.log(1 + (n - (df.get(t) ?? 0) + 0.5) / ((df.get(t) ?? 0) + 0.5))
      score += (idf * f * 2.2) / (f + 1.2 * (1 - 0.75 + (0.75 * d.length) / avg))
    }
    return { item, score }
  })
  return scored
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, k)
}

function kindOf(id: string): string {
  const i = id.indexOf(':')
  return i < 0 ? '' : id.slice(0, i)
}

/** Supersession tuning (fail-fast spike; measured on eval/recall/recall.v1.jsonl, see docs/memory-v2.md). */
export const SUPERSEDE_MIN_SHARED = 2
export const SUPERSEDE_MIN_SCORE_RATIO = 0.75
/** Shared tokens only count when rare in the store (template words like "Operator likes" do not). */
export const SUPERSEDE_MAX_DF_RATIO = 0.1

/**
 * Prefer newer over superseded memories. Among ranked candidates, when a newer item of the same
 * kind shares at least SUPERSEDE_MIN_SHARED rare content tokens with an older one and scores at least
 * SUPERSEDE_MIN_SCORE_RATIO of it, the newer item is moved directly ahead of the older one. Only
 * tokens that are rare in the store (document frequency <= max(3, 10% of items)) count as shared.
 * Nothing is dropped; only order changes.
 */
export function preferNewer(
  ranked: Retrieved['items'],
  all: readonly MemoryItem[]
): Retrieved['items'] {
  const order = new Map(all.map((item, i) => [item.id, item.createdAt ?? i]))
  const df = new Map<string, number>()
  for (const item of all) for (const t of new Set(tokenize(item.text))) df.set(t, (df.get(t) ?? 0) + 1)
  const maxDf = Math.max(3, SUPERSEDE_MAX_DF_RATIO * all.length)
  const tokens = new Map(
    ranked.map((r) => [r.item.id, new Set(tokenize(r.item.text).filter((t) => (df.get(t) ?? 0) <= maxDf))])
  )
  const out = [...ranked]
  for (let pass = 0; pass < out.length; pass += 1) {
    let moved = false
    for (let i = 0; i < out.length && !moved; i += 1) {
      for (let j = i + 1; j < out.length; j += 1) {
        const older = out[i]
        const newer = out[j]
        if (kindOf(older.item.id) !== kindOf(newer.item.id)) continue
        if ((order.get(newer.item.id) ?? 0) <= (order.get(older.item.id) ?? 0)) continue
        if (newer.score < SUPERSEDE_MIN_SCORE_RATIO * older.score) continue
        const a = tokens.get(older.item.id) ?? new Set<string>()
        let shared = 0
        for (const t of tokens.get(newer.item.id) ?? []) if (a.has(t)) shared += 1
        if (shared < SUPERSEDE_MIN_SHARED) continue
        out.splice(j, 1)
        out.splice(i, 0, newer)
        moved = true
        break
      }
    }
    if (!moved) break
  }
  return out
}

/** BM25 over a wider pool, then newer-over-superseded reordering, then top k. */
export function rankMemories(
  query: string,
  items: readonly MemoryItem[],
  k = 5,
  opts: { recency?: boolean } = {}
): Retrieved['items'] {
  if (opts.recency === false) return bm25Rank(query, items, k)
  return preferNewer(bm25Rank(query, items, k * 2), items).slice(0, k)
}

export function cosine(a: readonly number[], b: readonly number[]): number {
  let dot = 0
  let na = 0
  let nb = 0
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i]
    na += a[i] * a[i]
    nb += b[i] * b[i]
  }
  return na === 0 || nb === 0 ? 0 : dot / Math.sqrt(na * nb)
}

export async function retrieve(
  query: string,
  items: readonly MemoryItem[],
  opts: { k?: number; embedder?: Embedder | null; recency?: boolean } = {}
): Promise<Retrieved> {
  const k = opts.k ?? 5
  const keyword = () => rankMemories(query, items, k, { recency: opts.recency })
  if (!opts.embedder) return { method: 'bm25', items: keyword(), fallbackReason: 'no embedder' }
  try {
    const vecs = await opts.embedder.embed([query, ...items.map((i) => i.text)])
    if (vecs.length !== items.length + 1) throw new Error('embedder returned wrong count')
    const [qv, ...iv] = vecs
    const ranked = items
      .map((item, i) => ({ item, score: cosine(qv, iv[i]) }))
      .sort((a, b) => b.score - a.score)
    const top = opts.recency === false ? ranked.slice(0, k) : preferNewer(ranked.slice(0, k * 2), items).slice(0, k)
    return { method: 'embedding', items: top }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    return { method: 'bm25', items: keyword(), fallbackReason: reason }
  }
}
