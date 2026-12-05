import { describe, expect, it } from 'vitest'
// @ts-expect-error plain .mjs script without type declarations
import { nearestRank } from '../scripts/benchFirstToken.mjs'

describe('benchmark percentile math', () => {
  it('nearest-rank p50/p90/p95 over 20 samples', () => {
    const sorted = Array.from({ length: 20 }, (_, i) => (i + 1) * 10)
    expect(nearestRank(sorted, 50)).toBe(100)
    expect(nearestRank(sorted, 90)).toBe(180)
    expect(nearestRank(sorted, 95)).toBe(190)
  })
  it('no samples stays unrecorded (null), never zero', () => {
    expect(nearestRank([], 50)).toBeNull()
  })
})
