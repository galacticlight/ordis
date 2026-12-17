import type { ChatMessage } from '../types'

/** Turns kept in RAM and on disk. Matches the existing in-memory cap in src/main/index.ts. */
export const HISTORY_CAP = 40
export const HISTORY_VERSION = 1

const ROLES: readonly ChatMessage['role'][] = ['operator', 'ordis', 'system']

export interface HistoryDisk {
  version: number
  messages: ChatMessage[]
}

export function capHistory(history: readonly ChatMessage[], cap = HISTORY_CAP): ChatMessage[] {
  return history.length > cap ? history.slice(-cap) : [...history]
}

function toMessage(raw: unknown): ChatMessage | null {
  if (!raw || typeof raw !== 'object') return null
  const rec = raw as Record<string, unknown>
  if (typeof rec.content !== 'string' || !ROLES.includes(rec.role as ChatMessage['role'])) return null
  const createdAt = typeof rec.createdAt === 'number' && Number.isFinite(rec.createdAt) ? rec.createdAt : 0
  const id = typeof rec.id === 'string' && rec.id ? rec.id : `restored-${createdAt}`
  const msg: ChatMessage = { id, role: rec.role as ChatMessage['role'], content: rec.content, createdAt }
  if (rec.localOnly === true) msg.localOnly = true
  if (typeof rec.persona === 'string' && /^[a-z-]{1,32}$/.test(rec.persona)) msg.persona = rec.persona
  return msg
}

/**
 * Parse history.json. Throws on invalid JSON or an unknown shape so the caller can quarantine the
 * file; drops individual malformed entries instead of discarding the whole history.
 */
export function parseHistoryJson(raw: string): ChatMessage[] {
  const data = JSON.parse(raw) as unknown
  let list: unknown
  if (Array.isArray(data)) list = data
  else if (data && typeof data === 'object' && Array.isArray((data as { messages?: unknown }).messages)) {
    list = (data as { messages: unknown[] }).messages
  } else {
    throw new Error('history.json: unexpected shape')
  }
  const out: ChatMessage[] = []
  for (const item of list as unknown[]) {
    const msg = toMessage(item)
    if (msg) out.push(msg)
  }
  return capHistory(out)
}

export function serializeHistoryJson(history: readonly ChatMessage[]): string {
  const disk: HistoryDisk = { version: HISTORY_VERSION, messages: capHistory(history) }
  return JSON.stringify(disk, null, 2)
}
