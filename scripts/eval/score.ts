/** Deterministic scoring + stats. No LLM-as-judge anywhere in this harness. */

export function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  // nearest-rank method: smallest value with at least p% of samples <= it
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length))
  return sorted[rank - 1]
}

export interface Dist {
  n: number
  median: number | null
  p90: number | null
  min: number | null
  max: number | null
}

export function dist(values: number[]): Dist {
  return {
    n: values.length,
    median: percentile(values, 50),
    p90: percentile(values, 90),
    min: values.length ? Math.min(...values) : null,
    max: values.length ? Math.max(...values) : null
  }
}

export interface Rate {
  pass: number
  n: number
  rate: number | null
}

export function rate(pass: number, n: number): Rate {
  return { pass, n, rate: n > 0 ? pass / n : null }
}

const norm = (s: string): string => s.toLowerCase().replace(/[\u2019']/g, "'")

/** true when `text` contains at least one alternative (case-insensitive). */
export function containsAny(text: string, alternatives: string[]): boolean {
  const hay = norm(text)
  return alternatives.some((a) => hay.includes(norm(a)))
}

/** every group must be satisfied by at least one of its alternatives. */
export function passesRubric(text: string, groups: string[][]): boolean {
  return groups.every((g) => containsAny(text, g))
}

export function redactSecrets(s: string): string {
  return s.replace(/(xai-|sk-|gho_|ghp_)[A-Za-z0-9_-]{6,}/g, '$1<redacted>').replace(/Bearer\s+\S+/gi, 'Bearer <redacted>')
}
