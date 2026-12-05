import type { OperatorMemory } from '../types'
import { createMemory, ingestOperatorUtterance } from './operatorMemory'

/**
 * Pending memory proposals (G9 phase 2). Implicit statements ("I like jazz") and, later, model
 * extraction create proposals; nothing reaches memory.json until the Operator confirms one.
 * Explicit commands ("remember that…", "note that…", "don't forget…") stay direct: the command is
 * itself the confirmation (handled by the habitat layer, src/shared/habitat/tasks.ts isRememberCommand).
 */

export type ProposalKind = 'like' | 'dislike' | 'fact' | 'note'
export type ProposalSource = 'regex' | 'model'

export interface MemoryProposal {
  id: string
  kind: ProposalKind
  /** Fact key (kind === 'fact' only). */
  key?: string
  text: string
  source: ProposalSource
  createdAt: number
  /** The Operator utterance that produced it (kept for review; stays on device). */
  utterance: string
}

export const PROPOSALS_CAP = 20
export const PROPOSALS_VERSION = 1
const KINDS: readonly ProposalKind[] = ['like', 'dislike', 'fact', 'note']
const SOURCES: readonly ProposalSource[] = ['regex', 'model']
const MAX_TEXT = 200

type IdFn = () => string

function norm(s: string): string {
  return s.replace(/\s+/g, ' ').trim().toLowerCase()
}

function sameItem(a: Pick<MemoryProposal, 'kind' | 'key' | 'text'>, b: Pick<MemoryProposal, 'kind' | 'key' | 'text'>) {
  return a.kind === b.kind && (a.key ?? '') === (b.key ?? '') && norm(a.text) === norm(b.text)
}

/** True when memory already holds this item, so proposing it again is pointless. */
export function inMemory(memory: OperatorMemory, p: Pick<MemoryProposal, 'kind' | 'key' | 'text'>): boolean {
  const t = norm(p.text)
  if (p.kind === 'like') return memory.likes.some((v) => norm(v) === t)
  if (p.kind === 'dislike') return memory.dislikes.some((v) => norm(v) === t)
  if (p.kind === 'note') return memory.notes.some((v) => norm(v) === t)
  return norm(memory.facts[p.key ?? ''] ?? '') === t
}

/** Regex proposal source: run the existing capture on a scratch copy and turn the diff into proposals. */
export function proposalsFromUtterance(
  memory: OperatorMemory,
  text: string,
  now: number,
  makeId: IdFn
): MemoryProposal[] {
  const before = createMemory(memory)
  const after = ingestOperatorUtterance(before, text)
  const out: MemoryProposal[] = []
  const base = { source: 'regex' as const, createdAt: now, utterance: text }
  for (const v of after.likes.filter((x) => !before.likes.includes(x))) out.push({ ...base, id: makeId(), kind: 'like', text: v })
  for (const v of after.dislikes.filter((x) => !before.dislikes.includes(x))) {
    out.push({ ...base, id: makeId(), kind: 'dislike', text: v })
  }
  for (const v of after.notes.filter((x) => !before.notes.includes(x))) out.push({ ...base, id: makeId(), kind: 'note', text: v })
  for (const [k, v] of Object.entries(after.facts)) {
    if (before.facts[k] !== v) out.push({ ...base, id: makeId(), kind: 'fact', key: k, text: v })
  }
  return out
}

/**
 * Model proposal source (contract only; the extraction call is not wired yet). Accepts
 * `[{kind, text, key?}]`, drops anything malformed, over-long, or already in memory.
 */
export function proposalsFromModelOutput(
  raw: unknown,
  memory: OperatorMemory,
  utterance: string,
  now: number,
  makeId: IdFn
): MemoryProposal[] {
  if (!Array.isArray(raw)) return []
  const out: MemoryProposal[] = []
  for (const item of raw.slice(0, 5)) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const kind = rec.kind as ProposalKind
    const text = typeof rec.text === 'string' ? rec.text.replace(/\s+/g, ' ').trim() : ''
    if (!KINDS.includes(kind) || !text || text.length > MAX_TEXT) continue
    const key = kind === 'fact' && typeof rec.key === 'string' ? rec.key.trim() : undefined
    if (kind === 'fact' && !key) continue
    const p: MemoryProposal = { id: makeId(), kind, text, source: 'model', createdAt: now, utterance }
    if (key) p.key = key
    if (!inMemory(memory, p)) out.push(p)
  }
  return out
}

export function addProposals(
  pending: readonly MemoryProposal[],
  fresh: readonly MemoryProposal[],
  memory?: OperatorMemory
): MemoryProposal[] {
  const next = [...pending]
  for (const p of fresh) {
    if (memory && inMemory(memory, p)) continue
    if (next.some((q) => sameItem(q, p))) continue
    next.push(p)
  }
  return next.slice(-PROPOSALS_CAP)
}

export function applyProposal(memory: OperatorMemory, p: MemoryProposal): OperatorMemory {
  const next = createMemory(memory)
  if (!inMemory(next, p)) {
    if (p.kind === 'like') next.likes.push(p.text)
    else if (p.kind === 'dislike') next.dislikes.push(p.text)
    else if (p.kind === 'note') next.notes.push(p.text)
    else if (p.key) next.facts[p.key] = p.text
  }
  next.updatedAt = Date.now()
  return next
}

export interface ProposalState {
  memory: OperatorMemory
  pending: MemoryProposal[]
}

/** The ONLY path from a proposal into memory. Unknown id = no change. */
export function confirmProposal(state: ProposalState, id: string): ProposalState & { applied: MemoryProposal | null } {
  const p = state.pending.find((q) => q.id === id)
  if (!p) return { ...state, applied: null }
  return { memory: applyProposal(state.memory, p), pending: state.pending.filter((q) => q.id !== id), applied: p }
}

export function rejectProposal(pending: readonly MemoryProposal[], id: string): MemoryProposal[] {
  return pending.filter((q) => q.id !== id)
}

export function describeProposal(p: MemoryProposal): string {
  if (p.kind === 'like') return `you like ${p.text}`
  if (p.kind === 'dislike') return `you dislike ${p.text}`
  if (p.kind === 'fact') return p.key === 'work' ? `you work ${p.text}` : `${p.key}: ${p.text}`
  return p.text
}

export function proposalPrompt(fresh: readonly MemoryProposal[]): string {
  const what = fresh.map(describeProposal).join('; ')
  return `Shall Ordis log that ${what}, Operator? Say "log it" or "discard".`
}

const CONFIRM = /^\s*(?:yes[,.!]?\s*)?(?:log|save|keep|confirm)(?:\s+(?:it|that|them|memory))?(?:\s+all)?\s*[.!]?\s*$/i
const CONFIRM_ALL = /\b(?:them|all)\b/i
const REJECT =
  /^\s*(?:no[,.!]?\s*)?(?:discard|reject|drop|don'?t\s+(?:save|log|keep))(?:\s+(?:it|that|them))?(?:\s+all)?\s*[.!]?\s*$/i

export function isConfirmProposalQuery(text: string): boolean {
  return CONFIRM.test(text)
}

export function isRejectProposalQuery(text: string): boolean {
  return REJECT.test(text)
}

/**
 * Chat confirm/reject for pending proposals. Only intercepts when something is pending, and only for
 * whole-utterance phrases ("log it", "yes, save that", "discard", "don't save that", "log them all").
 * Without "all"/"them", acts on the most recent proposal.
 */
export function handleProposalTurn(
  text: string,
  state: ProposalState
): ProposalState & { handled: boolean; reply: string; memoryChanged: boolean } {
  const none = { ...state, handled: false, reply: '', memoryChanged: false }
  if (state.pending.length === 0) return none
  const all = CONFIRM_ALL.test(text)
  const targets = all ? [...state.pending] : [state.pending[state.pending.length - 1]]
  if (isConfirmProposalQuery(text)) {
    let cur: ProposalState = state
    for (const p of targets) cur = confirmProposal(cur, p.id)
    return {
      ...cur,
      handled: true,
      memoryChanged: true,
      reply: `Logged, Operator. Ordis will keep that ${targets.map(describeProposal).join('; ')}.`
    }
  }
  if (isRejectProposalQuery(text)) {
    let pending = state.pending
    for (const p of targets) pending = rejectProposal(pending, p.id)
    return { memory: state.memory, pending, handled: true, memoryChanged: false, reply: 'Discarded, Operator. Nothing was logged.' }
  }
  return none
}

function toProposal(raw: unknown): MemoryProposal | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  if (typeof r.id !== 'string' || !r.id || typeof r.text !== 'string' || !r.text) return null
  if (!KINDS.includes(r.kind as ProposalKind) || !SOURCES.includes(r.source as ProposalSource)) return null
  if (r.kind === 'fact' && (typeof r.key !== 'string' || !r.key)) return null
  const p: MemoryProposal = {
    id: r.id,
    kind: r.kind as ProposalKind,
    text: r.text,
    source: r.source as ProposalSource,
    createdAt: typeof r.createdAt === 'number' ? r.createdAt : 0,
    utterance: typeof r.utterance === 'string' ? r.utterance : ''
  }
  if (r.kind === 'fact') p.key = r.key as string
  return p
}

/** Throws on invalid JSON / unknown shape (caller quarantines); drops malformed entries. */
export function parseProposalsJson(raw: string): MemoryProposal[] {
  const data = JSON.parse(raw) as unknown
  const list = Array.isArray(data)
    ? data
    : data && typeof data === 'object' && Array.isArray((data as { proposals?: unknown }).proposals)
      ? (data as { proposals: unknown[] }).proposals
      : null
  if (!list) throw new Error('proposals.json: unexpected shape')
  return list.map(toProposal).filter((p): p is MemoryProposal => p !== null).slice(-PROPOSALS_CAP)
}

export function serializeProposalsJson(pending: readonly MemoryProposal[]): string {
  return JSON.stringify({ version: PROPOSALS_VERSION, proposals: pending.slice(-PROPOSALS_CAP) }, null, 2)
}
