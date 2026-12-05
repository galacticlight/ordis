import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  createMemory,
  forgetFromUtterance,
  memoryItemKey,
  parseMemoryJson,
  rememberNote,
  serializeMemoryJson,
  stampMemory,
  upgradeMemoryV1
} from '@shared/memory/operatorMemory'
import { itemsFromMemory, rankMemories } from '@shared/memory/retrieval'
import { writeFileAtomic } from '../src/main/atomicWrite'
import {
  loadAndMigrateMemory,
  loadMemoryGuarded,
  newMemoryDiskState,
  PRE_V2_BACKUP_NAME,
  type MemoryIo
} from '../src/main/memoryMigration'

/** A memory.json exactly as main @ b2bd97b wrote it: JSON.stringify(memory, null, 2), no schemaVersion. */
const V1 = JSON.stringify(
  {
    operatorName: 'Operator',
    addressAs: 'Operator',
    notes: ['Dentist appointment is on Tuesday at 3 pm', 'kayak paddle', 'Dentist appointment moved to Thursday at 11 am'],
    likes: ['green tea', 'jazz'],
    dislikes: ['loud music'],
    facts: { work: 'nights', ship: 'Harbinger' },
    updatedAt: 1_700_000_000_000
  },
  null,
  2
)

let dir = ''
let file = ''
let bak = ''
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ordis-memv2-'))
  file = join(dir, 'memory.json')
  bak = join(dir, PRE_V2_BACKUP_NAME)
})
afterEach(() => {
  try {
    chmodSync(dir, 0o755)
  } catch {
    // ignore
  }
  rmSync(dir, { recursive: true, force: true })
})

describe('v1 -> v2 migration', () => {
  it('is additive: every v1 field is kept exactly; only schemaVersion and itemMeta are added', () => {
    writeFileSync(file, V1)
    const { memory, result } = loadAndMigrateMemory(file, bak, 5)
    expect(result).toBe('migrated')
    const before = JSON.parse(V1) as Record<string, unknown>
    const after = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
    for (const [k, v] of Object.entries(before)) expect(after[k]).toEqual(v)
    expect(Object.keys(after).filter((k) => !(k in before)).sort()).toEqual(['itemMeta', 'schemaVersion'])
    expect(after.schemaVersion).toBe(2)
    expect(Object.keys(memory.itemMeta ?? {})).toHaveLength(8)
  })

  it('writes the pre-migration copy (exact v1 bytes, 0600) before the v2 file', () => {
    writeFileSync(file, V1)
    loadAndMigrateMemory(file, bak, 5)
    expect(readFileSync(bak, 'utf8')).toBe(V1)
    expect(statSync(bak).mode & 0o777).toBe(0o600)
    expect(readdirSync(dir).sort()).toEqual(['memory.json', PRE_V2_BACKUP_NAME])
  })

  it('is idempotent: a second load changes nothing and never overwrites the copy', () => {
    writeFileSync(file, V1)
    loadAndMigrateMemory(file, bak, 5)
    const v2 = readFileSync(file, 'utf8')
    const second = loadAndMigrateMemory(file, bak, 999)
    expect(second.result).toBe('already-current')
    expect(readFileSync(file, 'utf8')).toBe(v2)
    expect(readFileSync(bak, 'utf8')).toBe(V1)
  })

  it('keeps a copy from an earlier interrupted attempt (never overwritten)', () => {
    writeFileSync(bak, 'EARLIER COPY')
    writeFileSync(file, V1)
    expect(loadAndMigrateMemory(file, bak, 5).result).toBe('migrated')
    expect(readFileSync(bak, 'utf8')).toBe('EARLIER COPY')
  })

  it('if the copy cannot be written, memory.json stays v1 and untouched; upgrade retried next start', () => {
    writeFileSync(file, V1)
    const blocked = join(dir, 'ro')
    mkdirSync(blocked)
    chmodSync(blocked, 0o500)
    const r = loadAndMigrateMemory(file, join(blocked, PRE_V2_BACKUP_NAME), 5)
    if (process.getuid?.() === 0) return // root ignores directory permissions
    expect(r.result).toBe('backup-failed')
    expect(readFileSync(file, 'utf8')).toBe(V1)
    expect(r.memory.notes).toHaveLength(3)
  })

  it('a corrupt v1 file is still quarantined, with no backup and no v2 written', () => {
    writeFileSync(file, '{"notes":["tea"]')
    const r = loadAndMigrateMemory(file, bak, 42)
    expect(r.result).toBe('quarantined')
    expect(r.memory.notes).toEqual([])
    expect(readdirSync(dir)).toEqual(['memory.json.corrupt-42'])
  })

  it('missing file: fresh v2 memory, nothing written', () => {
    const r = loadAndMigrateMemory(file, bak, 1)
    expect(r.result).toBe('missing')
    expect(r.memory.itemMeta).toEqual({})
    expect(readdirSync(dir)).toEqual([])
  })
})

describe('recency runs off createdAt', () => {
  it('migration preserves the old append order exactly (newer note still wins)', () => {
    const migrated = upgradeMemoryV1(parseMemoryJson(V1), 5)
    const meta = migrated.itemMeta ?? {}
    const tue = meta[memoryItemKey('note', 'Dentist appointment is on Tuesday at 3 pm')]
    const thu = meta[memoryItemKey('note', 'Dentist appointment moved to Thursday at 11 am')]
    expect(thu.createdAt).toBeGreaterThan(tue.createdAt)
    expect(thu.migrated).toBe(true)
    expect(thu.createdAt).toBe(1_700_000_000_000)
  })

  it('createdAt, not array position, decides: an older note appended later still loses', () => {
    const m = createMemory({
      notes: ['Dentist appointment moved to Thursday at 11 am', 'kayak paddle', 'sister visits', 'hull', 'Dentist appointment is on Tuesday at 3 pm'],
      likes: ['tea'],
      itemMeta: {
        [memoryItemKey('note', 'Dentist appointment moved to Thursday at 11 am')]: { createdAt: 2_000 },
        [memoryItemKey('note', 'Dentist appointment is on Tuesday at 3 pm')]: { createdAt: 1_000 }
      }
    })
    const items = itemsFromMemory(m)
    expect(items.find((i) => i.text.includes('Thursday'))?.createdAt).toBe(2_000)
    expect(rankMemories('When is my dentist appointment?', items, 5)[0].item.text).toContain('Thursday')
  })

  it('new items are stamped at save time; forgotten items lose their metadata', () => {
    let m = stampMemory(createMemory({ notes: ['alpha'], updatedAt: 10, itemMeta: {} }))
    m = rememberNote(m, 'beta')
    const saved = parseMemoryJson(serializeMemoryJson(m))
    expect(saved.itemMeta?.[memoryItemKey('note', 'alpha')]?.createdAt).toBe(10)
    expect(saved.itemMeta?.[memoryItemKey('note', 'beta')]?.createdAt).toBe(m.updatedAt)
    const forgot = forgetFromUtterance(saved, 'forget alpha').memory
    expect(Object.keys(parseMemoryJson(serializeMemoryJson(forgot)).itemMeta ?? {})).toEqual([memoryItemKey('note', 'beta')])
  })

  it('a changed fact value gets a new createdAt', () => {
    const m = stampMemory(createMemory({ facts: { work: 'days' }, updatedAt: 1, itemMeta: {} }))
    const changed = stampMemory({ ...m, facts: { work: 'nights' }, updatedAt: 9 })
    expect(changed.itemMeta?.[memoryItemKey('fact', 'nights', 'work')]?.createdAt).toBe(9)
    expect(changed.itemMeta?.[memoryItemKey('fact', 'days', 'work')]).toBeUndefined()
  })
})

describe('old readers / downgrade', () => {
  /** The b2bd97b parseMemoryJson logic, inlined: known fields only. */
  function v1Reader(raw: string) {
    const d = JSON.parse(raw) as Record<string, unknown>
    return { notes: d.notes, likes: d.likes, dislikes: d.dislikes, facts: d.facts, operatorName: d.operatorName, addressAs: d.addressAs }
  }
  it('a v1 reader loads a v2 file with every item intact (extras ignored)', () => {
    writeFileSync(file, V1)
    loadAndMigrateMemory(file, bak, 5)
    const old = v1Reader(readFileSync(file, 'utf8'))
    const orig = JSON.parse(V1) as Record<string, unknown>
    expect(old).toEqual(v1Reader(JSON.stringify(orig)))
  })
  it('if a downgraded app re-saves without itemMeta, the next upgrade re-runs and keeps the first copy', () => {
    writeFileSync(file, V1)
    loadAndMigrateMemory(file, bak, 5)
    writeFileSync(file, V1.replace('kayak paddle', 'kayak paddle (edited by old app)'))
    expect(loadAndMigrateMemory(file, bak, 6).result).toBe('migrated')
    expect(readFileSync(bak, 'utf8')).toBe(V1)
  })
})

/** Writer that works for the pre-migration copy but fails for memory.json (the final v2 write). */
const failFinalWrite: MemoryIo = {
  writeFile: (target, data, mode) => {
    if (target.endsWith('memory.json')) throw new Error('ENOSPC: simulated final write failure')
    writeFileAtomic(target, data, mode)
  }
}

describe('F1: a failing final migration write never aborts startup (QA merge-gate)', () => {
  it("loadAndMigrateMemory returns 'write-failed' with the upgraded memory in RAM and does not throw", () => {
    writeFileSync(file, V1)
    const r = loadAndMigrateMemory(file, bak, 5, failFinalWrite)
    expect(r.result).toBe('write-failed')
    expect(r.memory.notes).toHaveLength(3)
    expect(r.memory.itemMeta).toBeDefined()
  })

  it('leaves memory.json byte-identical v1, keeps a byte-identical backup, and leaves no temp files', () => {
    writeFileSync(file, V1)
    loadAndMigrateMemory(file, bak, 5, failFinalWrite)
    expect(readFileSync(file, 'utf8')).toBe(V1)
    expect(readFileSync(bak, 'utf8')).toBe(V1)
    expect(readdirSync(dir).sort()).toEqual(['memory.json', PRE_V2_BACKUP_NAME].sort())
  })

  it('a real writeFileAtomic failure (target is a directory-blocked path) is handled the same way', () => {
    writeFileSync(file, V1)
    const real: MemoryIo = {
      writeFile: (target, data, mode) =>
        writeFileAtomic(target.endsWith('memory.json') ? join(dir, 'no-such-dir', 'memory.json') : target, data, mode)
    }
    const r = loadAndMigrateMemory(file, bak, 5, real)
    expect(r.result).toBe('write-failed')
    expect(readFileSync(file, 'utf8')).toBe(V1)
  })

  it('loadMemoryGuarded (the store.ts startup path) does not throw, logs, and enters degraded mode', () => {
    writeFileSync(file, V1)
    const state = newMemoryDiskState()
    const logs: string[] = []
    const memory = loadMemoryGuarded(file, bak, state, (m) => logs.push(m), 5, failFinalWrite)
    expect(memory.notes).toHaveLength(3)
    expect(state.degraded).toBe('write-failed')
    expect(logs).toHaveLength(1)
    expect(logs[0]).toMatch(/left untouched/)
    expect(readFileSync(file, 'utf8')).toBe(V1)
  })

  it('a backup failure also enters degraded mode (so a later save cannot overwrite v1 with no copy)', () => {
    writeFileSync(file, V1)
    const state = newMemoryDiskState()
    const r: MemoryIo = {
      writeFile: () => {
        throw new Error('EROFS')
      }
    }
    const memory = loadMemoryGuarded(file, bak, state, () => {}, 5, r)
    expect(state.degraded).toBe('backup-failed')
    expect(memory.notes).toHaveLength(3)
    expect(readFileSync(file, 'utf8')).toBe(V1)
  })

  it('the next start with a working disk upgrades normally (degraded mode is per session)', () => {
    writeFileSync(file, V1)
    loadMemoryGuarded(file, bak, newMemoryDiskState(), () => {}, 5, failFinalWrite)
    const state = newMemoryDiskState()
    const memory = loadMemoryGuarded(file, bak, state, () => {}, 6)
    expect(state.degraded).toBeNull()
    expect(memory.itemMeta).toBeDefined()
    expect(JSON.parse(readFileSync(file, 'utf8')).schemaVersion).toBe(2)
  })

  it('store.ts uses the guarded loader and saveMemory refuses to write while degraded', () => {
    const store = readFileSync(join(__dirname, '../src/main/store.ts'), 'utf8')
    expect(store).toContain('loadMemoryGuarded(memoryFile(), join(dir(), PRE_V2_BACKUP_NAME), memoryDiskState')
    expect(store).toMatch(
      /export function saveMemory[\s\S]*?if \(memoryDiskState\.degraded\) return\s*\n\s*writeFileAtomic\(memoryFile\(\)/
    )
    expect(store).not.toMatch(/loadAndMigrateMemory\(/)
  })
})
