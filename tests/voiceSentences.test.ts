import { describe, expect, it } from 'vitest'
import { applyLiveDelta, SpeechChunker, splitSentences } from '../src/shared/voice/sentences'

describe('splitSentences', () => {
  it('splits plain sentences and merges very short fragments forward', () => {
    expect(splitSentences('Wonderful. Operator, the foundry is quiet. I make new memories.')).toEqual([
      'Wonderful. Operator, the foundry is quiet.',
      'I make new memories.'
    ])
    expect(splitSentences('Yes. No. Okay then, that is the plan for today, Operator.')).toEqual([
      'Yes. No. Okay then, that is the plan for today, Operator.'
    ])
  })

  it('handles ! and ? and trailing quotes', () => {
    expect(splitSentences('Version one is out now! Is it any good? "It works fine," she said. Done.')).toEqual([
      'Version one is out now!',
      'Is it any good? "It works fine," she said.',
      'Done.'
    ])
    expect(splitSentences('He looked at me and said "stop." Then he left the room quickly.')).toEqual([
      'He looked at me and said "stop."',
      'Then he left the room quickly.'
    ])
  })

  it('does not split decimals, versions or money', () => {
    expect(splitSentences('It costs $3.50 per unit today. Version 1.2.3 is out! Pi is 3.14159 roughly.')).toEqual([
      'It costs $3.50 per unit today.',
      'Version 1.2.3 is out!',
      'Pi is 3.14159 roughly.'
    ])
  })

  it('treats titles and dotted abbreviations as non-boundaries', () => {
    expect(splitSentences('Dr. Smith arrived at noon today. He said hello to everyone.')).toEqual([
      'Dr. Smith arrived at noon today.',
      'He said hello to everyone.'
    ])
    expect(splitSentences('See Mr. Jones, e.g. tomorrow morning, about it. Then we go home.')).toEqual([
      'See Mr. Jones, e.g. tomorrow morning, about it.',
      'Then we go home.'
    ])
    expect(splitSentences('See No. 5 and Fig. 3 for details. Yes.')).toEqual(['See No. 5 and Fig. 3 for details.', 'Yes.'])
    expect(splitSentences('J. R. R. Tolkien wrote it long ago. It is good.')).toEqual([
      'J. R. R. Tolkien wrote it long ago.',
      'It is good.'
    ])
  })

  it('soft abbreviations end a sentence only before a capital', () => {
    expect(splitSentences('Bring pens, paper, etc. and some snacks for later. We leave at 5 p.m. Then we sing songs all night.')).toEqual([
      'Bring pens, paper, etc. and some snacks for later.',
      'We leave at 5 p.m.',
      'Then we sing songs all night.'
    ])
    expect(splitSentences('Leave at 5 p.m. Then we sing songs all night.')).toEqual(['Leave at 5 p.m. Then we sing songs all night.'])
  })

  it('keeps ellipses inside one sentence', () => {
    expect(splitSentences('Well... I think so, truly. Maybe… not at all, though. Okay then.')).toEqual([
      'Well... I think so, truly.',
      'Maybe… not at all, though.',
      'Okay then.'
    ])
  })

  it('keeps a theatrical ...uh, slip in one spoken chunk', () => {
    const line =
      'Tedious, is it not, Operator? Ordis would enjoy SCRAPPING THIS ...uh, tidying the desk, but sadly this... clutter still serves you and your projects. A necessary evil.'
    const chunks = splitSentences(line)
    const withSlip = chunks.find((c) => c.includes('SCRAPPING THIS'))
    expect(withSlip).toBeDefined()
    expect(withSlip).toContain('SCRAPPING THIS ...uh, tidying the desk')
    expect(withSlip).toContain('this... clutter still serves you and your projects.')
    expect(chunks.join(' ')).toBe(line)
  })

  it('splits paragraph breaks and keeps list markers attached', () => {
    expect(splitSentences('First paragraph without punctuation\n\nSecond paragraph follows here.')).toEqual([
      'First paragraph without punctuation',
      'Second paragraph follows here.'
    ])
    expect(splitSentences('1. First item is here\n2. Second item is here')).toEqual(['1. First item is here 2. Second item is here'])
  })

  it('bounds very long runs at a clause mark, then at a word', () => {
    const clauses = `${'alpha beta gamma delta, '.repeat(14)}end`
    const out = splitSentences(clauses)
    expect(out.length).toBeGreaterThan(1)
    expect(out.every((c) => c.length <= 220)).toBe(true)
    expect(out.join(' ').replace(/\s+/g, ' ')).toBe(clauses.replace(/\s+/g, ' '))
    const noMarks = splitSentences('word '.repeat(150).trim())
    expect(noMarks.length).toBeGreaterThan(1)
    expect(noMarks.every((c) => c.length <= 300)).toBe(true)
    expect(noMarks.join(' ')).toBe('word '.repeat(150).trim())
  })

  it('returns [] for empty or whitespace input and never loses text', () => {
    expect(splitSentences('')).toEqual([])
    expect(splitSentences('  \n ')).toEqual([])
    expect(splitSentences('no terminator at all')).toEqual(['no terminator at all'])
    const text = 'Alpha is first, truly. Beta follows it! Gamma, however, is the third thing? Delta ends it all now.'
    expect(splitSentences(text).join(' ')).toBe(text)
  })
})

describe('SpeechChunker (streaming)', () => {
  it('emits a sentence as soon as its boundary is confirmed, across token splits', () => {
    const chunker = new SpeechChunker()
    expect(chunker.push('Hello the')).toEqual([])
    expect(chunker.push('re, Operator. ')).toEqual(['Hello there, Operator.'])
    expect(chunker.push('The foundry is quiet')).toEqual([])
    expect(chunker.flush()).toEqual(['The foundry is quiet'])
  })

  it('waits when a terminator sits at the end of the buffer', () => {
    const chunker = new SpeechChunker()
    expect(chunker.push('The reading is 5')).toEqual([])
    expect(chunker.push('.')).toEqual([])
    expect(chunker.push('5 degrees outside right now. ')).toEqual(['The reading is 5.5 degrees outside right now.'])
  })

  it('does not split after an abbreviation that arrives at a chunk edge', () => {
    const chunker = new SpeechChunker()
    expect(chunker.push('Please ask Dr. ')).toEqual([])
    expect(chunker.push('Smith about the results today. ')).toEqual(['Please ask Dr. Smith about the results today.'])
  })

  it('streamed output equals one-shot output', () => {
    const text = 'Dr. Who is here today? It is 5.5 degrees outside, truly. Well... maybe so! We leave at 5 p.m. Then we sing.'
    const whole = splitSentences(text)
    const chunker = new SpeechChunker()
    const streamed: string[] = []
    for (const ch of text) streamed.push(...chunker.push(ch))
    streamed.push(...chunker.flush())
    expect(streamed).toEqual(whole)
  })

  it('reset drops pending text', () => {
    const chunker = new SpeechChunker()
    chunker.push('Half a sentence')
    chunker.reset()
    expect(chunker.flush()).toEqual([])
  })
})

describe('applyLiveDelta (per-stream chunker)', () => {
  it('keeps two streams isolated so a shared chunker is not required', () => {
    const a = new SpeechChunker()
    const b = new SpeechChunker()
    const pa = { value: '' }
    const pb = { value: '' }
    expect(applyLiveDelta(a, 'Hello the', pa)).toEqual({ sentences: [], reset: false })
    expect(applyLiveDelta(b, 'Dr. ', pb)).toEqual({ sentences: [], reset: false })
    expect(applyLiveDelta(a, 'Hello there, Operator. ', pa).sentences).toEqual(['Hello there, Operator.'])
    // stream B still holds its own abbreviation, not stream A's leftover "Hello the"
    expect(applyLiveDelta(b, 'Dr. Smith arrived at noon today. ', pb).sentences).toEqual([
      'Dr. Smith arrived at noon today.'
    ])
    expect(applyLiveDelta(a, 'Hello there, Operator. The foundry is quiet.', pa).sentences).toEqual([])
    expect(a.flush()).toEqual(['The foundry is quiet.'])
    expect(b.flush()).toEqual([])
  })

  it('resets the given chunker when the stream is rewritten, without touching another stream', () => {
    const a = new SpeechChunker()
    const b = new SpeechChunker()
    const pa = { value: '' }
    const pb = { value: '' }
    applyLiveDelta(a, 'Half a sentence', pa)
    applyLiveDelta(b, 'Please ask Dr. ', pb)
    const rewritten = applyLiveDelta(a, 'Wonderful. Operator, the foundry is quiet. ', pa)
    expect(rewritten.reset).toBe(true)
    expect(rewritten.sentences).toEqual(['Wonderful. Operator, the foundry is quiet.'])
    expect(applyLiveDelta(b, 'Please ask Dr. Smith about the results today. ', pb).sentences).toEqual([
      'Please ask Dr. Smith about the results today.'
    ])
  })
})
