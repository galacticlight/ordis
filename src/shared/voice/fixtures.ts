/**
 * Latency-harness fixture format (ordis-voice-latency-fixtures/1).
 *
 * A fixture directory holds manifest.json plus 16-bit PCM mono WAVs (any sample rate;
 * resampled to 16 kHz). Record each utterance the way push-to-talk captures it: start
 * recording when the key goes down, stop when it comes up, so the trailing silence is the
 * Operator's real release lag. Target: 20 utterances recorded on the Mac Mini M1.
 */
export const FIXTURE_FORMAT = 'ordis-voice-latency-fixtures/1'

export interface FixtureUtterance {
  id: string
  file: string
  /** Reference transcript, for a rough word-error check. */
  text: string
}

export interface FixtureManifest {
  format: typeof FIXTURE_FORMAT
  /** 'm1-recorded' for real runs; anything else is reported as non-representative. */
  source: string
  device?: string
  utterances: FixtureUtterance[]
}

export function parseManifest(raw: string): FixtureManifest {
  const data = JSON.parse(raw) as Partial<FixtureManifest>
  if (data.format !== FIXTURE_FORMAT) throw new Error(`manifest format must be ${FIXTURE_FORMAT}`)
  if (typeof data.source !== 'string' || !data.source) throw new Error('manifest.source is required')
  if (!Array.isArray(data.utterances) || data.utterances.length === 0) throw new Error('manifest.utterances is empty')
  const seen = new Set<string>()
  for (const u of data.utterances) {
    if (!u || typeof u.id !== 'string' || typeof u.file !== 'string' || typeof u.text !== 'string') {
      throw new Error('each utterance needs id, file, text')
    }
    if (u.file.includes('..') || u.file.startsWith('/')) throw new Error(`utterance ${u.id}: file must be relative`)
    if (seen.has(u.id)) throw new Error(`duplicate utterance id ${u.id}`)
    seen.add(u.id)
  }
  return data as FixtureManifest
}

/** Word error rate (Levenshtein over lowercase word tokens, punctuation stripped). */
export function wordErrorRate(reference: string, hypothesis: string): number {
  const norm = (s: string): string[] =>
    s
      .toLowerCase()
      .replace(/[^\p{L}\p{N}' ]+/gu, ' ')
      .split(/\s+/)
      .filter(Boolean)
  const r = norm(reference)
  const h = norm(hypothesis)
  if (r.length === 0) return h.length === 0 ? 0 : 1
  const prev = Array.from({ length: h.length + 1 }, (_, j) => j)
  for (let i = 1; i <= r.length; i++) {
    let diag = prev[0]!
    prev[0] = i
    for (let j = 1; j <= h.length; j++) {
      const tmp = prev[j]!
      prev[j] = Math.min(prev[j]! + 1, prev[j - 1]! + 1, diag + (r[i - 1] === h[j - 1] ? 0 : 1))
      diag = tmp
    }
  }
  return prev[h.length]! / r.length
}
