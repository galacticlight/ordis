import { randomBytes } from 'node:crypto'
import { closeSync, fchmodSync, fsyncSync, openSync, renameSync, unlinkSync, writeSync } from 'node:fs'

/**
 * Write via a sibling temp file, fsync, then rename, so a crash or power loss never leaves a
 * truncated memory.json, tasks.json, or secrets.json.
 *
 * The temp file has a random name and is created exclusively ('wx') with mode 0600, so it is never
 * world-readable and never reuses a stale file. Before the rename the requested `mode` is applied
 * with fchmod (umask-independent), so the final file ends up with exactly `mode`.
 */
export function writeFileAtomic(file: string, data: string, mode = 0o644): void {
  const tmp = `${file}.${randomBytes(8).toString('hex')}.tmp`
  let fd: number | null = null
  try {
    fd = openSync(tmp, 'wx', 0o600)
    writeSync(fd, data, null, 'utf8')
    fchmodSync(fd, mode)
    fsyncSync(fd)
    closeSync(fd)
    fd = null
    renameSync(tmp, file)
  } catch (error) {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {
        // already closed
      }
    }
    try {
      unlinkSync(tmp)
    } catch {
      // temp never created
    }
    throw error
  }
}
