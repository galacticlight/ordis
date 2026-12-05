import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { capHistory, HISTORY_CAP, parseHistoryJson, serializeHistoryJson } from '@shared/memory/chatHistory'
import { composeMessages, newMessage } from '@shared/personality/engine'
import { createMemory } from '@shared/memory/operatorMemory'
import type { ChatMessage } from '@shared/types'
import type * as HistoryStore from '../src/main/historyStore'

let dir = ''
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ordis-history-'))
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

/** Fresh module instance = what a relaunched main process sees (no shared in-memory state). */
async function freshStore(): Promise<typeof HistoryStore> {
  vi.resetModules()
  return import('../src/main/historyStore')
}

function turn(i: number): ChatMessage[] {
  return [newMessage('operator', `question ${i}`), newMessage('ordis', `answer ${i}`)]
}

describe('chat history persists across relaunch', () => {
  it('a saved conversation is restored by a fresh process and reaches the model prompt', async () => {
    const file = join(dir, 'history.json')
    const first = await freshStore()
    const history = [newMessage('operator', 'My ship is called the Harbinger.'), newMessage('ordis', 'Noted, Operator.')]
    first.saveHistoryFile(file, history)

    const relaunched = await freshStore()
    const restored = relaunched.loadHistoryFile(file)
    expect(restored.map((m) => [m.role, m.content])).toEqual([
      ['operator', 'My ship is called the Harbinger.'],
      ['ordis', 'Noted, Operator.']
    ])
    const messages = composeMessages(createMemory(), restored, 'What is my ship called?')
    expect(messages.map((m) => m.content)).toContain('My ship is called the Harbinger.')
  })

  it('caps to HISTORY_CAP on save and load', async () => {
    const file = join(dir, 'history.json')
    const store = await freshStore()
    const many = Array.from({ length: 30 }, (_, i) => turn(i)).flat()
    store.saveHistoryFile(file, many)
    const restored = store.loadHistoryFile(file)
    expect(restored).toHaveLength(HISTORY_CAP)
    expect(restored.at(-1)?.content).toBe('answer 29')
    expect(capHistory(many)).toHaveLength(HISTORY_CAP)
  })

  it('writes owner-only (0600) and leaves no temp file', async () => {
    const file = join(dir, 'history.json')
    const store = await freshStore()
    store.saveHistoryFile(file, turn(1))
    expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(readdirSync(dir)).toEqual(['history.json'])
  })

  it('missing file loads as empty history', async () => {
    const store = await freshStore()
    expect(store.loadHistoryFile(join(dir, 'history.json'))).toEqual([])
  })

  it('quarantines a truncated history.json instead of overwriting it', async () => {
    const file = join(dir, 'history.json')
    const truncated = '{"version":1,"messages":[{"role":"operator","content":"hel'
    writeFileSync(file, truncated)
    const store = await freshStore()
    expect(store.loadHistoryFile(file, 77)).toEqual([])
    expect(readdirSync(dir)).toEqual(['history.json.corrupt-77'])
    expect(readFileSync(join(dir, 'history.json.corrupt-77'), 'utf8')).toBe(truncated)
  })

  it('quarantines valid JSON of the wrong shape', async () => {
    const file = join(dir, 'history.json')
    writeFileSync(file, '{"notes":["tea"]}')
    const store = await freshStore()
    expect(store.loadHistoryFile(file, 5)).toEqual([])
    expect(readdirSync(dir)).toEqual(['history.json.corrupt-5'])
  })
})

describe('parseHistoryJson', () => {
  it('drops malformed entries but keeps good ones', () => {
    const raw = JSON.stringify({
      version: 1,
      messages: [
        { id: 'a', role: 'operator', content: 'hi', createdAt: 1 },
        { role: 'hacker', content: 'x' },
        { role: 'ordis' },
        'junk',
        { role: 'ordis', content: 'hello', createdAt: 2 }
      ]
    })
    const out = parseHistoryJson(raw)
    expect(out.map((m) => m.content)).toEqual(['hi', 'hello'])
    expect(out[1].id).toBe('restored-2')
  })

  it('accepts a bare array and round-trips through serialize', () => {
    const msgs = turn(3)
    expect(parseHistoryJson(JSON.stringify(msgs))).toEqual(msgs)
    expect(parseHistoryJson(serializeHistoryJson(msgs))).toEqual(msgs)
    expect(JSON.parse(serializeHistoryJson(msgs)).version).toBe(1)
  })
})

describe('main process wiring (source guard; Electron is not launched in unit tests)', () => {
  const src = readFileSync(join(__dirname, '../src/main/index.ts'), 'utf8')
  it('loads history at startup and saves it in persist()', () => {
    expect(src).toMatch(/memory = loadMemory\(\)\s*\n\s*history = loadHistory\(\)/)
    const persistBody = /function persist\(\): void \{([\s\S]*?)\n\}/.exec(src)?.[1] ?? ''
    expect(persistBody).toContain('saveHistory(history)')
  })
  it('uses the shared cap instead of a magic number', () => {
    expect(src).not.toMatch(/history\.length > 40/)
  })
})
