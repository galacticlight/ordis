import { describe, expect, it } from 'vitest'
import { LiveCaptionGuard, streamText } from '@shared/personality/engine'
import { guardOutgoing, isClean } from '@shared/personality/traps'

const SLIP =
  'Tedious, is it not, Operator? Ordis would enjoy SCRAPPING THIS ...uh, tidying the desk, but sadly this... clutter still serves you and your projects. A necessary evil.'
const FAULT = guardOutgoing('PURGING THIS RUBBLE NOW')

function run(deltas: readonly string[]): { text: string; emitted: string; faulted: boolean } {
  const live = new LiveCaptionGuard()
  const chunks = deltas.flatMap((d) => live.push(d))
  chunks.push(...live.finish())
  const text = chunks.at(-1)?.value ?? ''
  const emitted = chunks
    .filter((c) => c.type === 'token')
    .map((c) => c.value)
    .join('')
  return { text, emitted, faulted: text === FAULT }
}

const chars = (s: string): string[] => Array.from(s)

describe('F-2: a streamed slip survives its ellipsis arriving in pieces', () => {
  const before = 'Tedious, is it not, Operator? Ordis would enjoy SCRAPPING THIS'
  const after = 'uh, tidying the desk, but sadly this... clutter still serves you and your projects. A necessary evil.'
  const splits: Record<string, string[]> = {
    'one character at a time': chars(SLIP),
    'lone dot then two dots (tight)': [before, '.', '..', after],
    'space-dot then two dots': [before, ' .', '..', after],
    'space-dot, dot, dot': [before, ' .', '.', '.', after],
    'period, space, then the ellipsis': [before + '.', ' ...', after],
    'period, space, dot, then the rest': [before + '.', ' .', '..', after],
    'unicode ellipsis after a space': [before, ' …', after],
    'whole line at once': [SLIP],
    'word by word': SLIP.split(/(?<= )/)
  }
  for (const [name, deltas] of Object.entries(splits)) {
    it(`keeps the reply and the caption intact: ${name}`, () => {
      const out = run(deltas)
      expect(out.faulted).toBe(false)
      expect(out.text).not.toContain('Pardon Ordis')
      expect(out.text).toBe(deltas.join(''))
      expect(isClean(out.text)).toBe(true)
      expect(out.emitted).toBe(out.text)
    })
  }

  it('holds a lone trailing "." after a caps word until the next delta decides', () => {
    const live = new LiveCaptionGuard()
    expect(live.push('Ordis would enjoy SCRAPPING THIS .')).toEqual([])
    expect(live.text).toBe('')
    expect(live.push('..uh, tidying. ').length).toBeGreaterThan(0)
    expect(live.text).toBe('Ordis would enjoy SCRAPPING THIS ...uh, tidying. ')
  })

  it('releases a caps-ended sentence once the next sentence starts (the hold is one delta long)', () => {
    const live = new LiveCaptionGuard()
    expect(live.push('Wonderful, THANKS.')).toEqual([])
    const out = live.push(' Next')
    expect(out.map((c) => c.value).join('')).toBe('Wonderful, THANKS. ')
    expect(live.text).toBe('Wonderful, THANKS. ')
  })

  it('releases a held caps sentence at end of stream', () => {
    const live = new LiveCaptionGuard()
    live.push('Wonderful, THANKS.')
    const done = live.finish()
    expect(done.at(-1)?.value).toBe('Wonderful, THANKS.')
  })

  it('still fails uncorrected rage, streamed one character at a time', () => {
    for (const line of [
      'Ordis would enjoy PURGING THIS mess.',
      'I FEAR NOTHING. TEAR THEM apart.',
      'Ordis would enjoy PURGING THIS.',
      'Ordis would enjoy PURGING THIS. Then calm, Operator.',
      'Ordis would enjoy PURGING THIS!'
    ]) {
      const out = run(chars(line))
      expect(out.faulted, line).toBe(true)
      expect(out.emitted, line).not.toMatch(/PURGING|TEAR/)
    }
  })

  it('still fails a slip with a banned caps word, streamed in pieces', () => {
    const line = 'Ordis would enjoy KILL THIS ...uh, tidying, Operator. A necessary evil.'
    expect(run(chars(line)).faulted).toBe(true)
  })

  it('streamText stays whole for a slip (no flash of the fault line)', () => {
    const chunks = streamText(SLIP)
    expect(chunks.at(-1)?.value).toBe(SLIP)
  })
})

describe('mid-sentence ellipses do not split a streamed sentence', () => {
  it('holds "Wait... " until the sentence really ends', () => {
    const live = new LiveCaptionGuard()
    expect(live.push('Wait... ')).toEqual([])
    const out = live.push('What is that? ')
    expect(out.map((c) => c.value).join('')).toBe('Wait... What is that? ')
  })

  it('holds a unicode ellipsis the same way', () => {
    const live = new LiveCaptionGuard()
    expect(live.push('Hmm… ')).toEqual([])
    expect(live.push('Perhaps. ').map((c) => c.value).join('')).toBe('Hmm… Perhaps. ')
  })
})
