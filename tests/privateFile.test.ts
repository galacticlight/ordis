import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ensureFileMode, ensurePrivateFileAndSidecars, PRIVATE_FILE_MODE } from '../src/main/privateFile'
import { loadAndMigrateMemory, MEMORY_FILE_MODE, PRE_V2_BACKUP_NAME } from '../src/main/memoryMigration'
import { serializeMemoryJson, createMemory } from '@shared/memory/operatorMemory'
import { loadHistoryFile, saveHistoryFile } from '../src/main/historyStore'
import { loadProposalsFile, saveProposalsFile } from '../src/main/proposalsStore'
import { emptyVectorCache, loadVectorCache, saveVectorCache } from '../src/main/vectorCache'
import { newMessage } from '@shared/personality/engine'
import type { MemoryProposal } from '@shared/memory/proposals'

const V1 = JSON.stringify(
  {
    operatorName: 'Prince Thai',
    addressAs: 'Operator',
    notes: ['the foundry is loud'],
    likes: [],
    dislikes: [],
    facts: {},
    updatedAt: 1
  },
  null,
  2
)

let dir = ''
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ordis-mode-'))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

function modeOf(file: string): number {
  return statSync(file).mode & 0o777
}

describe('ensureFileMode', () => {
  it('chmods an existing 0644 file to 0600 and is a no-op when already 0600 or missing', () => {
    const file = join(dir, 'memory.json')
    writeFileSync(file, 'x', { mode: 0o644 })
    expect(modeOf(file)).toBe(0o644)
    ensureFileMode(file)
    expect(modeOf(file)).toBe(PRIVATE_FILE_MODE)
    const before = statSync(file).mtimeMs
    ensureFileMode(file)
    expect(modeOf(file)).toBe(PRIVATE_FILE_MODE)
    expect(() => ensureFileMode(join(dir, 'absent.json'))).not.toThrow()
    expect(statSync(file).mtimeMs).toBe(before)
  })

  it('tightens corrupt sidecars next to the live file', () => {
    const file = join(dir, 'memory.json')
    const sidecar = `${file}.corrupt-9`
    writeFileSync(sidecar, '{', { mode: 0o644 })
    ensurePrivateFileAndSidecars(file)
    expect(modeOf(sidecar)).toBe(0o600)
  })
})

describe('memory.json and pre-migration copy are 0600', () => {
  it('a v1 -> v2 migration writes memory.json and the copy at 0600', () => {
    const file = join(dir, 'memory.json')
    const bak = join(dir, PRE_V2_BACKUP_NAME)
    writeFileSync(file, V1, { mode: 0o644 })
    expect(modeOf(file)).toBe(0o644)
    const r = loadAndMigrateMemory(file, bak, 5)
    expect(r.result).toBe('migrated')
    expect(modeOf(file)).toBe(MEMORY_FILE_MODE)
    expect(modeOf(bak)).toBe(0o600)
  })

  it('loading an already-current v2 file at 0644 chmods it to 0600 without rewriting', () => {
    const file = join(dir, 'memory.json')
    const bak = join(dir, PRE_V2_BACKUP_NAME)
    writeFileSync(file, V1, { mode: 0o644 })
    loadAndMigrateMemory(file, bak, 5)
    const v2 = readFileSync(file, 'utf8')
    chmodSync(file, 0o644)
    chmodSync(bak, 0o644)
    const r = loadAndMigrateMemory(file, bak, 9)
    expect(r.result).toBe('already-current')
    expect(readFileSync(file, 'utf8')).toBe(v2)
    expect(modeOf(file)).toBe(0o600)
    expect(modeOf(bak)).toBe(0o600)
  })

  it('a corrupt file is quarantined and the sidecar is 0600', () => {
    const file = join(dir, 'memory.json')
    writeFileSync(file, '{"notes":["tea"]', { mode: 0o644 })
    const r = loadAndMigrateMemory(file, join(dir, PRE_V2_BACKUP_NAME), 42)
    expect(r.result).toBe('quarantined')
    expect(modeOf(join(dir, 'memory.json.corrupt-42'))).toBe(0o600)
  })
})

describe('other memory data files tighten to 0600 on load', () => {
  it('history.json', () => {
    const file = join(dir, 'history.json')
    saveHistoryFile(file, [newMessage('operator', 'hi')])
    chmodSync(file, 0o644)
    expect(loadHistoryFile(file).map((m) => m.content)).toEqual(['hi'])
    expect(modeOf(file)).toBe(0o600)
  })

  it('proposals.json', () => {
    const file = join(dir, 'proposals.json')
    const p: MemoryProposal = {
      id: 'a',
      kind: 'like',
      text: 'jazz',
      source: 'regex',
      createdAt: 1,
      utterance: 'I like jazz'
    }
    saveProposalsFile(file, [p])
    chmodSync(file, 0o644)
    expect(loadProposalsFile(file)).toEqual([p])
    expect(modeOf(file)).toBe(0o600)
  })

  it('memory-vectors.json', () => {
    const file = join(dir, 'memory-vectors.json')
    const cache = emptyVectorCache()
    cache.vectors.abc = [1, 0]
    saveVectorCache(file, cache)
    chmodSync(file, 0o644)
    expect(loadVectorCache(file)).toEqual(cache)
    expect(modeOf(file)).toBe(0o600)
  })

  it('a 0644 history sidecar is tightened when the live file is loaded (or missing)', () => {
    const file = join(dir, 'history.json')
    writeFileSync(`${file}.corrupt-3`, '{', { mode: 0o644 })
    expect(loadHistoryFile(file, 3)).toEqual([])
    expect(modeOf(`${file}.corrupt-3`)).toBe(0o600)
    expect(readdirSync(dir)).toEqual(['history.json.corrupt-3'])
  })
})

describe('saveMemory wiring (source guard)', () => {
  it('store.ts writes memory.json with PRIVATE_FILE_MODE (0600)', () => {
    const store = readFileSync(join(__dirname, '../src/main/store.ts'), 'utf8')
    expect(store).toMatch(/writeFileAtomic\(memoryFile\(\), serializeMemoryJson\(memory\), PRIVATE_FILE_MODE\)/)
    expect(serializeMemoryJson(createMemory()).length).toBeGreaterThan(0)
  })
})
