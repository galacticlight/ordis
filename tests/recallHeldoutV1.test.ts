import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { loadRecallSet, runRetrievalEval } from '../eval/recall/harness'
import { loadCorpus, validateRecallSet, V1_CATEGORIES } from '../eval/recall/validate'
import { installNetworkGuard, type NetworkGuard } from './helpers/networkGuard'

let guard: NetworkGuard
beforeEach(() => {
  guard = installNetworkGuard()
})
afterEach(() => guard.restore())

const dir = join(__dirname, '../eval/recall')

describe('recall.heldout.v1.jsonl', () => {
  const items = loadRecallSet(join(dir, 'recall.heldout.v1.jsonl'))

  it('is a valid 54-item set whose ids all exist in the held-out corpus', () => {
    expect(validateRecallSet(items, loadCorpus(join(dir, 'recall.corpus.heldout.v1.json')), 54)).toEqual([])
    expect(new Set(items.map((i) => i.category))).toEqual(new Set(V1_CATEGORIES))
    expect(items.filter((i) => i.category === 'temporal').every((i) => (i.superseded_memory_ids?.length ?? 0) >= 2)).toBe(
      true
    )
  })

  it('runs through the retrieval harness offline (format check, not an accuracy claim)', async () => {
    const result = await runRetrievalEval(items, { k: 3 })
    expect(result.rows).toHaveLength(54)
    expect(result.scored).toBe(items.filter((i) => i.expected_memory_ids.length > 0).length)
    expect(guard.calls).toEqual([])
  })
})
