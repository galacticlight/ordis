import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createMemory, parseMemoryJson, rememberNote, serializeMemoryJson } from '@shared/memory/operatorMemory'
import { normalizeTasks, type HabitatTask } from '@shared/habitat/tasks'
import { corruptSidecarPath, quarantineCorruptFile, readOrQuarantine } from '../src/main/quarantineCorrupt'

function parseTaskDisk(raw: unknown): HabitatTask[] {
  if (Array.isArray(raw)) return normalizeTasks(raw)
  if (raw && typeof raw === 'object') {
    const rec = raw as { tasks?: unknown; timers?: unknown }
    if (Array.isArray(rec.tasks)) return normalizeTasks(rec.tasks)
    if (Array.isArray(rec.timers)) return normalizeTasks(rec.timers)
  }
  return []
}

let dir = ''
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ordis-quarantine-'))
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('quarantineCorruptFile', () => {
  it('renames a file to <name>.corrupt-<timestamp> and skips an existing sidecar', () => {
    const file = join(dir, 'memory.json')
    writeFileSync(file, '{')
    const now = 1_700_000_000_000
    expect(quarantineCorruptFile(file, now)).toBe(corruptSidecarPath(file, now))
    expect(readFileSync(`${file}.corrupt-${now}`, 'utf8')).toBe('{')
    writeFileSync(file, '{again')
    expect(quarantineCorruptFile(file, now)).toBe(corruptSidecarPath(file, now, 1))
    expect(readdirSync(dir).sort()).toEqual([
      'memory.json.corrupt-1700000000000',
      'memory.json.corrupt-1700000000000-1'
    ])
  })
})

describe('readOrQuarantine for memory.json and tasks.json', () => {
  it('sets aside truncated memory.json and returns empty memory', () => {
    const file = join(dir, 'memory.json')
    writeFileSync(file, '{"notes":["tea"]')
    const now = 42
    const memory = readOrQuarantine(file, parseMemoryJson, createMemory(), now)
    expect(memory.notes).toEqual([])
    expect(readdirSync(dir)).toEqual(['memory.json.corrupt-42'])
    expect(readFileSync(join(dir, 'memory.json.corrupt-42'), 'utf8')).toBe('{"notes":["tea"]')
  })

  it('leaves a valid memory.json in place and reloads it', () => {
    const file = join(dir, 'memory.json')
    const saved = rememberNote(createMemory(), 'foundry is loud')
    writeFileSync(file, serializeMemoryJson(saved))
    const memory = readOrQuarantine(file, parseMemoryJson, createMemory(), 1)
    expect(memory.notes).toContain('foundry is loud')
    expect(readdirSync(dir)).toEqual(['memory.json'])
  })

  it('sets aside truncated tasks.json and returns no tasks', () => {
    const file = join(dir, 'tasks.json')
    writeFileSync(file, '[{"id":"a"')
    const now = 99
    const tasks = readOrQuarantine(file, (raw) => parseTaskDisk(JSON.parse(raw) as unknown), [], now)
    expect(tasks).toEqual([])
    expect(readdirSync(dir)).toEqual(['tasks.json.corrupt-99'])
  })

  it('leaves a valid tasks.json in place', () => {
    const file = join(dir, 'tasks.json')
    const raw = [
      { id: 't1', kind: 'timer', dueAt: 5_000, prompt: 'stretch', createdAt: 0 }
    ]
    writeFileSync(file, JSON.stringify(raw))
    const tasks = readOrQuarantine(file, (text) => parseTaskDisk(JSON.parse(text) as unknown), [], 1)
    expect(tasks).toHaveLength(1)
    expect(tasks[0]?.prompt).toBe('stretch')
    expect(readdirSync(dir)).toEqual(['tasks.json'])
  })

  it('returns the fallback when the file is missing and writes nothing', () => {
    const file = join(dir, 'memory.json')
    const memory = readOrQuarantine(file, parseMemoryJson, createMemory(), 7)
    expect(memory.notes).toEqual([])
    expect(readdirSync(dir)).toEqual([])
  })

  it('store.ts loads memory through the v2 migration (which quarantines) and tasks through readOrQuarantine', () => {
    const store = readFileSync(join(process.cwd(), 'src/main/store.ts'), 'utf8')
    // Memory schema v2: loadAndMigrateMemory quarantines corrupt files itself (tests/memorySchemaV2.test.ts).
    expect(store).toContain('loadMemoryGuarded(memoryFile(), join(dir(), PRE_V2_BACKUP_NAME), memoryDiskState')
    // OMRE-2: tasks load through the checked variant, which reports when the corrupt file could not be preserved.
    expect(store).toMatch(/readOrQuarantineChecked\(\s*tasksFile\(\),/)
    expect(store).not.toMatch(/loadMemory[\s\S]*catch \{\s*return createMemory\(\)/)
    expect(store).not.toMatch(/loadTasks[\s\S]*catch \{\s*return \[\]/)
  })
})
