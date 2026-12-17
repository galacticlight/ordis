/**
 * Viz-only (05-context-viz-brief.md §2 #6): per-token Shannon entropy from OpenAI-style streamed
 * choices[0].logprobs.content[*].top_logprobs (llama.cpp llama-server). Numbers only; token text is dropped.
 * The server returns only the top-k, so H is computed over the renormalized top-k and is an estimate:
 * topkMass (sum of the k probabilities, 0..1) says how much of the distribution it covers.
 */
export const VIZ_TOP_LOGPROBS = 5

export interface TokenEntropy {
  /** H = -sum(q * log2 q) over the top-k renormalized to sum 1. */
  bits: number
  /** Number of alternatives the server returned for this token. */
  k: number
  /** Sum of the top-k probabilities before renormalizing (1 = full distribution covered). */
  topkMass: number
}

export function entropyFromTopLogprobs(top: readonly { logprob?: unknown }[]): TokenEntropy | null {
  const ps: number[] = []
  for (const t of top) {
    const lp = t?.logprob
    if (typeof lp !== 'number' || !Number.isFinite(lp)) continue
    ps.push(Math.exp(lp))
  }
  const mass = ps.reduce((a, b) => a + b, 0)
  if (ps.length === 0 || !(mass > 0)) return null
  let bits = 0
  for (const p of ps) {
    const q = p / mass
    if (q > 0) bits -= q * Math.log2(q)
  }
  return { bits, k: ps.length, topkMass: Math.min(1, mass) }
}

/** Entropies carried by one SSE line, or [] when the line has none (or is not a JSON data line). */
export function parseSseTokenEntropies(line: string): TokenEntropy[] {
  const trimmed = line.trim()
  if (!trimmed.startsWith('data:')) return []
  const data = trimmed.slice(5).trim()
  if (data === '[DONE]') return []
  try {
    const json = JSON.parse(data) as { choices?: { logprobs?: { content?: { top_logprobs?: unknown }[] } | null }[] }
    const content = json.choices?.[0]?.logprobs?.content
    if (!Array.isArray(content)) return []
    const out: TokenEntropy[] = []
    for (const entry of content) {
      const top = entry?.top_logprobs
      if (!Array.isArray(top)) continue
      const e = entropyFromTopLogprobs(top as { logprob?: unknown }[])
      if (e) out.push(e)
    }
    return out
  } catch {
    return []
  }
}
