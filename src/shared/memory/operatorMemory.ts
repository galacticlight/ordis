import { DEFAULT_MEMORY, type MemoryItemMeta, type OperatorMemory } from '../types'

const REMEMBER_PATTERNS: { test: RegExp; apply: (memory: OperatorMemory, match: RegExpExecArray) => void }[] =
  [
    {
      test: /\b(?:remember that |note that )?i (?:like|love|enjoy) ([^.!?]+)/i,
      apply: (memory, match) => {
        const value = clean(match[1])
        if (value && !memory.likes.includes(value)) {
          memory.likes.push(value)
        }
      }
    },
    {
      test: /\b(?:remember that |note that )?i (?:dislike|hate|can'?t stand) ([^.!?]+)/i,
      apply: (memory, match) => {
        const value = clean(match[1])
        if (value && !memory.dislikes.includes(value)) {
          memory.dislikes.push(value)
        }
      }
    },
    {
      test: /\b(?:note that |remember that )?i work ([^.!?]+)/i,
      apply: (memory, match) => {
        const value = clean(match[1])
        if (value) memory.facts.work = value
      }
    },
    {
      test: /\b(?:note that|don'?t forget(?: that)?|remember(?: this| that)?)[:\s]+(.+)/i,
      apply: (memory, match) => {
        const value = clean(match[1])
        if (value && !memory.notes.includes(value)) {
          memory.notes.push(value)
        }
      }
    }
  ]

function clean(value: string | undefined): string {
  return (value ?? '').replace(/\s+/g, ' ').trim().replace(/[.,;]+$/, '')
}

export function createMemory(partial?: Partial<OperatorMemory>): OperatorMemory {
  return {
    ...DEFAULT_MEMORY,
    likes: [...(partial?.likes ?? DEFAULT_MEMORY.likes)],
    dislikes: [...(partial?.dislikes ?? DEFAULT_MEMORY.dislikes)],
    notes: [...(partial?.notes ?? DEFAULT_MEMORY.notes)],
    facts: { ...DEFAULT_MEMORY.facts, ...(partial?.facts ?? {}) },
    operatorName: partial?.operatorName ?? DEFAULT_MEMORY.operatorName,
    addressAs: partial?.addressAs ?? DEFAULT_MEMORY.addressAs,
    updatedAt: partial?.updatedAt ?? Date.now(),
    // A brand-new memory is v2 from the start; a partial without itemMeta (e.g. parsed v1) stays legacy.
    ...(partial === undefined ? { itemMeta: {} } : partial.itemMeta ? { itemMeta: { ...partial.itemMeta } } : {})
  }
}

export const MEMORY_SCHEMA_VERSION = 2

export type MemoryItemKind = 'like' | 'dislike' | 'note' | 'fact'

export function memoryItemKey(kind: MemoryItemKind, text: string, factKey?: string): string {
  return kind === 'fact' ? `fact:${factKey ?? ''}=${text}` : `${kind}:${text}`
}

/** Every item currently in memory with its v2 key, in append order per kind. */
export function memoryItemKeys(memory: OperatorMemory): { kind: MemoryItemKind; key: string; index: number }[] {
  const out: { kind: MemoryItemKind; key: string; index: number }[] = []
  memory.likes.forEach((v, i) => out.push({ kind: 'like', key: memoryItemKey('like', v), index: i }))
  memory.dislikes.forEach((v, i) => out.push({ kind: 'dislike', key: memoryItemKey('dislike', v), index: i }))
  memory.notes.forEach((v, i) => out.push({ kind: 'note', key: memoryItemKey('note', v), index: i }))
  Object.entries(memory.facts).forEach(([k, v], i) => out.push({ kind: 'fact', key: memoryItemKey('fact', v, k), index: i }))
  return out
}

/**
 * Give every item a createdAt and drop metadata for items that no longer exist. Items without metadata
 * are stamped with `at` (default: memory.updatedAt, which every mutating helper sets to the save time).
 */
export function stampMemory(memory: OperatorMemory, at = memory.updatedAt || Date.now()): OperatorMemory {
  // Legacy (v1-shaped) object: keep its append order instead of giving every item the same time.
  if (!memory.itemMeta) return upgradeMemoryV1(memory, at)
  const prev = memory.itemMeta ?? {}
  const itemMeta: Record<string, MemoryItemMeta> = {}
  for (const { key } of memoryItemKeys(memory)) itemMeta[key] = prev[key] ?? { createdAt: at }
  return { ...createMemory(memory), itemMeta }
}

/**
 * v1 -> v2, purely additive: lists, facts and names are untouched; only itemMeta is added. v1 has no
 * per-item time, so createdAt is estimated from append order (base - (n - 1 - i) ms per list) to keep
 * exactly the recency order retrieval used before; every estimate is marked `migrated`.
 */
export function upgradeMemoryV1(memory: OperatorMemory, now = Date.now()): OperatorMemory {
  const base = memory.updatedAt > 0 ? memory.updatedAt : now
  const lengths: Record<MemoryItemKind, number> = {
    like: memory.likes.length,
    dislike: memory.dislikes.length,
    note: memory.notes.length,
    fact: Object.keys(memory.facts).length
  }
  const itemMeta: Record<string, MemoryItemMeta> = {}
  for (const { kind, key, index } of memoryItemKeys(memory)) {
    itemMeta[key] = { createdAt: base - (lengths[kind] - 1 - index), migrated: true }
  }
  return { ...createMemory(memory), itemMeta }
}

export function rememberFact(memory: OperatorMemory, key: string, value: string): OperatorMemory {
  const next = createMemory(memory)
  next.facts[key.trim()] = value.trim()
  next.updatedAt = Date.now()
  return next
}

export function rememberNote(memory: OperatorMemory, note: string): OperatorMemory {
  const next = createMemory(memory)
  const trimmed = note.trim()
  if (trimmed.length > 0 && !next.notes.includes(trimmed)) {
    next.notes.push(trimmed)
  }
  next.updatedAt = Date.now()
  return next
}

export function ingestOperatorUtterance(memory: OperatorMemory, text: string): OperatorMemory {
  if (isRecallQuery(text) || isForgetQuery(text)) return memory
  const next = createMemory(memory)
  for (const pattern of REMEMBER_PATTERNS) {
    const match = pattern.test.exec(text)
    if (match) {
      pattern.apply(next, match)
      break
    }
  }
  next.updatedAt = Date.now()
  return next
}

export function summarizeMemory(memory: OperatorMemory): string {
  const bits: string[] = [`${memory.addressAs} (${memory.operatorName})`]
  if (memory.likes.length > 0) {
    bits.push(`likes ${memory.likes.join(', ')}`)
  }
  if (memory.dislikes.length > 0) {
    bits.push(`dislikes ${memory.dislikes.join(', ')}`)
  }
  if (memory.notes.length > 0) {
    bits.push(`${memory.notes.length} habitat notes`)
  }
  return bits.join(' · ')
}

function matchesForgetNeedle(value: string, needle: string): boolean {
  const hay = value.toLowerCase()
  const n = needle.toLowerCase()
  if (!hay || !n) return false
  return hay.includes(n) || n.includes(hay)
}

/** Fold typographic apostrophes so "don’t" and "don't" and "dont" match the same phrases. */
export function foldApostrophes(text: string): string {
  return text.replace(/[\u2018\u2019\u201B\u02BC]/g, "'")
}

/** "Don't let me forget …" is a reminder/remember phrasing, not a memory-forget command. */
export function isDontLetMeForget(text: string): boolean {
  return /\b(?:do\s+not|don'?t)\s+let\s+me\s+forget\b/i.test(foldApostrophes(text))
}

export function isForgetQuery(text: string): boolean {
  const folded = foldApostrophes(text)
  if (/\bdon'?t forget\b/i.test(folded)) return false
  if (isDontLetMeForget(text)) return false
  return /\b(?:forget(?:\s+that)?|don'?t\s+remember|clear\s+(?:the\s+)?(?:note|memory|fact)(?:\s+about)?)\b/i.test(
    folded
  )
}

function extractForgetNeedle(text: string): string {
  const like = /\b(?:forget(?:\s+that)?|don'?t\s+remember)(?:\s+that)?\s+i\s+(?:like|love|enjoy)\s+([^.!?]+)/i.exec(
    text
  )
  if (like) return clean(like[1])

  const dislike =
    /\b(?:forget(?:\s+that)?|don'?t\s+remember)(?:\s+that)?\s+i\s+(?:dislike|hate|can'?t stand)\s+([^.!?]+)/i.exec(
      text
    )
  if (dislike) return clean(dislike[1])

  const work = /\b(?:forget(?:\s+that)?|don'?t\s+remember)(?:\s+that)?\s+i\s+work\s+([^.!?]+)/i.exec(text)
  if (work) return clean(work[1])

  const clearNote = /\bclear\s+(?:the\s+)?(?:note|memory|fact)(?:\s+about)?\s+(.+)/i.exec(text)
  if (clearNote) {
    return clean(clearNote[1]).replace(/^(?:that|the|a|an|my|this|about)\s+/i, '')
  }

  const forget = /\b(?:forget(?:\s+that)?|don'?t\s+remember)\s+(.+)/i.exec(text)
  if (forget) {
    return clean(forget[1])
      .replace(/^(?:that|the|a|an|my|this|about)\s+/i, '')
      .replace(/^i\s+(?:like|love|enjoy|dislike|hate|can'?t stand|work)\s+/i, '')
  }

  return ''
}

export function forgetFromUtterance(
  memory: OperatorMemory,
  text: string
): { memory: OperatorMemory; removed: string[] } {
  // Only real forget commands may delete. "Don't let me forget …" and other non-forget
  // phrases are a no-op even if a caller skips isForgetQuery.
  if (!isForgetQuery(text)) {
    return { memory: createMemory(memory), removed: [] }
  }
  const next = createMemory(memory)
  const needle = extractForgetNeedle(text)
  const removed: string[] = []
  if (!needle) {
    return { memory: next, removed }
  }

  const keepLikes: string[] = []
  for (const value of next.likes) {
    if (matchesForgetNeedle(value, needle)) removed.push(value)
    else keepLikes.push(value)
  }
  next.likes = keepLikes

  const keepDislikes: string[] = []
  for (const value of next.dislikes) {
    if (matchesForgetNeedle(value, needle)) removed.push(value)
    else keepDislikes.push(value)
  }
  next.dislikes = keepDislikes

  const keepNotes: string[] = []
  for (const value of next.notes) {
    if (matchesForgetNeedle(value, needle)) removed.push(value)
    else keepNotes.push(value)
  }
  next.notes = keepNotes

  for (const [key, value] of Object.entries(next.facts)) {
    if (matchesForgetNeedle(key, needle) || matchesForgetNeedle(value, needle)) {
      removed.push(value)
      delete next.facts[key]
    }
  }

  next.updatedAt = Date.now()
  return { memory: next, removed }
}

export function forgetReply(removed: string[]): string {
  if (removed.length === 0) {
    return 'Ordis holds no matching habitat note to clear, Operator.'
  }
  if (removed.length === 1) {
    return `Forgotten, Operator. Ordis has released the note about ${removed[0]}.`
  }
  return 'Forgotten, Operator. Ordis has released those matching habitat notes.'
}

export function isRecallQuery(text: string): boolean {
  return /\b(what do you remember|what have you (?:stored|remembered)|what do you know about me)\b/i.test(
    text
  )
}

export function memoryChanged(before: OperatorMemory, after: OperatorMemory): boolean {
  return (
    before.likes.join('\0') !== after.likes.join('\0') ||
    before.dislikes.join('\0') !== after.dislikes.join('\0') ||
    before.notes.join('\0') !== after.notes.join('\0') ||
    JSON.stringify(before.facts) !== JSON.stringify(after.facts)
  )
}

export function recallReply(memory: OperatorMemory): string {
  const bits: string[] = []
  if (memory.likes.length > 0) {
    bits.push(`you like ${memory.likes.join(', ')}`)
  }
  if (memory.dislikes.length > 0) {
    bits.push(`you dislike ${memory.dislikes.join(', ')}`)
  }
  if (memory.notes.length > 0) {
    bits.push(memory.notes.join('; '))
  }
  const facts = Object.entries(memory.facts)
  if (facts.length > 0) {
    bits.push(facts.map(([key, value]) => `${key} is ${value}`).join('; '))
  }
  if (bits.length === 0) {
    return 'Ordis has no habitat notes yet, Operator. Speak a preference, and it will be kept.'
  }
  return `Operator, Ordis remembers ${bits.join('; ')}. Wonderful.`
}

export function recallSpeech(memory: OperatorMemory, dump = false): string {
  if (dump && (memory.notes.length > 0 || Object.keys(memory.facts).length > 0 || memory.likes.length > 0)) {
    return recallReply(memory)
  }
  return recallReply(memory)
}

/**
 * Serialize Operator memory for user-data memory.json (survives relaunch). Writes schema v2: the v1
 * fields unchanged plus `schemaVersion` and `itemMeta`, so a v1 reader still loads it (and drops the
 * extras).
 */
export function serializeMemoryJson(memory: OperatorMemory): string {
  const stamped = stampMemory(memory)
  return JSON.stringify({ ...stamped, schemaVersion: MEMORY_SCHEMA_VERSION }, null, 2)
}

/** Schema version of a raw memory.json (1 when absent). Throws on invalid JSON. */
export function memorySchemaVersion(raw: string): number {
  const disk = JSON.parse(raw) as { schemaVersion?: unknown }
  return typeof disk.schemaVersion === 'number' ? disk.schemaVersion : 1
}

function parseItemMeta(raw: unknown): Record<string, MemoryItemMeta> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const out: Record<string, MemoryItemMeta> = {}
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const rec = v as { createdAt?: unknown; migrated?: unknown } | null
    if (!rec || typeof rec.createdAt !== 'number' || !Number.isFinite(rec.createdAt)) continue
    out[k] = rec.migrated === true ? { createdAt: rec.createdAt, migrated: true } : { createdAt: rec.createdAt }
  }
  return out
}

/** Parse memory.json from disk into a fresh OperatorMemory (simulated relaunch). */
export function parseMemoryJson(raw: string): OperatorMemory {
  const disk = JSON.parse(raw) as Partial<OperatorMemory>
  return createMemory({
    likes: Array.isArray(disk.likes) ? [...disk.likes] : [],
    dislikes: Array.isArray(disk.dislikes) ? [...disk.dislikes] : [],
    notes: Array.isArray(disk.notes) ? [...disk.notes] : [],
    facts:
      disk.facts && typeof disk.facts === 'object' && !Array.isArray(disk.facts)
        ? { ...disk.facts }
        : {},
    operatorName: typeof disk.operatorName === 'string' ? disk.operatorName : undefined,
    addressAs: typeof disk.addressAs === 'string' ? disk.addressAs : undefined,
    updatedAt: typeof disk.updatedAt === 'number' ? disk.updatedAt : 0,
    itemMeta: parseItemMeta((disk as { itemMeta?: unknown }).itemMeta)
  })
}
