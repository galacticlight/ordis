import { chmodSync, existsSync, readdirSync, statSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

/** Owner-only mode for memory data on disk (memory.json, history, proposals, vectors, backups). */
export const PRIVATE_FILE_MODE = 0o600

/**
 * If `file` exists and is not already `mode`, chmod it (e.g. a memory.json left at 0644 from main).
 * Missing files are a no-op.
 */
export function ensureFileMode(file: string, mode = PRIVATE_FILE_MODE): void {
  if (!existsSync(file)) return
  if ((statSync(file).mode & 0o777) === mode) return
  chmodSync(file, mode)
}

/** Tighten `file` and any `<name>.corrupt-<ts>` sidecars beside it. */
export function ensurePrivateFileAndSidecars(file: string, mode = PRIVATE_FILE_MODE): void {
  ensureFileMode(file, mode)
  const dir = dirname(file)
  if (!existsSync(dir)) return
  const prefix = `${basename(file)}.corrupt-`
  for (const name of readdirSync(dir)) {
    if (name.startsWith(prefix)) ensureFileMode(join(dir, name), mode)
  }
}
