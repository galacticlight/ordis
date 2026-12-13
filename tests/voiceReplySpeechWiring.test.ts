import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * src/main/index.ts needs Electron, so the stale-stream wiring is pinned at source level: every
 * speech call inside runChat must go through the reply's stream, and a stale reply must not reach
 * cancelSpeech() through the live-delta reset path.
 */
const src = readFileSync(join(process.cwd(), 'src/main/index.ts'), 'utf8')
const start = src.indexOf('async function runChat(')
const end = src.indexOf('function trayIcon()')
const runChat = src.slice(start, end)

describe('runChat reply speech stream wiring', () => {
  it('opens a reply stream right after cancelSpeech()', () => {
    expect(start).toBeGreaterThan(0)
    expect(runChat).toMatch(/cancelSpeech\(\)\n\s*const speech = beginReplySpeech\(\)/)
  })

  it('every speak/speakLive call inside runChat is scoped to the stream', () => {
    const calls = runChat.match(/\bspeak(?:LiveDelta|LiveEnd|Chunks)?\([^\n]*\)/g) ?? []
    expect(calls.length).toBeGreaterThanOrEqual(10)
    for (const call of calls) expect(call).toMatch(/\bspeech\)/)
    expect(runChat).not.toMatch(/speechQueue\.enqueue/)
  })

  it('speakLiveDelta ignores a stale stream before it can reset (cancel) the queue', () => {
    const fn = src.slice(src.indexOf('function speakLiveDelta('), src.indexOf('function speakLiveEnd('))
    expect(fn.indexOf('!speech.stream.active')).toBeGreaterThan(-1)
    expect(fn.indexOf('!speech.stream.active')).toBeLessThan(fn.indexOf('applyLiveDelta('))
    expect(fn.indexOf('!speech.stream.active')).toBeLessThan(fn.indexOf('cancelSpeech()'))
    expect(fn).toMatch(/speech\.stream = speechQueue\.beginStream\(\)/)
  })

  it('reply-scoped enqueues go through the stream, unscoped ones only through enqueueSentence', () => {
    const fn = src.slice(src.indexOf('function enqueueSentence('), src.indexOf('function speak('))
    expect(fn).toContain('speech.stream.enqueue(sentence)')
    const outside = src.replace(fn, '')
    expect(outside.match(/speechQueue\.enqueue\(/g) ?? []).toHaveLength(0)
  })
})
