import { existsSync, readFileSync } from 'node:fs'
import { writeFileAtomic } from './atomicWrite'
import { preserveCorruptFile } from './quarantineCorrupt'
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

export type MemoryMigrationResult =
  | 'missing'
  | 'quarantined'
  | 'quarantine-failed'
  | 'already-current'
  | 'migrated'
  | 'backup-failed'
  | 'write-failed'

/** Injectable disk writer so tests can make the final migration write fail. */
export interface MemoryIo {
  writeFile: (file: string, data: string, mode?: number) => void
}
const defaultIo: MemoryIo = { writeFile: writeFileAtomic }

/**
 * Load memory.json and, when it is v1, upgrade it to schema v2 (mirrors Nomo's additive v4 -> v5
 * migration: copy first, never overwrite the copy, write nothing else if the copy fails, retry next start).
 *  1. Missing file -> fresh v2 memory, nothing written.
 *  2. Unparseable file -> quarantined as memory.json.corrupt-<ts> (existing behaviour), fresh memory.
 *     If the rename fails, the bytes are copied to the same sidecar name instead. If neither works,
 *     result is 'quarantine-failed' and the caller keeps memory RAM-only so memory.json is not overwritten.
 *  3. schemaVersion >= 2 -> loaded as is.
 *  4. v1 -> exact original bytes copied to `backupFile` (atomic, 0600) unless a copy already exists,
 *     then the additive v2 file is written atomically. If the copy fails, memory.json is left untouched
 *     and the upgraded memory is returned in RAM only.
 *  5. If the final v2 write fails (disk full, read-only volume, rename error) -> same: v1 file and copy
 *     stay untouched, upgraded memory is returned in RAM only with result 'write-failed' (never throws).
 */
export function loadAndMigrateMemory(
  file: string,
  backupFile: string,
  now = Date.now(),
  io: MemoryIo = defaultIo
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
    const outcome = preserveCorruptFile(file, now)
    ensurePrivateFileAndSidecars(file)
    if (outcome.kind === 'unpreserved') return { memory: createMemory(), result: 'quarantine-failed' }
    return { memory: createMemory(), result: 'quarantined' }
  }
  // Tighten a memory.json left at 0644 by an older build, and any existing pre-migration copy.
  ensureFileMode(file, MEMORY_FILE_MODE)
  ensureFileMode(backupFile, MEMORY_BACKUP_MODE)
  if (version >= MEMORY_SCHEMA_VERSION) return { memory, result: 'already-current' }
  const upgraded = upgradeMemoryV1(memory, now)
  try {
    if (!existsSync(backupFile)) io.writeFile(backupFile, raw, MEMORY_BACKUP_MODE)
    else ensureFileMode(backupFile, MEMORY_BACKUP_MODE)
  } catch {
    return { memory: upgraded, result: 'backup-failed' }
  }
  try {
    io.writeFile(file, serializeMemoryJson(upgraded), MEMORY_FILE_MODE)
  } catch {
    return { memory: upgraded, result: 'write-failed' }
  }
  return { memory: upgraded, result: 'migrated' }
}

/**
 * Memory-degraded mode. While `reason` is set, memory lives in RAM only and memory.json is never
 * written, so a v1 file that could not be upgraded (or whose pre-migration copy is missing) is never
 * overwritten by a later save. The next app start retries the upgrade.
 */
export type MemoryDegradedReason = 'backup-failed' | 'write-failed' | 'load-failed' | 'quarantine-failed'
export interface MemoryDiskState {
  degraded: MemoryDegradedReason | null
}
export function newMemoryDiskState(): MemoryDiskState {
  return { degraded: null }
}

/** Startup-safe load: never throws. Sets `state.degraded` when the upgrade could not be made durable. */
export function loadMemoryGuarded(
  file: string,
  backupFile: string,
  state: MemoryDiskState,
  log: (message: string) => void = () => {},
  now = Date.now(),
  io: MemoryIo = defaultIo
): OperatorMemory {
  state.degraded = null
  try {
    const { memory, result } = loadAndMigrateMemory(file, backupFile, now, io)
    if (result === 'quarantine-failed') {
      state.degraded = result
      log(
        'Ordis memory.json is corrupt and could not be moved or copied aside; memory is in-memory only this session and memory.json is left untouched'
      )
    } else if (result === 'backup-failed' || result === 'write-failed') {
      state.degraded = result
      log(
        result === 'backup-failed'
          ? 'Ordis memory v2 upgrade deferred: pre-migration copy could not be written; memory is in-memory only this session and memory.json is left untouched'
          : 'Ordis memory v2 upgrade deferred: memory.json could not be written; memory is in-memory only this session and memory.json and its pre-migration copy are left untouched'
      )
    }
    return memory
  } catch (error) {
    state.degraded = 'load-failed'
    log(`Ordis memory load failed (${error instanceof Error ? error.message : String(error)}); memory is in-memory only this session and memory.json is left untouched`)
    return createMemory()
  }
}
