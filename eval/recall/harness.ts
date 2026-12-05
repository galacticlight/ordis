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
  /** Optional (v1). The correct reply is "I don't know"; `expected_memory_ids` must be empty. */
  expect_abstain?: boolean
  /** Optional (v1). Older, replaced memories; expected ids must rank above these when both surface. */
  superseded_memory_ids?: string[]
  /** Optional (v1). Case-insensitive substrings a correct answer must NOT contain (stale or lured values). */
  answer_excludes?: string[]
}

export interface RetrievalRow {
  id: string
  method: string
  hit: boolean | null
  /** v1. null unless the item has `superseded_memory_ids`; true when no stale id outranks an expected id. */
  staleOk?: boolean | null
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
      for (const key of ['superseded_memory_ids', 'answer_excludes'] as const) {
        if (item[key] !== undefined && !Array.isArray(item[key])) throw new Error(`line ${i + 1}: bad ${key}`)
      }
      if (item.expect_abstain !== undefined && typeof item.expect_abstain !== 'boolean') {
        throw new Error(`line ${i + 1}: bad expect_abstain`)
      }
      return item
    })
}

/** Retrieval-only score. `hit` is null for items with no expected memory (history / forgotten / abstain). */
export async function runRetrievalEval(
  items: readonly RecallItem[],
  opts: { k?: number; embedder?: Embedder | null } = {}
): Promise<{ rows: RetrievalRow[]; scored: number; hits: number }> {
  const rows: RetrievalRow[] = []
  for (const item of items) {
    const res = await retrieve(item.question, item.memories, opts)
    const topIds = res.items.map((r) => r.item.id)
    const hit = item.expected_memory_ids.length === 0 ? null : item.expected_memory_ids.every((id) => topIds.includes(id))
    // Stale check: the worst-ranked expected id must come before every superseded id that surfaced.
    let staleOk: boolean | null = null
    if (item.superseded_memory_ids?.length) {
      const exp = item.expected_memory_ids.map((id) => topIds.indexOf(id))
      const lastExpected = exp.includes(-1) ? Infinity : Math.max(...exp)
      const stale = item.superseded_memory_ids.map((id) => topIds.indexOf(id)).filter((p) => p >= 0)
      staleOk = lastExpected !== Infinity && stale.every((p) => p > lastExpected)
    }
    rows.push({ id: item.id, method: res.method, hit, staleOk, topIds })
  }
  const scoredRows = rows.filter((r) => r.hit !== null)
  return { rows, scored: scoredRows.length, hits: scoredRows.filter((r) => r.hit).length }
}
