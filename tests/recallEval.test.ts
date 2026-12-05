import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { loadRecallSet, runRetrievalEval } from '../eval/recall/harness'
import { installNetworkGuard, type NetworkGuard } from './helpers/networkGuard'

let guard: NetworkGuard
beforeEach(() => {
  guard = installNetworkGuard()
})
afterEach(() => guard.restore())

describe('recall eval harness skeleton', () => {
  it('loads the seed file and runs retrieval offline (format check, not an accuracy claim)', async () => {
    const items = loadRecallSet(join(__dirname, '../eval/recall/recall.seed.jsonl'))
    expect(items.every((i) => i.status === 'seed')).toBe(true)
    const result = await runRetrievalEval(items, { k: 3 })
    expect(result.rows).toHaveLength(items.length)
    expect(result.scored).toBeLessThanOrEqual(items.length)
    expect(guard.calls).toEqual([])
  })
})
