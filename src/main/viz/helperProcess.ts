/**
 * Transport + lifecycle for the visualizer helper (XDE-17, brief 05 §2 #3-#4; trade study T2 winner).
 *
 * NDJSON over the child's stdin pipe. No sockets of any kind: stdout is ignored, stderr is inherited for logs.
 * close() ends stdin so the helper exits on EOF; if it has not exited within `graceMs`, SIGTERM follows; if it still
 * has not exited within `termWaitMs`, SIGKILL follows. close() resolves only after the child exited (or a final
 * bounded wait after SIGKILL), reporting how it ended: 'eof' | 'sigterm' | 'sigkill' | 'already-exited'.
 *
 * The child gets a minimal allowlisted environment (XDE-17 QA F2): no ORDIS_API_KEY or other app secrets.
 */
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'

export type SpawnFn = (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess

export type VizCloseResult = 'eof' | 'sigterm' | 'sigkill' | 'already-exited'

export interface VizHelperHandle {
  write(line: string): boolean
  onDrain(fn: () => void): void
  onExit(fn: (code: number | null, signal: NodeJS.Signals | null) => void): void
  close(graceMs?: number): Promise<VizCloseResult>
  readonly exited: boolean
}

export const VIZ_HELPER_GRACE_MS = 1500
/** After SIGTERM, wait this long for exit before escalating to SIGKILL. */
export const VIZ_HELPER_TERM_WAIT_MS = 1000
/** After SIGKILL, wait at most this long for the exit event before resolving anyway. */
export const VIZ_HELPER_KILL_WAIT_MS = 500

/** Environment variables the helper may inherit (only when present in the parent). */
export const VIZ_HELPER_ENV_ALLOWLIST: readonly string[] = [
  'PATH',
  'HOME',
  'TMPDIR',
  'LANG',
  'LC_ALL',
  'USER',
  'LOGNAME',
  '__CF_USER_TEXT_ENCODING'
]

export function vizHelperEnv(source: Record<string, string | undefined> = process.env): Record<string, string> {
  const env: Record<string, string> = {}
  for (const key of VIZ_HELPER_ENV_ALLOWLIST) {
    const v = Object.prototype.hasOwnProperty.call(source, key) ? source[key] : undefined
    if (typeof v === 'string') env[key] = v
  }
  return env
}

export function spawnVizHelper(
  command: string,
  args: readonly string[],
  options: {
    spawnImpl?: SpawnFn
    log?: (message: string) => void
    /** Parent environment to filter (default process.env). */
    env?: Record<string, string | undefined>
    termWaitMs?: number
    killWaitMs?: number
  } = {}
): VizHelperHandle {
  const log = options.log ?? ((m: string) => console.warn(m))
  const termWaitMs = options.termWaitMs ?? VIZ_HELPER_TERM_WAIT_MS
  const killWaitMs = options.killWaitMs ?? VIZ_HELPER_KILL_WAIT_MS
  const child = (options.spawnImpl ?? spawn)(command, args, {
    stdio: ['pipe', 'ignore', 'inherit'],
    windowsHide: true,
    env: vizHelperEnv(options.env ?? process.env)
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

  /** Resolves true when the child exited within ms, false when the timer fired first. */
  function waitExit(ms: number): Promise<boolean> {
    if (exited) return Promise.resolve(true)
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), ms)
      exitWaiters.push(() => {
        clearTimeout(timer)
        resolve(true)
      })
    })
  }

  function kill(signal: NodeJS.Signals): void {
    if (exited) return
    try {
      child.kill(signal)
    } catch {
      // already gone
    }
  }

  let closing: Promise<VizCloseResult> | null = null

  async function doClose(graceMs: number): Promise<VizCloseResult> {
    if (exited) return 'already-exited'
    try {
      child.stdin?.end()
    } catch {
      // stream already closed
    }
    if (await waitExit(graceMs)) return 'eof'
    kill('SIGTERM')
    if (await waitExit(termWaitMs)) return 'sigterm'
    kill('SIGKILL')
    await waitExit(killWaitMs)
    return 'sigkill'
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
      if (closing) return closing
      if (exited) return Promise.resolve('already-exited' as const)
      closing = doClose(graceMs)
      return closing
    }
  }
}
