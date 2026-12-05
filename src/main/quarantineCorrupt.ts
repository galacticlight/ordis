import { existsSync, readFileSync, renameSync } from 'node:fs'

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

/** Parse a user-data file; on failure, quarantine it and return `fallback`. */
export function readOrQuarantine<T>(file: string, parse: (raw: string) => T, fallback: T, now = Date.now()): T {
  if (!existsSync(file)) return fallback
  try {
    return parse(readFileSync(file, 'utf8'))
  } catch {
    quarantineCorruptFile(file, now)
    return fallback
  }
}
