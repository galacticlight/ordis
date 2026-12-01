import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const spike = readFileSync(join(__dirname, '..', 'SPIKE.md'), 'utf8')

describe('SPIKE.md Steering Harness v1 record', () => {
  it('keeps findings before recommendations, with assumptions and unverified items listed', () => {
    const at = (h: string): number => spike.indexOf(`\n${h}`)
    expect(at('### Findings')).toBeGreaterThan(-1)
    expect(at('### Trade study')).toBeGreaterThan(at('### Findings'))
    expect(at('### Assumptions')).toBeGreaterThan(at('### Trade study'))
    expect(at('### Recommendations')).toBeGreaterThan(at('### Assumptions'))
    expect(at('### Unverified or out of evidence')).toBeGreaterThan(at('### Recommendations'))
  })

  it('trade-study criterion weights total 100%', () => {
    const weights = [...spike.matchAll(/^\| C\d \|[^|]*\| (\d+)% \|/gm)].map((m) => Number(m[1]))
    expect(weights.length).toBeGreaterThanOrEqual(2)
    expect(weights.reduce((a, b) => a + b, 0)).toBe(100)
  })

  it('weighted scores follow the table weights and scores', () => {
    const rows = [...spike.matchAll(/^\| C\d \|[^|]*\| (\d+)% \| (\d) \| (\d) \|/gm)].map((m) => ({
      w: Number(m[1]),
      mesh: Number(m[2]),
      ray: Number(m[3])
    }))
    const score = (pick: 'mesh' | 'ray'): number => rows.reduce((a, r) => a + r.w * r[pick], 0) / 100
    expect(spike).toContain(`**${score('mesh').toFixed(2)}** | **${score('ray').toFixed(2)}**`)
  })

  it('does not carry a personal email or name', () => {
    expect(spike).not.toMatch(/[\w.+-]+@(?!users\.noreply\.github\.com)[\w-]+\.\w+/)
  })
})
