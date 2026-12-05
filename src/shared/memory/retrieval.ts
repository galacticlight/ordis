import type { OperatorMemory } from '../types'

/**
 * Memory retrieval (G9 spike). Pure and Electron-free. Ranks memory items for a query and returns
 * the top k, so the prompt can carry only relevant items instead of every note.
 * Embedding ranking is used when a local embedder is supplied and works; otherwise BM25 keyword
 * ranking. Nothing here performs I/O; the embedder is injected (see src/main/localEmbedder.ts).
 */

export interface MemoryItem {
  id: string
  text: string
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
  memory.likes.forEach((v, i) => items.push({ id: `like:${i}`, text: `Operator likes ${v}` }))
  memory.dislikes.forEach((v, i) => items.push({ id: `dislike:${i}`, text: `Operator dislikes ${v}` }))
  memory.notes.forEach((v, i) => items.push({ id: `note:${i}`, text: v }))
  for (const [k, v] of Object.entries(memory.facts)) items.push({ id: `fact:${k}`, text: `${k}: ${v}` })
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
  opts: { k?: number; embedder?: Embedder | null } = {}
): Promise<Retrieved> {
  const k = opts.k ?? 5
  if (!opts.embedder) return { method: 'bm25', items: bm25Rank(query, items, k), fallbackReason: 'no embedder' }
  try {
    const vecs = await opts.embedder.embed([query, ...items.map((i) => i.text)])
    if (vecs.length !== items.length + 1) throw new Error('embedder returned wrong count')
    const [qv, ...iv] = vecs
    const ranked = items
      .map((item, i) => ({ item, score: cosine(qv, iv[i]) }))
      .sort((a, b) => b.score - a.score)
      .slice(0, k)
    return { method: 'embedding', items: ranked }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    return { method: 'bm25', items: bm25Rank(query, items, k), fallbackReason: reason }
  }
}
