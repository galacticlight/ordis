import { describe, expect, it } from 'vitest'
import {
  MAX_CONTENT_ENTRIES_PER_LINE,
  MAX_SSE_LINE_CHARS,
  MAX_TOP_LOGPROBS_PER_TOKEN,
  parseSseTokenEntropies
} from '@shared/llm/tokenEntropy'

// QA PQE-36 L-1: the logprobs parser had no size cap (tokenEntropy.ts content/top_logprobs loops).
const top = (n: number) => Array.from({ length: n }, (_, i) => ({ id: i, token: 'alt' + i, bytes: [], logprob: -0.5 - i }))
const entry = (n: number) => ({ id: 1, token: 'tok', bytes: [], logprob: -0.5, top_logprobs: top(n) })
const line = (content: unknown[]) => 'data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content: 'x' }, logprobs: { content } }] })

describe('logprobs parser size caps (QA L-1)', () => {
  it('normal llama-server lines still parse', () => {
    const out = parseSseTokenEntropies(line([entry(5)]))
    expect(out).toHaveLength(1)
    expect(out[0]?.k).toBe(5)
  })

  it('a line longer than MAX_SSE_LINE_CHARS is not parsed (returns [])', () => {
    const big = line(Array.from({ length: 40 }, () => entry(2000)))
    expect(big.length).toBeGreaterThan(MAX_SSE_LINE_CHARS)
    expect(parseSseTokenEntropies(big)).toEqual([])
  })

  it('caps the number of content entries read from one line', () => {
    const n = MAX_CONTENT_ENTRIES_PER_LINE + 20
    const l = line(Array.from({ length: n }, () => entry(3)))
    expect(l.length).toBeLessThanOrEqual(MAX_SSE_LINE_CHARS)
    expect(parseSseTokenEntropies(l)).toHaveLength(MAX_CONTENT_ENTRIES_PER_LINE)
  })

  it('skips an entry whose top_logprobs exceeds MAX_TOP_LOGPROBS_PER_TOKEN, keeps the others', () => {
    const l = line([entry(MAX_TOP_LOGPROBS_PER_TOKEN + 1), entry(4)])
    expect(l.length).toBeLessThanOrEqual(MAX_SSE_LINE_CHARS)
    const out = parseSseTokenEntropies(l)
    expect(out).toHaveLength(1)
    expect(out[0]?.k).toBe(4)
  })

  it('accepts exactly the caps', () => {
    expect(parseSseTokenEntropies(line([entry(MAX_TOP_LOGPROBS_PER_TOKEN)]))[0]?.k).toBe(MAX_TOP_LOGPROBS_PER_TOKEN)
    expect(parseSseTokenEntropies(line(Array.from({ length: MAX_CONTENT_ENTRIES_PER_LINE }, () => entry(2))))).toHaveLength(
      MAX_CONTENT_ENTRIES_PER_LINE
    )
  })
})
