import { closeSync, fsyncSync, openSync, renameSync, unlinkSync, writeSync } from 'node:fs'

/**
 * Write via a sibling temp file, fsync, then rename, so a crash or power loss never leaves a
 * truncated memory.json, tasks.json, or secrets.json. `mode` applies from creation (secrets 0o600).
 */
export function writeFileAtomic(file: string, data: string, mode = 0o644): void {
  const tmp = `${file}.${process.pid}.tmp`
  let fd: number | null = null
  try {
    fd = openSync(tmp, 'w', mode)
    writeSync(fd, data, null, 'utf8')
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
