/**
 * Transport + lifecycle for the visualizer helper (XDE-17, brief 05 §2 #3-#4; trade study T2 winner).
 *
 * NDJSON over the child's stdin pipe. No sockets of any kind: stdout is ignored, stderr is inherited for logs.
 * close() ends stdin so the helper exits on EOF; if it has not exited within `graceMs`, SIGTERM follows.
 */
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'

export type SpawnFn = (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess

export interface VizHelperHandle {
  write(line: string): boolean
  onDrain(fn: () => void): void
  onExit(fn: (code: number | null, signal: NodeJS.Signals | null) => void): void
  close(graceMs?: number): Promise<'eof' | 'sigterm' | 'already-exited'>
  readonly exited: boolean
}

export const VIZ_HELPER_GRACE_MS = 1500

export function spawnVizHelper(
  command: string,
  args: readonly string[],
  options: { spawnImpl?: SpawnFn; log?: (message: string) => void } = {}
): VizHelperHandle {
  const log = options.log ?? ((m: string) => console.warn(m))
  const child = (options.spawnImpl ?? spawn)(command, args, {
    stdio: ['pipe', 'ignore', 'inherit'],
    windowsHide: true
  })
  let exited = false
  const exitWaiters: Array<() => void> = []
  const exitListeners: Array<(code: number | null, signal: NodeJS.Signals | null) => void> = []
  child.on('error', (err) => {
    log('[ordis] viz helper failed to start: ' + (err as NodeJS.ErrnoException).code)
    markExit(null, null)
  })
  child.on('exit', (code, signal) => markExit(code, signal))
  // EPIPE after the helper quit is expected; never crash main for it.
  child.stdin?.on('error', () => undefined)

  function markExit(code: number | null, signal: NodeJS.Signals | null): void {
    if (exited) return
    exited = true
    for (const fn of exitWaiters.splice(0)) fn()
    for (const fn of exitListeners) fn(code, signal)
  }

  return {
    get exited() {
      return exited
    },
    write(line: string): boolean {
      if (exited || !child.stdin || child.stdin.destroyed || child.stdin.writableEnded) return true
      return child.stdin.write(line)
    },
    onDrain(fn) {
      child.stdin?.on('drain', fn)
    },
    onExit(fn) {
      exitListeners.push(fn)
    },
    close(graceMs = VIZ_HELPER_GRACE_MS) {
      if (exited) return Promise.resolve('already-exited' as const)
      return new Promise((resolve) => {
        let settled = false
        const timer = setTimeout(() => {
          if (settled) return
          settled = true
          try {
            child.kill('SIGTERM')
          } catch {
            // already gone
          }
          resolve('sigterm')
        }, graceMs)
        exitWaiters.push(() => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          resolve('eof')
        })
        try {
          child.stdin?.end()
        } catch {
          // stream already closed
        }
      })
    }
  }
}
