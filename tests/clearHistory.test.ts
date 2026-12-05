import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { clearHistoryFile, loadHistoryFile, saveHistoryFile } from '../src/main/historyStore'
import { CLEAR_HISTORY_REPLY, handleHabitatTurn, isClearHistoryQuery } from '@shared/habitat/tasks'
import { createMemory } from '@shared/memory/operatorMemory'
import { newMessage } from '@shared/personality/engine'

const root = join(__dirname, '..')
let dir = ''
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ordis-clear-'))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe('clearHistoryFile', () => {
  it('atomically replaces history.json with an empty history (0600, no temp left)', () => {
    const file = join(dir, 'history.json')
    saveHistoryFile(file, [newMessage('operator', 'secret plan'), newMessage('ordis', 'noted')])
    clearHistoryFile(file)
    expect(loadHistoryFile(file)).toEqual([])
    expect(readFileSync(file, 'utf8')).not.toContain('secret plan')
    expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(readdirSync(dir)).toEqual(['history.json'])
  })
})

describe('clear-history chat command', () => {
  it.each([
    'clear our conversation',
    'Ordis, wipe the chat history',
    'forget this conversation',
    'delete all chat history',
    'clear history'
  ])('recognises "%s"', (text) => {
    expect(isClearHistoryQuery(text)).toBe(true)
  })

  it.each([
    "don't clear our conversation",
    'forget that I like tea',
    'remember that I like tea',
    'clear the note about tea',
    'set a timer for 5 minutes'
  ])('ignores "%s"', (text) => {
    expect(isClearHistoryQuery(text)).toBe(false)
  })

  it('handleHabitatTurn flags clearHistory and leaves Operator memory untouched', () => {
    const memory = createMemory({ notes: ['the foundry is loud'], likes: ['tea'] })
    const turn = handleHabitatTurn({ text: 'clear our conversation', memory, tasks: [], now: 1 })
    expect(turn.handled).toBe(true)
    expect(turn.clearHistory).toBe(true)
    expect(turn.reply).toBe(CLEAR_HISTORY_REPLY)
    expect(turn.memory).toBe(memory)
  })

  it('the existing forget-a-note path is not hijacked', () => {
    const memory = createMemory({ likes: ['tea'] })
    const turn = handleHabitatTurn({ text: 'forget that I like tea', memory, tasks: [], now: 1 })
    expect(turn.clearHistory).toBeUndefined()
  })
})

describe('IPC and Settings wiring (source guard; Electron not launched)', () => {
  const main = readFileSync(join(root, 'src/main/index.ts'), 'utf8')
  const preload = readFileSync(join(root, 'src/preload/index.ts'), 'utf8')
  const html = readFileSync(join(root, 'src/renderer/settings.html'), 'utf8')
  const settings = readFileSync(join(root, 'src/renderer/src/settings.ts'), 'utf8')

  it('main clears RAM history and disk through clearHistory()', () => {
    const body = /function clearConversationHistory\(\): void \{([\s\S]*?)\n\}/.exec(main)?.[1] ?? ''
    expect(body).toContain('history = []')
    expect(body).toContain('clearHistory()')
    expect(main).toContain("ipcMain.handle('history:clear'")
    expect(main).toContain('if (habitat.clearHistory) clearConversationHistory()')
  })

  it('preload exposes clearHistory and Settings has a confirmed button', () => {
    expect(preload).toContain("clearHistory: () => ipcRenderer.invoke('history:clear')")
    expect(html).toContain('id="clearHistory"')
    expect(settings).toMatch(/window\.confirm\([\s\S]*?\)\) return\s*\n\s*try \{\s*\n\s*(?:const result = )?await window\.ordis\.clearHistory\(\)/)
  })
})
