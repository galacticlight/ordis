/**
 * Raw tool-call markup in model TEXT must never reach a caption, the speech queue or history.
 *
 * Why it leaks: small local models (Qwen via llama.cpp) are trained on Hermes-style tool use and write
 * `<tool_call>{"name": "...", "arguments": {...}}</tool_call>` into `content`. With `tools` offered, the server
 * usually turns that into structured `tool_calls`; when the final round withholds tools (maxIterations spent), or the
 * server cannot parse the JSON, the markup stays in the text (eval D-2: 7 of 150 tool-layer runs; see
 * /workspace/ordis-research/EVAL-BEFORE-AFTER-2026-12-12.md section 5).
 *
 * The markup is DROPPED, never executed: only the structured `tool_calls` channel runs tools, so a block that came out
 * of a prompt-injected file cannot start a tool through the text.
 *
 * One helper, two shapes:
 * - `ToolMarkupFilter`: streaming. Holds back anything that could still turn into a tag (`<`, `<tool_`, `<tool_call `)
 *   and everything inside an open block, so a tag split across chunks never leaks.
 * - `stripToolCallMarkup`: the same filter over a whole string.
 * Handled: whitespace and attributes in the tag, any letter case, several blocks, a stray closing tag, and an unclosed
 * block (cut off by max_tokens), which is dropped to the end of the text. Other angle brackets (`2 < 3`) are untouched.
 */

const WORD = 'tool_call'

/** Regex source that matches every proper prefix of `word` (and the empty prefix), e.g. `(?:t(?:o(?:o)?)?)?`. */
function prefixOf(word: string): string {
  return word.split('').reduceRight((inner, ch) => `(?:${ch}${inner})?`, '')
}

const OPEN = new RegExp(`<\\s*${WORD}(?:\\s[^>]*)?>`, 'i')
const CLOSE = new RegExp(`<\\s*/\\s*${WORD}\\s*>`, 'i')
const ANY_TAG = new RegExp(`${OPEN.source}|${CLOSE.source}`, 'i')
/** Text that ends in the start of an opening or closing tag: it may still become one, so it is held back. */
const PARTIAL_TAG = new RegExp(`<\\s*(?:/\\s*)?${prefixOf(WORD)}\\s*$|<\\s*${WORD}\\s[^>]*$`, 'i')
/** Inside a block: a tail that may still become the closing tag. */
const PARTIAL_CLOSE = new RegExp(`<\\s*(?:/\\s*${prefixOf(WORD)}\\s*)?$`, 'i')
/** A dangling tag start at the very end of the stream, past the point of being ordinary text (">" never came). */
const DANGLING_TAG = /<\s*\/?\s*tool/i
/** A held tail longer than this cannot be a tag any more (attributes are short); release it as text. */
const MAX_HOLD = 512

export class ToolMarkupFilter {
  private held = ''
  private inBlock = false
  private lastEmitted = ''
  private dropSpace = false

  /** Feed one streamed chunk; returns the text that is safe to show or speak now (possibly ''). */
  push(chunk: string): string {
    return this.emit(this.scan(this.held + chunk, false))
  }

  /** End of stream: releases a held tail that turned out to be ordinary text and drops an unclosed block. */
  flush(): string {
    const out = this.emit(this.scan(this.held, true))
    this.held = ''
    this.inBlock = false
    return out
  }

  private scan(input: string, end: boolean): string {
    let text = input
    let out = ''
    this.held = ''
    for (;;) {
      if (this.inBlock) {
        const close = CLOSE.exec(text)
        if (!close) {
          // Drop the block body; keep only a tail that may still become the closing tag.
          const tail = end ? null : PARTIAL_CLOSE.exec(text)
          this.held = tail ? text.slice(tail.index) : ''
          return out
        }
        text = text.slice(close.index + close[0].length)
        this.inBlock = false
        this.dropSpace = true
        continue
      }
      const tag = ANY_TAG.exec(text)
      if (tag) {
        out += this.spaced(out, text.slice(0, tag.index))
        text = text.slice(tag.index + tag[0].length)
        if (OPEN.test(tag[0])) this.inBlock = true
        else this.dropSpace = true // a stray closing tag
        continue
      }
      const partial = PARTIAL_TAG.exec(text)
      const tail = partial ? text.slice(partial.index) : ''
      if (partial && !end && tail.length <= MAX_HOLD) {
        out += this.spaced(out, text.slice(0, partial.index))
        this.held = tail
        return out
      }
      if (partial && end && DANGLING_TAG.test(tail)) {
        // "<tool_ca" or "<tool_call name=" at the end of the reply is a cut-off tag, not prose.
        return out + this.spaced(out, text.slice(0, partial.index))
      }
      return out + this.spaced(out, text)
    }
  }

  /** After a dropped block, do not leave a doubled space or a leading space where the block stood. */
  private spaced(already: string, next: string): string {
    if (!this.dropSpace || next.length === 0) return next
    this.dropSpace = false
    const before = already.length > 0 ? already : this.lastEmitted
    return before.length === 0 || /\s$/.test(before) ? next.replace(/^\s+/, '') : next
  }

  private emit(out: string): string {
    if (out.length > 0) this.lastEmitted = out.slice(-1)
    return out
  }
}

/** The whole-string form of ToolMarkupFilter (final replies, stored text). */
export function stripToolCallMarkup(text: string): string {
  const filter = new ToolMarkupFilter()
  return filter.push(text) + filter.flush()
}

/** True when the text still contains tool-call markup (used by tests and assertions). */
export function hasToolCallMarkup(text: string): boolean {
  return ANY_TAG.test(text)
}
