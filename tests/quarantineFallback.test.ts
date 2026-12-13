import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type * as Fs from 'node:fs'

/**
 * Fault injection for the quarantine fallback (OMRE-2). renameSync and copyFileSync can be made to throw
 * for quarantine sidecars only, so atomic writes (which also rename) keep working and a later save is real.
 */
const faults = vi.hoisted(() => ({ renameToSidecar: false, copy: false }))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof Fs>()
  const isSidecar = (p: unknown): boolean => String(p).includes('.corrupt-')
  return {
    ...actual,
    renameSync: (from: Parameters<typeof actual.renameSync>[0], to: Parameters<typeof actual.renameSync>[1]) => {
      if (faults.renameToSidecar && isSidecar(to)) {
        throw Object.assign(new Error('EPERM: injected rename failure'), { code: 'EPERM' })
      }
      return actual.renameSync(from, to)
    },
    copyFileSync: (
      from: Parameters<typeof actual.copyFileSync>[0],
      to: Parameters<typeof actual.copyFileSync>[1],
      mode?: number
    ) => {
      if (faults.copy) throw Object.assign(new Error('EACCES: injected copy failure'), { code: 'EACCES' })
      return actual.copyFileSync(from, to, mode)
    }
  }
})

import { preserveCorruptFile, quarantineCorruptFile, readOrQuarantineChecked } from '../src/main/quarantineCorrupt'
import { clearHistoryFile, historyDegraded, loadHistoryFile, saveHistoryFile } from '../src/main/historyStore'
import { loadProposalsFile, proposalsDegraded, saveProposalsFile } from '../src/main/proposalsStore'
import { emptyVectorCache, loadVectorCache, saveVectorCache, vectorCacheDegraded } from '../src/main/vectorCache'
import {
  loadAndMigrateMemory,
  loadMemoryGuarded,
  newMemoryDiskState,
  PRE_V2_BACKUP_NAME
} from '../src/main/memoryMigration'
import { parseHistoryJson } from '../src/shared/memory/chatHistory'
import { newMessage } from '../src/shared/personality/engine'

const CORRUPT = '{"messages":[{"role":"operator","content":"the foundry is loud"'

let dir = ''
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ordis-quarantine-fallback-'))
  faults.renameToSidecar = false
  faults.copy = false
})
afterEach(() => {
  faults.renameToSidecar = false
  faults.copy = false
  rmSync(dir, { recursive: true, force: true })
})

function modeOf(file: string): number {
  return statSync(file).mode & 0o777
}
function sidecars(name: string): string[] {
  return readdirSync(dir)
    .filter((n) => n.startsWith(`${name}.corrupt-`))
    .sort()
}

describe('preserveCorruptFile', () => {
  it('renames aside when rename works (unchanged behaviour)', () => {
    const file = join(dir, 'history.json')
    writeFileSync(file, CORRUPT)
    expect(preserveCorruptFile(file, 5)).toEqual({ kind: 'moved', sidecar: `${file}.corrupt-5` })
    expect(readdirSync(dir)).toEqual(['history.json.corrupt-5'])
  })

  it('copies to a 0600 sidecar when renameSync throws, leaving the corrupt original in place', () => {
    const file = join(dir, 'history.json')
    writeFileSync(file, CORRUPT, { mode: 0o644 })
    chmodSync(file, 0o644)
    faults.renameToSidecar = true
    expect(preserveCorruptFile(file, 5)).toEqual({ kind: 'copied', sidecar: `${file}.corrupt-5` })
    expect(readFileSync(file, 'utf8')).toBe(CORRUPT)
    expect(readFileSync(`${file}.corrupt-5`, 'utf8')).toBe(CORRUPT)
    expect(modeOf(`${file}.corrupt-5`)).toBe(0o600)
  })

  it('never overwrites an existing sidecar when copying', () => {
    const file = join(dir, 'history.json')
    writeFileSync(file, CORRUPT)
    writeFileSync(`${file}.corrupt-5`, 'older sidecar')
    faults.renameToSidecar = true
    expect(preserveCorruptFile(file, 5)).toEqual({ kind: 'copied', sidecar: `${file}.corrupt-5-1` })
    expect(readFileSync(`${file}.corrupt-5`, 'utf8')).toBe('older sidecar')
    expect(readFileSync(`${file}.corrupt-5-1`, 'utf8')).toBe(CORRUPT)
  })

  it('reports unpreserved when both renameSync and copyFileSync throw', () => {
    const file = join(dir, 'history.json')
    writeFileSync(file, CORRUPT)
    faults.renameToSidecar = true
    faults.copy = true
    expect(preserveCorruptFile(file, 5)).toEqual({ kind: 'unpreserved' })
    expect(readdirSync(dir)).toEqual(['history.json'])
    expect(readFileSync(file, 'utf8')).toBe(CORRUPT)
    expect(readOrQuarantineChecked(file, parseHistoryJson, [], 5)).toEqual({ value: [], unpreserved: true })
  })

  it('quarantineCorruptFile still returns null when the rename fails (callers use preserveCorruptFile)', () => {
    const file = join(dir, 'history.json')
    writeFileSync(file, CORRUPT)
    faults.renameToSidecar = true
    expect(quarantineCorruptFile(file, 5)).toBeNull()
  })
})

describe('history.json', () => {
  it('rename fails -> copy sidecar holds the original bytes at 0600, and a later save does not lose them', () => {
    const file = join(dir, 'history.json')
    writeFileSync(file, CORRUPT, { mode: 0o644 })
    chmodSync(file, 0o644)
    faults.renameToSidecar = true
    expect(loadHistoryFile(file, 11)).toEqual([])
    expect(historyDegraded()).toBe(false)
    expect(sidecars('history.json')).toEqual(['history.json.corrupt-11'])
    expect(modeOf(`${file}.corrupt-11`)).toBe(0o600)
    saveHistoryFile(file, [newMessage('operator', 'new turn')])
    expect(readFileSync(`${file}.corrupt-11`, 'utf8')).toBe(CORRUPT)
    expect(parseHistoryJson(readFileSync(file, 'utf8')).map((m) => m.content)).toEqual(['new turn'])
  })

  it('rename and copy fail -> degraded: save and clear are skipped, corrupt bytes stay, status is reported', () => {
    const file = join(dir, 'history.json')
    writeFileSync(file, CORRUPT)
    faults.renameToSidecar = true
    faults.copy = true
    expect(loadHistoryFile(file, 11)).toEqual([])
    expect(historyDegraded()).toBe(true)
    saveHistoryFile(file, [newMessage('operator', 'new turn')])
    clearHistoryFile(file)
    expect(readFileSync(file, 'utf8')).toBe(CORRUPT)
    expect(readdirSync(dir)).toEqual(['history.json'])
  })

  it('a later healthy load clears the degraded flag (per load, retried next start)', () => {
    const file = join(dir, 'history.json')
    writeFileSync(file, CORRUPT)
    faults.renameToSidecar = true
    faults.copy = true
    loadHistoryFile(file, 11)
    expect(historyDegraded()).toBe(true)
    faults.renameToSidecar = false
    faults.copy = false
    loadHistoryFile(file, 12)
    expect(historyDegraded()).toBe(false)
    expect(sidecars('history.json')).toEqual(['history.json.corrupt-12'])
  })
})

describe('proposals.json and memory-vectors.json', () => {
  it('proposals: rename fails -> copied sidecar at 0600 survives a later save', () => {
    const file = join(dir, 'proposals.json')
    writeFileSync(file, '[{"id":"a"')
    faults.renameToSidecar = true
    expect(loadProposalsFile(file, 21)).toEqual([])
    expect(proposalsDegraded()).toBe(false)
    saveProposalsFile(file, [])
    expect(readFileSync(`${file}.corrupt-21`, 'utf8')).toBe('[{"id":"a"')
    expect(modeOf(`${file}.corrupt-21`)).toBe(0o600)
  })

  it('proposals: rename and copy fail -> degraded, save skipped, corrupt bytes stay', () => {
    const file = join(dir, 'proposals.json')
    writeFileSync(file, '[{"id":"a"')
    faults.renameToSidecar = true
    faults.copy = true
    expect(loadProposalsFile(file, 21)).toEqual([])
    expect(proposalsDegraded()).toBe(true)
    saveProposalsFile(file, [])
    expect(readFileSync(file, 'utf8')).toBe('[{"id":"a"')
    expect(readdirSync(dir)).toEqual(['proposals.json'])
  })

  it('vectors: rename fails -> copied sidecar at 0600 survives a later save', () => {
    const file = join(dir, 'memory-vectors.json')
    writeFileSync(file, '{"version":1,"vec')
    faults.renameToSidecar = true
    expect(loadVectorCache(file, 31)).toEqual(emptyVectorCache())
    expect(vectorCacheDegraded()).toBe(false)
    saveVectorCache(file, emptyVectorCache())
    expect(readFileSync(`${file}.corrupt-31`, 'utf8')).toBe('{"version":1,"vec')
    expect(modeOf(`${file}.corrupt-31`)).toBe(0o600)
  })

  it('vectors: rename and copy fail -> degraded, save skipped, corrupt bytes stay', () => {
    const file = join(dir, 'memory-vectors.json')
    writeFileSync(file, '{"version":1,"vec')
    faults.renameToSidecar = true
    faults.copy = true
    loadVectorCache(file, 31)
    expect(vectorCacheDegraded()).toBe(true)
    saveVectorCache(file, emptyVectorCache())
    expect(readFileSync(file, 'utf8')).toBe('{"version":1,"vec')
  })
})

describe('memory.json (migration path)', () => {
  it('rename fails -> corrupt memory.json is copied to a 0600 sidecar and the result stays quarantined', () => {
    const file = join(dir, 'memory.json')
    writeFileSync(file, '{"notes":["tea"]')
    faults.renameToSidecar = true
    const r = loadAndMigrateMemory(file, join(dir, PRE_V2_BACKUP_NAME), 41)
    expect(r.result).toBe('quarantined')
    expect(readFileSync(`${file}.corrupt-41`, 'utf8')).toBe('{"notes":["tea"]')
    expect(modeOf(`${file}.corrupt-41`)).toBe(0o600)
  })

  it('rename and copy fail -> quarantine-failed, and loadMemoryGuarded enters degraded mode', () => {
    const file = join(dir, 'memory.json')
    writeFileSync(file, '{"notes":["tea"]')
    faults.renameToSidecar = true
    faults.copy = true
    expect(loadAndMigrateMemory(file, join(dir, PRE_V2_BACKUP_NAME), 41).result).toBe('quarantine-failed')
    const state = newMemoryDiskState()
    const logs: string[] = []
    loadMemoryGuarded(file, join(dir, PRE_V2_BACKUP_NAME), state, (m) => logs.push(m), 41)
    expect(state.degraded).toBe('quarantine-failed')
    expect(logs[0]).toMatch(/left untouched/)
    expect(readFileSync(file, 'utf8')).toBe('{"notes":["tea"]')
    expect(readdirSync(dir)).toEqual(['memory.json'])
  })
})

describe('wiring (source guards)', () => {
  const read = (p: string): string => readFileSync(join(__dirname, '..', p), 'utf8')

  it('store.ts keeps tasks.json RAM-only and skips saveTasks when the corrupt file could not be preserved', () => {
    const store = read('src/main/store.ts')
    expect(store).toContain('readOrQuarantineChecked(')
    expect(store).toMatch(/tasksDegraded = unpreserved/)
    expect(store).toMatch(/export function saveTasks[\s\S]*?if \(tasksDegraded\) return\s*\n\s*writeFileAtomic\(tasksFile\(\)/)
  })

  it('memory:status reports other degraded data files to the Settings window only', () => {
    const main = read('src/main/index.ts')
    // PR #20 changed fromSettings to take the IPC event (isTrustedEvent), so the guard checks fromSettings(e).
    expect(main).toMatch(/files: fromSettings\(e\) \? degradedDataFiles\(\) : \[\]/)
    expect(read('src/renderer/src/settings.ts')).toContain('quarantine-failed')
  })

  it('the copy fallback creates sidecars exclusively and at 0600', () => {
    const q = read('src/main/quarantineCorrupt.ts')
    expect(q).toContain('constants.COPYFILE_EXCL')
    expect(q).toContain('chmodSync(dest, SIDECAR_MODE)')
  })
})
