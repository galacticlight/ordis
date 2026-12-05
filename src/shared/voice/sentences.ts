/**
 * Sentence chunker for TTS (G6 sentence-by-sentence speech).
 *
 * Streaming-safe: push() text as it arrives and receive finished chunks; flush() at the end.
 * Bias is toward MERGING: a wrong merge only makes one chunk a little longer, a wrong split
 * puts a pause in the middle of a sentence. Rules:
 * - boundary = . ! ? (+ closing quotes/brackets) followed by whitespace, or a blank line;
 * - no boundary inside decimals/versions (3.5, v1.2.3: no whitespace after the dot);
 * - ellipses (".." / "…") are pauses, not boundaries;
 * - titles and dotted abbreviations (Mr., Dr., e.g., U.S.) never end a sentence; etc./a.m./p.m./
 *   Inc. end one only when the next word is capitalised; "No. 5" / "Fig. 3" (digit next) do not;
 * - single capital initials (J. R. R.) and list markers at line start (1.) do not;
 * - fragments shorter than minChars are merged into the next sentence;
 * - runs with no boundary are split at a clause mark past maxChars, or a word past hardMaxChars.
 * Pure: no I/O, no network.
 */
export interface ChunkerOptions {
  /** Merge sentences shorter than this (trimmed chars) into the next one. */
  minChars: number
  /** Past this length, prefer splitting at a clause mark (, ; : dash). */
  maxChars: number
  /** Past this length, split at the last space. */
  hardMaxChars: number
}

export const DEFAULT_CHUNKER_OPTIONS: ChunkerOptions = { minChars: 18, maxChars: 200, hardMaxChars: 300 }

const HARD_ABBREVIATIONS = new Set([
  'mr', 'mrs', 'ms', 'mx', 'dr', 'prof', 'sr', 'jr', 'st', 'mt', 'vs', 'gen', 'col', 'lt', 'sgt', 'capt',
  'cmdr', 'rev', 'hon', 'gov', 'sen', 'rep', 'fig', 'vol', 'no', 'cf', 'ph.d', 'e.g', 'i.e', 'u.s', 'u.k', 'u.n'
])
/** End a sentence only when the next word starts with a capital letter. */
const SOFT_ABBREVIATIONS = new Set(['etc', 'a.m', 'p.m', 'inc', 'ltd', 'co', 'corp', 'approx', 'est', 'dept', 'al'])

const TERMINATORS = '.!?…'
const CLOSERS = '\'"”’)]'

function isTerminator(ch: string | undefined): boolean {
  return ch !== undefined && TERMINATORS.includes(ch)
}

type Verdict = { kind: 'boundary'; end: number } | { kind: 'no' } | { kind: 'wait' }

/** Decide whether the terminator run starting at i ends a sentence. `end` includes trailing whitespace. */
function judge(buf: string, i: number, final: boolean): Verdict {
  let j = i
  while (isTerminator(buf[j])) j++
  const run = buf.slice(i, j)
  let k = j
  while (k < buf.length && CLOSERS.includes(buf[k]!)) k++
  if (k >= buf.length) {
    return final ? { kind: 'boundary', end: buf.length } : { kind: 'wait' }
  }
  if (!/\s/.test(buf[k]!)) return { kind: 'no' } // 3.5, v1.2, e.g.x
  let end = k
  while (end < buf.length && /\s/.test(buf[end]!)) end++
  if (/^(\.{2,}|…+)$/.test(run)) return { kind: 'no' } // ellipsis = pause
  if (run !== '.') return { kind: 'boundary', end }
  const before = buf.slice(0, i)
  const token = /([A-Za-z][A-Za-z.]*|\d+)$/.exec(before)?.[0] ?? ''
  const lower = token.toLowerCase()
  const nextCh = buf[end]
  if (end >= buf.length && !final && (HARD_ABBREVIATIONS.has(lower) || SOFT_ABBREVIATIONS.has(lower) || isInitial(token))) {
    return { kind: 'wait' }
  }
  if (/^\d+$/.test(token)) {
    const lineStart = before.slice(0, before.length - token.length)
    return /(^|\n)\s*$/.test(lineStart) ? { kind: 'no' } : { kind: 'boundary', end } // "1. item" vs "at 5. Then"
  }
  if (isInitial(token)) return { kind: 'no' }
  if (HARD_ABBREVIATIONS.has(lower)) {
    return { kind: 'no' }
  }
  if (SOFT_ABBREVIATIONS.has(lower)) {
    return nextCh !== undefined && /\p{Lu}/u.test(nextCh) ? { kind: 'boundary', end } : { kind: 'no' }
  }
  if (/^([A-Za-z]\.)+[A-Za-z]$/.test(token)) return { kind: 'no' } // other dotted acronyms
  return { kind: 'boundary', end }
}

/** A lone capital letter other than I / A ("J. R. R. Tolkien"). */
function isInitial(token: string): boolean {
  return /^\p{Lu}$/u.test(token) && token !== 'I' && token !== 'A'
}

function squash(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

export class SpeechChunker {
  private buf = ''
  private readonly opts: ChunkerOptions

  constructor(opts: Partial<ChunkerOptions> = {}) {
    this.opts = { ...DEFAULT_CHUNKER_OPTIONS, ...opts }
  }

  push(text: string): string[] {
    this.buf += text
    return this.drain(false)
  }

  flush(): string[] {
    return this.drain(true)
  }

  reset(): void {
    this.buf = ''
  }

  /** Unemitted text (for tests). */
  get pending(): string {
    return this.buf
  }

  private drain(final: boolean): string[] {
    const out: string[] = []
    for (;;) {
      const cut = this.nextCut(final)
      if (cut === null) break
      const chunk = squash(this.buf.slice(0, cut))
      this.buf = this.buf.slice(cut)
      if (chunk) out.push(chunk)
    }
    if (final) {
      const rest = squash(this.buf)
      this.buf = ''
      if (rest) out.push(rest)
    }
    return out
  }

  /** Index just past the next chunk, or null when more text (or a flush) is needed. */
  private nextCut(final: boolean): number | null {
    const { buf } = this
    const { minChars, maxChars } = this.opts
    let cut: number | null = null
    for (let i = 0; i < buf.length; i++) {
      const ch = buf[i]!
      if (ch === '\n') {
        const para = /^\n(?:[ \t]*\n)+[ \t]*/.exec(buf.slice(i))
        if (para) {
          const end = i + para[0].length
          if (squash(buf.slice(0, i)).length >= minChars) {
            cut = end
            break
          }
          i = end - 1
        }
        continue
      }
      if (!isTerminator(ch)) continue
      const v = judge(buf, i, final)
      if (v.kind === 'wait') break
      let j = i
      while (isTerminator(buf[j])) j++
      if (v.kind === 'no') {
        i = j - 1
        continue
      }
      if (squash(buf.slice(0, v.end)).length >= minChars) {
        cut = v.end
        break
      }
      i = v.end - 1
    }
    if (cut !== null && cut <= maxChars) return cut
    // No usable boundary yet (or the sentence is very long): bound the chunk length.
    const span = cut ?? buf.length
    if (span > maxChars) {
      const window = buf.slice(0, maxChars)
      const mark = Math.max(
        window.lastIndexOf(', '),
        window.lastIndexOf('; '),
        window.lastIndexOf(': '),
        window.lastIndexOf(' — '),
        window.lastIndexOf(' - ')
      )
      if (mark >= minChars) return mark + 2
      if (cut !== null) return cut
      if (buf.length > this.opts.hardMaxChars) {
        const hard = buf.slice(0, this.opts.hardMaxChars)
        const space = hard.lastIndexOf(' ')
        return space > minChars ? space + 1 : this.opts.hardMaxChars
      }
    }
    return cut
  }
}

/** Split a finished reply into speakable chunks. */
export function splitSentences(text: string, opts: Partial<ChunkerOptions> = {}): string[] {
  const chunker = new SpeechChunker(opts)
  return [...chunker.push(text), ...chunker.flush()]
}

/**
 * One increment of a streamed reply. `chunker` is per-stream: two Harbor turns must not share one.
 * Returns `reset: true` when the stream was rewritten (caller should cancel already-queued speech).
 */
export function applyLiveDelta(chunker: SpeechChunker, spoken: string, prefix: { value: string }): { sentences: string[]; reset: boolean } {
  if (spoken.length > prefix.value.length && spoken.startsWith(prefix.value)) {
    const sentences = chunker.push(spoken.slice(prefix.value.length))
    prefix.value = spoken
    return { sentences, reset: false }
  }
  if (spoken !== prefix.value) {
    chunker.reset()
    const sentences = chunker.push(spoken)
    prefix.value = spoken
    return { sentences, reset: true }
  }
  return { sentences: [], reset: false }
}
