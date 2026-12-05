import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { containsAny, dist, passesRubric, percentile, redactSecrets } from '../scripts/eval/score'
import { detectMachineTag, MACHINE_TAGS } from '../scripts/eval/machine'

describe('eval harness (G8) self-checks', () => {
  it('nearest-rank percentile, median and p90', () => {
    expect(percentile([], 50)).toBeNull()
    expect(percentile([5, 1, 3], 50)).toBe(3)
    expect(dist([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])).toMatchObject({ n: 10, median: 5, p90: 9, min: 1, max: 10 })
  })

  it('deterministic rubric: every group needs one alternative', () => {
    expect(containsAny('The answer is CANBERRA.', ['canberra'])).toBe(true)
    expect(passesRubric('red, green and blue', [['red'], ['green'], ['blue']])).toBe(true)
    expect(passesRubric('red and blue', [['red'], ['green'], ['blue']])).toBe(false)
  })

  it('never lets a key-shaped string through', () => {
    expect(redactSecrets('bad key xai-ABCDEFGHIJKLMNOP and Bearer abc')).toBe('bad key xai-<redacted> and Bearer <redacted>')
  })

  it('machine tags are exactly the three agreed values', () => {
    expect([...MACHINE_TAGS]).toEqual(['box', 'M1 16 GB', 'M5 Pro 64 GB'])
    if (process.platform === 'linux') expect(detectMachineTag('Intel Xeon', 15.6)).toBe('box')
  })

  it('turn.ts mirrors the runChat routing order in src/main/index.ts', () => {
    const src = readFileSync(join(process.cwd(), 'src/main/index.ts'), 'utf8')
    const body = src.slice(src.indexOf('async function runChat'))
    const order = ['canonicalReply(', 'handleHabitatTurn(', 'ingestOperatorUtterance(', 'composeMessages(', 'streamChatCompletion(']
    const idx = order.map((needle) => body.indexOf(needle))
    expect(idx.every((i) => i >= 0)).toBe(true)
    expect([...idx].sort((a, b) => a - b)).toEqual(idx)
  })
})
