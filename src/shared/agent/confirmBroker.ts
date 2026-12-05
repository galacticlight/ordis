/**
 * Main-process side of the renderer confirmation. The renderer can only answer a request that main created
 * and that is still pending; unknown, duplicate or late ids are ignored. Default-deny on timeout or error.
 */
export interface ConfirmPrompt {
  confirmId: string
  toolName: string
  summary: string
}

export interface ConfirmBrokerIo {
  /** Deliver the prompt to the renderer (IPC `webContents.send`). Throwing counts as deny. */
  send: (prompt: ConfirmPrompt) => void
  /** Tell the renderer to drop the prompt (resolved, timed out, or denied in bulk). Errors are ignored. */
  dismiss?: (confirmId: string) => void
  newId: () => string
  setTimeout: (fn: () => void, ms: number) => unknown
  clearTimeout: (handle: unknown) => void
}

export interface ConfirmBroker {
  request: (toolName: string, summary: string, timeoutMs: number) => Promise<boolean>
  /** Called from the single `agent:confirm` ipcMain handler. Returns true if it matched a pending request. */
  resolve: (confirmId: string, approved: unknown) => boolean
  pending: () => number
  /** Deny every pending request (overlay closed, new turn started, app quitting). */
  denyAll: () => void
}

export function createConfirmBroker(io: ConfirmBrokerIo): ConfirmBroker {
  const waiting = new Map<string, { done: (ok: boolean) => void }>()
  return {
    request(toolName, summary, timeoutMs) {
      return new Promise<boolean>((resolve) => {
        const confirmId = io.newId()
        const done = (ok: boolean): void => {
          if (!waiting.delete(confirmId)) return
          io.clearTimeout(timer)
          try {
            io.dismiss?.(confirmId)
          } catch {
            // renderer may already be gone
          }
          resolve(ok)
        }
        waiting.set(confirmId, { done })
        const timer = io.setTimeout(() => done(false), timeoutMs)
        try {
          io.send({ confirmId, toolName, summary })
        } catch {
          done(false)
        }
      })
    },
    resolve(confirmId, approved) {
      const entry = typeof confirmId === 'string' ? waiting.get(confirmId) : undefined
      if (!entry) return false
      entry.done(approved === true)
      return true
    },
    pending: () => waiting.size,
    denyAll() {
      for (const entry of [...waiting.values()]) entry.done(false)
    }
  }
}
