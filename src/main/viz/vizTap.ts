/**
 * VizTap (XDE-17, brief 05 §2 #1): the single in-process bus that the five existing main-process sources feed.
 *
 * Read-only taps. Every method returns immediately when nothing listens (`active` is false), which is the
 * state whenever `vizEnabled` is off: the controller attaches its one listener only after the helper spawned.
 * Raw values handed to 'event' listeners may contain ids or paths; only the redactor's output leaves the process.
 */
import { EventEmitter } from 'node:events'
import type { CitationMark } from './citations'

export interface VizRetrieval {
  mode: 'ranked' | 'all'
  total: number
  items: ReadonlyArray<{ id: string; score: number }>
}

/** One turn's citation inputs, collected only while the tap is active (OATE-11). */
export interface CitationTurnState {
  seq: number
  memory: VizRetrieval | null
  tools: Array<{ name: string; ok: boolean; decision: string }>
}

export class VizTap extends EventEmitter {
  private lastTokenAt: number | null = null
  private turnSeq = 0
  private citeTurn: CitationTurnState | null = null

  constructor(private readonly now: () => number = () => Date.now()) {
    super()
  }

  get active(): boolean {
    return this.listenerCount('event') > 0
  }

  /** Source 1: chain tier choice and first-token latency (chain.ts ChainEvent 'tier' / 'firstToken'). */
  chain(event: { type: 'tier'; tier: string } | { type: 'firstToken'; tier: string; msFromRequest: number }): void {
    if (!this.active) return
    if (event.type === 'tier') {
      this.lastTokenAt = null
      this.emit('event', { kind: 'tier', tier: event.tier })
    } else {
      this.emit('event', { kind: 'firstToken', tier: event.tier, ms: event.msFromRequest })
    }
  }

  /** Source 2: token cadence. Callers pass nothing about the text: one call per streamed token event. */
  token(): void {
    if (!this.active) return
    const t = this.now()
    const gapMs = this.lastTokenAt === null ? 0 : t - this.lastTokenAt
    this.lastTokenAt = t
    this.emit('event', { kind: 'tokens', count: 1, gapMs })
  }

  /**
   * Citation rails (OATE-11): start collecting this turn's memory/tool grounding. Returns null (and stores nothing)
   * while nothing listens, i.e. whenever vizEnabled is off. The returned state is owned by the caller.
   */
  beginCitationTurn(): CitationTurnState | null {
    if (!this.active) return null
    this.citeTurn = { seq: ++this.turnSeq, memory: null, tools: [] }
    return this.citeTurn
  }

  /** Citation rails (OATE-11): one classified mark for a finished turn. Raw key/turn are hashed by the redactor. */
  citation(turn: number, mark: CitationMark): void {
    if (!this.active) return
    this.emit('event', { kind: 'citation', turn, source: mark.source, key: mark.key, verified: mark.verified, count: mark.count })
  }

  /** Source 3: per-tool audit record (executor.ts ToolRunRecord; path-free). callId is not forwarded. */
  tool(record: { name: string; effect: string; decision: string; ok: boolean; ms: number }): void {
    if (!this.active) return
    this.emit('event', { kind: 'tool', name: record.name, effect: record.effect, decision: record.decision, ok: record.ok, ms: record.ms })
    this.citeTurn?.tools.push({ name: record.name, ok: record.ok, decision: record.decision })
  }

  /** Source 4: memory retrieval item ids + scores from formatMemoryBlock (never item text). */
  retrieval(r: VizRetrieval): void {
    if (!this.active) return
    this.emit('event', { kind: 'retrieval', mode: r.mode, total: r.total, items: r.items.map((i) => ({ id: i.id, score: i.score })) })
    if (this.citeTurn) this.citeTurn.memory = { mode: r.mode, total: r.total, items: r.items.map((i) => ({ id: i.id, score: i.score })) }
  }

  /** Source 5: a sandbox file reference. The path is hashed by the redactor and never leaves the process. */
  fileRef(realPath: string, tool: string): void {
    if (!this.active) return
    this.emit('event', { kind: 'fileRef', path: realPath, tool })
  }

  /** Active persona skin (enum), so the window follows the profile switcher. */
  persona(persona: string): void {
    if (!this.active) return
    this.emit('event', { kind: 'persona', persona })
  }
}
