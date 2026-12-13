import { closeSync, fchmodSync, fstatSync, openSync, renameSync, statSync, writeSync } from 'node:fs'

/**
 * Durable, append-only security audit log (confinement audit S4; wires `runAgentTurn`'s `onRecord`, which index.ts
 * never passed). JSONL, owner-only (0600), one generation of rotation, and it NEVER throws: a full disk or a
 * read-only folder must not crash a chat turn.
 *
 * What is recorded: tool runs (name, effect, gate decision, ok, ms, tier), refused IPC senders, refused settings.
 * What is never recorded: tool arguments, tool results, file contents, chat text, the API key, URLs.
 */
export const AUDIT_FILE_MODE = 0o600
export const AUDIT_MAX_BYTES = 1024 * 1024
const MAX_FIELD = 200

export type AuditEvent =
  | {
      kind: 'tool'
      name: string
      effect: string
      decision: string
      ok: boolean
      ms: number
      tier: string | null
    }
  | { kind: 'ipc-sender-rejected'; channel: string }
  | { kind: 'settings-rejected'; field: string; reason: string }

export interface AuditLog {
  record: (event: AuditEvent) => void
}

export interface AuditLogOptions {
  file: string
  maxBytes?: number
  now?: () => number
  onError?: (message: string) => void
}

function clip(value: unknown): unknown {
  if (typeof value === 'string') return value.length > MAX_FIELD ? `${value.slice(0, MAX_FIELD)}…` : value
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  return value
}

/** One JSONL line; string fields are length-capped. JSON.stringify escapes newlines, so one event = one line. */
export function auditLine(event: AuditEvent, at: number): string {
  const out: Record<string, unknown> = { ts: new Date(at).toISOString() }
  for (const [k, v] of Object.entries(event)) out[k] = clip(v)
  return `${JSON.stringify(out)}\n`
}

export function createAuditLog(options: AuditLogOptions): AuditLog {
  const maxBytes = options.maxBytes ?? AUDIT_MAX_BYTES
  const now = options.now ?? Date.now
  const report = (message: string): void => {
    try {
      options.onError?.(message)
    } catch {
      // never throw from the audit path
    }
  }
  return {
    record(event) {
      let fd: number | null = null
      try {
        const line = auditLine(event, now())
        try {
          if (statSync(options.file).size + line.length > maxBytes) renameSync(options.file, `${options.file}.1`)
        } catch {
          // no file yet, or rotation failed: keep appending to the current file
        }
        fd = openSync(options.file, 'a', AUDIT_FILE_MODE)
        // An existing file (or one a umask widened) is tightened to 0600 on every write.
        if ((fstatSync(fd).mode & 0o777) !== AUDIT_FILE_MODE) fchmodSync(fd, AUDIT_FILE_MODE)
        writeSync(fd, line, null, 'utf8')
      } catch (error) {
        report(`Ordis audit log write missed: ${error instanceof Error ? error.message : String(error)}`)
      } finally {
        if (fd !== null) {
          try {
            closeSync(fd)
          } catch {
            // already closed
          }
        }
      }
    }
  }
}
