/**
 * Visualizer controller (XDE-17): owns the opt-in lifecycle.
 *
 * Off (the default): no VizTap listener, no child process, no timers.
 * On: resolve the helper -> spawn it -> new per-session redactor key -> coalescer -> attach ONE tap listener.
 * Off again, app quit, or the helper window closing: detach, flush, end stdin (helper exits on EOF).
 */
import { randomBytes } from 'node:crypto'
import { Coalescer, type CoalescerOptions } from './coalescer'
import { type VizHelperHandle } from './helperProcess'
import { type VizHelperLocation } from './helperPath'
import { createRedactor } from './redactor'
import { type VizTap } from './vizTap'
import { type VizPersona } from '../../shared/viz/persona'

export interface VizRect {
  x: number
  y: number
  width: number
  height: number
}

export interface VizControllerDeps {
  tap: VizTap
  resolveHelper: () => VizHelperLocation | { reason: string }
  spawnHelper: (command: string, args: readonly string[]) => VizHelperHandle
  persona: () => VizPersona
  /** Overlay window bounds, so the helper can place its window beside it. */
  besideBounds?: () => VizRect | null
  log?: (message: string) => void
  coalescer?: Partial<Omit<CoalescerOptions, 'write'>>
  newKey?: () => Buffer
}

export function helperArgs(html: string, beside: VizRect | null): string[] {
  const args = ['--html', html]
  if (beside) args.push('--beside', [beside.x, beside.y, beside.width, beside.height].map((n) => Math.round(n)).join(','))
  return args
}

export class VizController {
  private helper: VizHelperHandle | null = null
  private coalescer: Coalescer | null = null
  private listener: ((raw: unknown) => void) | null = null
  private lastReason: string | null = null

  constructor(private readonly deps: VizControllerDeps) {}

  get running(): boolean {
    return this.helper !== null
  }

  /** Apply the setting. Idempotent. */
  setEnabled(on: boolean): void {
    if (on) this.start()
    else void this.stop()
  }

  private start(): void {
    if (this.helper) return
    const log = this.deps.log ?? ((m: string) => console.info(m))
    const where = this.deps.resolveHelper()
    if ('reason' in where) {
      if (this.lastReason !== where.reason) log('[ordis] viz window not started: ' + where.reason)
      this.lastReason = where.reason
      return
    }
    this.lastReason = null
    const helper = this.deps.spawnHelper(where.command, helperArgs(where.html, this.deps.besideBounds?.() ?? null))
    const redactor = createRedactor((this.deps.newKey ?? (() => randomBytes(32)))())
    const coalescer = new Coalescer({ ...this.deps.coalescer, write: (line) => helper.write(line) })
    helper.onDrain(() => coalescer.resume())
    // Closing the window (or a helper crash) is a toggle-off for this session.
    helper.onExit(() => {
      if (this.helper === helper) this.detach()
    })
    const listener = (raw: unknown): void => {
      const event = redactor.redact(raw)
      if (event) coalescer.push(event)
    }
    this.helper = helper
    this.coalescer = coalescer
    this.listener = listener
    this.deps.tap.on('event', listener)
    this.deps.tap.persona(this.deps.persona())
  }

  private detach(): { helper: VizHelperHandle | null } {
    const helper = this.helper
    if (this.listener) this.deps.tap.off('event', this.listener)
    this.listener = null
    if (this.coalescer) {
      this.coalescer.flush()
      this.coalescer.stop()
    }
    this.coalescer = null
    this.helper = null
    return { helper }
  }

  /** Toggle-off: flush, end stdin, wait for EOF exit (bounded SIGTERM fallback inside close()). */
  async stop(graceMs?: number): Promise<void> {
    const { helper } = this.detach()
    if (helper) await helper.close(graceMs)
  }

  /** App quit: same as stop. stdin.end() happens synchronously, so the helper sees EOF even if main exits first. */
  shutdown(graceMs?: number): Promise<void> {
    return this.stop(graceMs)
  }
}
