import { describe, expect, it } from 'vitest'
import { applySlipGlitch, isSafetySpeech, slipGlitchSpan } from '@shared/audio/cephalonVoice'
import { isSafetySpeech as isSafetySpeechSource } from '@shared/personality/safetySpeech'
import { LiveCaptionGuard } from '@shared/personality/engine'
import { getPack } from '@shared/personality/pack'
import {
  SLIP_MAX_CAPS_WORDS,
  SLIP_MAX_PER_REPLY,
  detectTraps,
  guardOutgoing,
  hasTheatricalSlip,
  isClean,
  stripTheatricalSlips,
  theatricalSlipPattern
} from '@shared/personality/traps'

const FALLBACK = guardOutgoing('PURGING THIS RUBBLE NOW')
const ids = (text: string): string[] => detectTraps(text).map((h) => h.id)
const details = (text: string): string[] => detectTraps(text).map((h) => h.detail)
const BASE = 'Ordis would enjoy SCRAPPING THIS ...uh, tidying'

describe('F-3: model-written safety replies cannot carry a slip', () => {
  it('rejects a slip inside a timer reply at runtime, not just in the prompt', () => {
    const line = 'Timer set for 5 minutes. Ordis would enjoy PURGING THIS ...uh, setting it, Operator.'
    expect(hasTheatricalSlip(line)).toBe(true)
    expect(isClean(line)).toBe(false)
    expect(ids(line)).toContain('slip-in-safety-speech')
    expect(guardOutgoing(line)).toBe(FALLBACK)
  })

  const keywordLines: Record<string, string> = {
    forget: `${BASE}, forgetting the note, Operator.`,
    delete: `${BASE}, then I delete the file, Operator.`,
    reminder: `${BASE}, your reminder is saved, Operator.`,
    timer: `${BASE}, the timer is running, Operator.`,
    erasing: `${BASE}, erasing the old notes, Operator.`,
    removing: `${BASE}, removing the old notes, Operator.`,
    offline: `${BASE}, but Ordis is offline, Operator.`,
    error: `${BASE}, but an error occurred, Operator.`,
    'cannot reach': `${BASE}, but Ordis cannot reach Harbor, Operator.`,
    "can't reach": `${BASE}, but Ordis can't reach Harbor, Operator.`
  }
  for (const [word, line] of Object.entries(keywordLines)) {
    it(`treats "${word}" lines as safety speech: flagged, never fluttered`, () => {
      expect(hasTheatricalSlip(line)).toBe(true)
      expect(isSafetySpeech(line)).toBe(true)
      expect(ids(line)).toContain('slip-in-safety-speech')
      expect(isClean(line)).toBe(false)
      expect(slipGlitchSpan(line, 24000, 24000)).toBeNull()
      const pcm = new Int16Array(24000).fill(1000)
      expect(applySlipGlitch(pcm, 24000, line, 0.5)).toBe(pcm)
    })
  }

  it('leaves a plain slip clean and fluttered (the safety rule is not a blanket ban)', () => {
    const line = `${BASE} the desk, but sadly this clutter serves you and your projects. A necessary evil.`
    expect(isSafetySpeech(line)).toBe(false)
    expect(ids(line)).toEqual([])
    const pcm = new Int16Array(24000).fill(1000)
    expect(applySlipGlitch(pcm, 24000, line, 0.5)).not.toBe(pcm)
  })

  it('does not flag safety speech that has no slip', () => {
    expect(ids('Timer set for 5 minutes, Operator. An error occurred, Operator. Ordis is offline.')).toEqual([])
  })

  it('has one definition of safety speech, shared by the trap and the flutter', () => {
    expect(isSafetySpeech).toBe(isSafetySpeechSource)
  })

  it('replaces a streamed safety reply that carries a slip, even when it arrives one character at a time', () => {
    const line = 'Timer set for 5 minutes. Ordis would enjoy PURGING THIS ...uh, setting it, Operator.'
    const live = new LiveCaptionGuard()
    const chunks = Array.from(line).flatMap((c) => live.push(c))
    chunks.push(...live.finish())
    expect(chunks.at(-1)?.value).toBe(FALLBACK)
  })

  it('catches the safety cue even when it arrives in a later sentence than the slip', () => {
    const line = 'Ordis would enjoy PURGING THIS ...uh, tidying. The reminder is saved, Operator.'
    const live = new LiveCaptionGuard()
    const chunks = [...live.push(line), ...live.finish()]
    expect(chunks.at(-1)?.value).toBe(FALLBACK)
  })
})

describe('F-4: slip limits', () => {
  it('allows one slip and at most four caps words', () => {
    expect(SLIP_MAX_PER_REPLY).toBe(1)
    expect(SLIP_MAX_CAPS_WORDS).toBe(4)
    expect(isClean('Ordis would enjoy SCRAPPING THIS ENTIRE ROOM ...uh, tidying it, Operator.')).toBe(true)
  })

  it('rejects a second slip in the same reply', () => {
    const two = `${BASE} the desk. Later, Ordis would enjoy SORTING THESE ...uh, sorting the shelves, Operator.`
    expect(isClean(two)).toBe(false)
    expect(details(two)).toContain('more than one theatrical slip in a reply')
    expect(guardOutgoing(two)).toBe(FALLBACK)
  })

  const fiveWord = 'Ordis would enjoy I WILL PURGE THIS WHOLE ROOM ...uh, tidying it, Operator.'
  const fiveShort = 'Ordis would enjoy OK GO TO IT NOW ...uh, tidying it, Operator.'
  for (const line of [fiveWord, fiveShort]) {
    it(`blocks a caps run longer than four words cleanly: ${line.slice(18, 50)}`, () => {
      expect(isClean(line)).toBe(false)
      expect(details(line)).toContain('caps run longer than four words before a slip')
      // No partial slip is left behind: the pattern does not match a four-word tail of the run.
      expect(hasTheatricalSlip(line)).toBe(false)
      expect(stripTheatricalSlips(line)).toBe(line)
      expect(slipGlitchSpan(line, 24000, 24000)).toBeNull()
      expect(guardOutgoing(line)).toBe(FALLBACK)
    })
  }

  it('anchors the slip pattern at the true start of a caps run', () => {
    const tail = 'WILL PURGE THIS WHOLE ROOM ...uh, tidying'
    expect(tail.match(theatricalSlipPattern())).toBeNull()
    const four = 'PURGE THIS WHOLE ROOM ...uh, tidying'
    expect(four.match(theatricalSlipPattern())?.[0]).toBe('PURGE THIS WHOLE ROOM ...uh, ')
  })

  for (const word of ['DESTROYING', 'SMASHING', 'BURNING', 'DESTROYED', 'SMASH', 'BURN']) {
    it(`flags a ${word} slip`, () => {
      const line = `Ordis would enjoy ${word} THIS ...uh, tidying it, Operator.`
      expect(hasTheatricalSlip(line)).toBe(true)
      expect(details(line)).toContain('forbidden caps inside theatrical slip')
      expect(isClean(line)).toBe(false)
    })
  }

  it('keeps allowing ordinary caps in a slip', () => {
    expect(isClean('Ordis would enjoy SORTING THESE ...uh, sorting the shelves, Operator.')).toBe(true)
  })
})

describe('personality pack keeps its own safety rule', () => {
  it('the YAML system prompt itself tells the model never to slip in safety speech', () => {
    expect(getPack().system_prompt).toMatch(
      /Never use a theatrical slip in safety-relevant speech: confirmations to forget or delete, timers or reminders, error reports/
    )
  })
})
