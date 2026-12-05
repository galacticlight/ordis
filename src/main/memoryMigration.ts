import { existsSync, readFileSync } from 'node:fs'
import { writeFileAtomic } from './atomicWrite'
import { quarantineCorruptFile } from './quarantineCorrupt'
import { ensureFileMode, ensurePrivateFileAndSidecars, PRIVATE_FILE_MODE } from './privateFile'
import {
  createMemory,
  MEMORY_SCHEMA_VERSION,
  memorySchemaVersion,
  parseMemoryJson,
  serializeMemoryJson,
  upgradeMemoryV1
} from '../shared/memory/operatorMemory'
import type { OperatorMemory } from '../shared/types'

/** Pre-migration copy file name, next to memory.json. Written once, never overwritten. */
export const PRE_V2_BACKUP_NAME = 'memory.v1.bak.json'
export const MEMORY_BACKUP_MODE = PRIVATE_FILE_MODE
export const MEMORY_FILE_MODE = PRIVATE_FILE_MODE

export type MemoryMigrationResult = 'missing' | 'quarantined' | 'already-current' | 'migrated' | 'backup-failed'

/**
 * Load memory.json and, when it is v1, upgrade it to schema v2 (mirrors Nomo's additive v4 -> v5
 * migration: copy first, never overwrite the copy, write nothing else if the copy fails, retry next start).
 *  1. Missing file -> fresh v2 memory, nothing written.
 *  2. Unparseable file -> quarantined as memory.json.corrupt-<ts> (existing behaviour), fresh memory.
 *  3. schemaVersion >= 2 -> loaded as is.
 *  4. v1 -> exact original bytes copied to `backupFile` (atomic, 0600) unless a copy already exists,
 *     then the additive v2 file is written atomically. If the copy fails, memory.json is left untouched
 *     and the upgraded memory is returned in RAM only.
 */
export function loadAndMigrateMemory(
  file: string,
  backupFile: string,
  now = Date.now()
): { memory: OperatorMemory; result: MemoryMigrationResult } {
  if (!existsSync(file)) return { memory: createMemory(), result: 'missing' }
  let raw: string
  let memory: OperatorMemory
  let version: number
  try {
    raw = readFileSync(file, 'utf8')
    version = memorySchemaVersion(raw)
    memory = parseMemoryJson(raw)
  } catch {
    quarantineCorruptFile(file, now)
    ensurePrivateFileAndSidecars(file)
    return { memory: createMemory(), result: 'quarantined' }
  }
  // Tighten a memory.json left at 0644 by an older build, and any existing pre-migration copy.
  ensureFileMode(file, MEMORY_FILE_MODE)
  ensureFileMode(backupFile, MEMORY_BACKUP_MODE)
  if (version >= MEMORY_SCHEMA_VERSION) return { memory, result: 'already-current' }
  const upgraded = upgradeMemoryV1(memory, now)
  try {
    if (!existsSync(backupFile)) writeFileAtomic(backupFile, raw, MEMORY_BACKUP_MODE)
    else ensureFileMode(backupFile, MEMORY_BACKUP_MODE)
  } catch {
    return { memory: upgraded, result: 'backup-failed' }
  }
  writeFileAtomic(file, serializeMemoryJson(upgraded), MEMORY_FILE_MODE)
  return { memory: upgraded, result: 'migrated' }
}
