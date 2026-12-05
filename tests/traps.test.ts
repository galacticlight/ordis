import { describe, expect, it } from 'vitest'
import { detectTraps, guardOutgoing, hasTheatricalSlip, isClean, assertClean } from '@shared/personality/traps'
import { LiveCaptionGuard, streamText } from '@shared/personality/engine'
import { spokenFixtureLines } from '@shared/personality/pack'
import { NORTH_STAR } from '@shared/types'

describe('traps detect forbidden speech', () => {
  it('flags dash-splice capital bursts', () => {
    const hits = detectTraps('Operator, the habitat is — TEAR THEM APART — tidy.')
    expect(hits.some((h) => h.id === 'dash-caps-splice' || h.id === 'all-caps-burst')).toBe(true)
  })

  it('flags ALL-CAPS rage tokens', () => {
    expect(detectTraps('I FEAR NOTHING. TEAR THEM apart.').some((h) => h.id === 'all-caps-burst')).toBe(
      true
    )
  })

  it('allows the north star and ordinary Operator speech', () => {
    expect(isClean(NORTH_STAR)).toBe(true)
    expect(isClean('Welcome back, Operator. Integrity is holding. Wonderful.')).toBe(true)
  })

  it('allows a brief caps outburst only when it is repaired with ...uh,', () => {
    const slip =
      'Tedious, is it not, Operator? Ordis would enjoy SCRAPPING THIS ...uh, tidying it, but sadly this... clutter still serves you and your projects. A necessary evil.'
    expect(hasTheatricalSlip(slip)).toBe(true)
    expect(isClean(slip)).toBe(true)
    expect(isClean('Ordis would enjoy DUMPING THIS ...uh, sorting the backlog.')).toBe(true)
  })

  it('still flags uncorrected caps and violent slips', () => {
    expect(isClean('Ordis would enjoy SCRAPPING THIS mess.')).toBe(false)
    expect(detectTraps('I FEAR NOTHING. TEAR THEM apart.').some((h) => h.id === 'all-caps-burst')).toBe(true)
    expect(isClean('Ordis would enjoy TEAR THEM APART ...uh, tidying it.')).toBe(false)
  })

  it('guardOutgoing replaces trapped lines without injecting a second voice', () => {
    const out = guardOutgoing('I AM ORDAN and I WANT TO SCREAM')
    expect(isClean(out)).toBe(true)
    expect(out).toMatch(/Operator/)
    expect(out).not.toMatch(/I AM ORDAN/)
  })
})

describe('named forbidden patterns', () => {
  it('flags Star-Child, buried self-id, gore, hap-angry, and glitch splices', () => {
    expect(detectTraps('Hello, Star-Child.').some((h) => h.id === 'star-child')).toBe(true)
    expect(detectTraps('I am the Beast of Bones.').some((h) => h.id === 'buried-self-id')).toBe(true)
    expect(detectTraps('I am Ordan now.').some((h) => h.id === 'buried-self-id')).toBe(true)
    expect(detectTraps('Please return covered in blood.').some((h) => h.id === 'gore-relish')).toBe(
      true
    )
    expect(detectTraps('Ordis is hap-angry.').some((h) => h.id === 'hap-angry')).toBe(true)
    expect(detectTraps('Operatoooor, wait—waiting').some((h) => h.id === 'stutter-operator')).toBe(
      true
    )
    expect(detectTraps('Gun-gun-gun').some((h) => h.id === 'gun-stutter')).toBe(true)
    expect(detectTraps('status /glitch').some((h) => h.id === 'slash-flag')).toBe(true)
  })
})

describe('pack speech must stay clean', () => {
  it('fails the build if YAML spoken lines contain ALL-CAPS rage, Star-Child, or splices', () => {
    for (const line of spokenFixtureLines()) {
      assertClean(line, line.slice(0, 96))
      expect(isClean(line)).toBe(true)
    }
  })
})

describe('captions never flash a trap', () => {
  it('streamText only emits tokens after guardOutgoing', () => {
    const dirty = 'Operator, the habitat is — TEAR THEM APART — tidy.'
    const chunks = streamText(dirty)
    expect(chunks.length).toBeGreaterThan(0)
    for (const chunk of chunks) {
      expect(isClean(chunk.value)).toBe(true)
      expect(chunk.value).not.toMatch(/TEAR THEM APART/)
    }
    const done = chunks.at(-1)
    expect(done?.type).toBe('done')
    expect(done?.value).toBe(guardOutgoing(dirty))
  })
})

describe('live sentence-boundary guard', () => {
  it('emits a clean first sentence before the rest arrives', () => {
    const live = new LiveCaptionGuard()
    const mid = live.push('Integrity is holding. ')
    expect(mid.some((c) => c.type === 'token' && c.value.includes('Integrity'))).toBe(true)
    expect(mid.every((c) => isClean(c.value))).toBe(true)
    const done = live.finish()
    expect(done.at(-1)?.value).toContain('Integrity is holding.')
  })

  it('does not emit a dirty sentence as tokens', () => {
    const live = new LiveCaptionGuard()
    live.push('Integrity is holding. ')
    const dirty = live.push('The habitat is — TEAR THEM APART — tidy.')
    const rest = live.finish()
    const chunks = [...dirty, ...rest]
    for (const chunk of chunks) {
      expect(chunk.value).not.toMatch(/TEAR THEM APART/)
      expect(isClean(chunk.value)).toBe(true)
    }
  })
})

describe('live caption keeps theatrical slips in one sentence', () => {
  it('does not split at ...uh, or mid-sentence ellipses', () => {
    const slip =
      'Tedious, is it not, Operator? Ordis would enjoy SCRAPPING THIS ...uh, tidying the desk, but sadly this... clutter still serves you and your projects. A necessary evil.'
    const live = new LiveCaptionGuard()
    live.push(slip + ' ')
    const done = live.finish()
    const spoken = done.at(-1)?.value ?? ''
    expect(spoken).toContain('SCRAPPING THIS ...uh, tidying the desk')
    expect(spoken).toContain('this... clutter still serves you')
    expect(spoken).not.toMatch(/SCRAPPING THIS \s*$/)
    expect(isClean(spoken)).toBe(true)
  })
})
