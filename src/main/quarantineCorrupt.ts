import { chmodSync, constants, copyFileSync, existsSync, readFileSync, renameSync, unlinkSync } from 'node:fs'

/** Owner-only mode for quarantine sidecars (memory data never leaves the device; files stay 0600). */
const SIDECAR_MODE = 0o600

export function corruptSidecarPath(file: string, now: number, attempt = 0): string {
  return attempt === 0 ? `${file}.corrupt-${now}` : `${file}.corrupt-${now}-${attempt}`
}

/**
 * Move a bad user-data file aside as `<name>.corrupt-<timestamp>` so the next load starts empty
 * instead of silently overwriting a truncated memory.json or tasks.json.
 * Returns the sidecar path, or null if the rename failed.
 */
export function quarantineCorruptFile(file: string, now = Date.now()): string | null {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const dest = corruptSidecarPath(file, now, attempt)
    if (existsSync(dest)) continue
    try {
      renameSync(file, dest)
      return dest
    } catch {
      if (!existsSync(file)) return null
    }
  }
  return null
}

/**
 * Result of preserving a corrupt file:
 *  - 'moved': renamed to a sidecar (the original path is now free).
 *  - 'copied': rename failed, so the bytes were copied to a sidecar; the corrupt original stays in place
 *    until the next save replaces it. The bytes survive in the sidecar.
 *  - 'unpreserved': neither rename nor copy worked; the corrupt original is still on disk with no copy,
 *    so the caller must not write to that path this session (degraded, RAM-only mode).
 *  - 'gone': the file disappeared during quarantine; nothing is left on disk to protect.
 */
export type QuarantineOutcome =
  | { kind: 'moved'; sidecar: string }
  | { kind: 'copied'; sidecar: string }
  | { kind: 'unpreserved' }
  | { kind: 'gone' }

/** Copy `file` to the first free `<name>.corrupt-<ts>[-n]` sidecar, created exclusively at 0600. */
function copyToSidecar(file: string, now: number): string | null {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const dest = corruptSidecarPath(file, now, attempt)
    if (existsSync(dest)) continue
    try {
      // COPYFILE_EXCL: never overwrite an existing sidecar, even if one appears between the check and the copy.
      copyFileSync(file, dest, constants.COPYFILE_EXCL)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue
      // Drop a partial copy so it is not mistaken for a complete sidecar.
      try {
        unlinkSync(dest)
      } catch {
        // nothing was created
      }
      return null
    }
    try {
      chmodSync(dest, SIDECAR_MODE)
    } catch {
      // The bytes are preserved; ensurePrivateFileAndSidecars tightens sidecars on the next load.
    }
    return dest
  }
  return null
}

/**
 * Preserve a corrupt file: rename it aside, or if the rename fails, copy it to a sidecar.
 * Returns how the bytes were preserved (see QuarantineOutcome).
 */
export function preserveCorruptFile(file: string, now = Date.now()): QuarantineOutcome {
  const moved = quarantineCorruptFile(file, now)
  if (moved) return { kind: 'moved', sidecar: moved }
  if (!existsSync(file)) return { kind: 'gone' }
  const copied = copyToSidecar(file, now)
  if (copied) return { kind: 'copied', sidecar: copied }
  return existsSync(file) ? { kind: 'unpreserved' } : { kind: 'gone' }
}

export interface QuarantineRead<T> {
  value: T
  /** True when the file was corrupt and neither rename nor copy could preserve it: do not overwrite it. */
  unpreserved: boolean
}

/** Parse a user-data file; on failure, preserve it (rename, else copy) and report whether that worked. */
export function readOrQuarantineChecked<T>(
  file: string,
  parse: (raw: string) => T,
  fallback: T,
  now = Date.now()
): QuarantineRead<T> {
  if (!existsSync(file)) return { value: fallback, unpreserved: false }
  try {
    return { value: parse(readFileSync(file, 'utf8')), unpreserved: false }
  } catch {
    const outcome = preserveCorruptFile(file, now)
    return { value: fallback, unpreserved: outcome.kind === 'unpreserved' }
  }
}

/** Parse a user-data file; on failure, quarantine it and return `fallback`. */
export function readOrQuarantine<T>(file: string, parse: (raw: string) => T, fallback: T, now = Date.now()): T {
  return readOrQuarantineChecked(file, parse, fallback, now).value
}
