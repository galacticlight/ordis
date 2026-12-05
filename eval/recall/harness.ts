import { readFileSync } from 'node:fs'
import { retrieve, type Embedder, type MemoryItem } from '../../src/shared/memory/retrieval'

export interface RecallItem {
  id: string
  status: 'seed' | 'draft' | 'final'
  source: string
  category: string
  memories: MemoryItem[]
  history: { role: 'operator' | 'ordis'; content: string }[]
  question: string
  expected_memory_ids: string[]
  answer_contains: string[]
}

export interface RetrievalRow {
  id: string
  method: string
  hit: boolean | null
  topIds: string[]
}

export function loadRecallSet(file: string): RecallItem[] {
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l, i) => {
      const item = JSON.parse(l) as RecallItem
      for (const key of ['id', 'status', 'source', 'category', 'question'] as const) {
        if (typeof item[key] !== 'string' || !item[key]) throw new Error(`line ${i + 1}: missing ${key}`)
      }
      if (!Array.isArray(item.memories) || !Array.isArray(item.history)) throw new Error(`line ${i + 1}: bad arrays`)
      if (!Array.isArray(item.expected_memory_ids) || !Array.isArray(item.answer_contains)) {
        throw new Error(`line ${i + 1}: bad expectations`)
      }
      return item
    })
}

/** Retrieval-only score. `hit` is null for items with no expected memory (history / forgotten). */
export async function runRetrievalEval(
  items: readonly RecallItem[],
  opts: { k?: number; embedder?: Embedder | null } = {}
): Promise<{ rows: RetrievalRow[]; scored: number; hits: number }> {
  const rows: RetrievalRow[] = []
  for (const item of items) {
    const res = await retrieve(item.question, item.memories, opts)
    const topIds = res.items.map((r) => r.item.id)
    const hit = item.expected_memory_ids.length === 0 ? null : item.expected_memory_ids.every((id) => topIds.includes(id))
    rows.push({ id: item.id, method: res.method, hit, topIds })
  }
  const scoredRows = rows.filter((r) => r.hit !== null)
  return { rows, scored: scoredRows.length, hits: scoredRows.filter((r) => r.hit).length }
}
