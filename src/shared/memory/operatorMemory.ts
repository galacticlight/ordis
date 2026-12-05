import { DEFAULT_MEMORY, type ForgottenMemoryItem, type ForgottenTask, type LastForgotten, type MemoryItemMeta, type OperatorMemory } from '../types'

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
  return (value ?? '').replace(/\s+/g, ' ').trim().replace(/[.,;!?]+$/, '')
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
    ...(partial === undefined ? { itemMeta: {} } : partial.itemMeta ? { itemMeta: { ...partial.itemMeta } } : {}),
    ...(partial?.lastForgotten ? { lastForgotten: copyLastForgotten(partial.lastForgotten) } : {})
  }
}

function copyForgottenTask(task: ForgottenTask): ForgottenTask {
  return {
    id: task.id,
    kind: task.kind,
    dueAt: task.dueAt,
    prompt: task.prompt,
    createdAt: task.createdAt,
    ...(task.recurrence
      ? {
          recurrence: {
            cadence: task.recurrence.cadence,
            hour: task.recurrence.hour,
            minute: task.recurrence.minute
          }
        }
      : {})
  }
}

function copyLastForgotten(batch: LastForgotten): LastForgotten {
  return {
    items: batch.items.map((item) => ({
      kind: item.kind,
      text: item.text,
      ...(item.factKey ? { factKey: item.factKey } : {}),
      ...(item.meta ? { meta: { ...item.meta } } : {})
    })),
    ...(batch.tasks && batch.tasks.length > 0 ? { tasks: batch.tasks.map(copyForgottenTask) } : {}),
    forgottenAt: batch.forgottenAt,
    utterance: batch.utterance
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

/** Fold typographic apostrophes so "don’t" and "don't" and "dont" match the same phrases. */
export function foldApostrophes(text: string): string {
  return text.replace(/[\u2018\u2019\u201B\u02BC]/g, "'")
}

/**
 * "Don't / do not / never let me forget …" is a reminder or remember phrasing, not a memory-forget
 * command. (F-3: "never" was previously missing and those phrases could delete notes.)
 */
export function isDontLetMeForget(text: string): boolean {
  return /\b(?:do\s+not|don'?t|never)\s+let\s+me\s+forget\b/i.test(foldApostrophes(text))
}

const FORGET_TASK_KIND_RE =
  /\bforget(?:\s+about)?\s+(?:the\s+)?(timer|reminder)s?(?:\s+(?:to|for|about)\s+(.+))?$/i
const FORGET_NAMED_TASK_RE =
  /\bforget(?:\s+about)?\s+(?:the\s+)?(?!timer\b|reminder\b)(.+?)\s+(timer|reminder)s?\b/i

/**
 * "Forget about the reminder to …" / "forget the call mom reminder" names a foundry task, not a
 * habitat note (F-2). Those phrases must not run the memory-delete path.
 */
export function isForgetTaskQuery(text: string): boolean {
  if (isDontLetMeForget(text)) return false
  const folded = foldApostrophes(text)
  if (/\bdon'?t forget\b/i.test(folded)) return false
  return FORGET_TASK_KIND_RE.test(folded) || FORGET_NAMED_TASK_RE.test(folded)
}

export function forgetTaskTarget(text: string): { kind: 'timer' | 'reminder'; name: string } | null {
  if (!isForgetTaskQuery(text)) return null
  const folded = foldApostrophes(text)
  const byKind = FORGET_TASK_KIND_RE.exec(folded)
  if (byKind?.[1]) {
    const kind = byKind[1].toLowerCase().startsWith('timer') ? 'timer' : 'reminder'
    const name = stripForgetScaffold(clean(byKind[2] ?? '')).toLowerCase()
    return { kind, name }
  }
  const named = FORGET_NAMED_TASK_RE.exec(folded)
  if (named?.[1] && named[2]) {
    const kind = named[2].toLowerCase().startsWith('timer') ? 'timer' : 'reminder'
    const name = stripForgetScaffold(clean(named[1])).toLowerCase()
    return { kind, name }
  }
  return null
}

const GENERIC_TASK_NAME_RE = /^(?:all|the|a|an|my|this|that)$/i

/** Forget phrases that name a kind but not a specific task ("forget the reminder", "forget the reminders note"). */
export function isGenericForgetTaskQuery(text: string): boolean {
  const target = forgetTaskTarget(text)
  if (!target) return false
  return !target.name || GENERIC_TASK_NAME_RE.test(target.name)
}

export function isForgetQuery(text: string): boolean {
  const folded = foldApostrophes(text)
  if (/\bdon'?t forget\b/i.test(folded)) return false
  if (isDontLetMeForget(text)) return false
  if (isForgetTaskQuery(text)) return false
  return /\b(?:forget(?:\s+that)?|don'?t\s+remember|clear\s+(?:the\s+)?(?:note|memory|fact)(?:\s+about)?)\b/i.test(
    folded
  )
}

const WEAK_NEEDLES = new Set([
  'it',
  'that',
  'this',
  'them',
  'those',
  'these',
  'something',
  'stuff',
  'thing',
  'one',
  'a',
  'an',
  'the',
  'my',
  'me',
  'him',
  'her',
  'us',
  'you'
])

function escapeRe(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Whole-phrase match; a short pronoun like "it" must not match "item" or fact key "city" (F-4). */
export function matchesForgetNeedle(value: string, needle: string): boolean {
  const hay = value.toLowerCase().trim()
  const n = needle.toLowerCase().trim()
  if (!hay || !n) return false
  if (hay === n) return true
  return new RegExp(`(?:^|\\b)${escapeRe(n)}(?:\\b|$)`, 'i').test(hay)
}

function isWeakNeedle(needle: string): boolean {
  return WEAK_NEEDLES.has(needle.toLowerCase().trim())
}

function stripForgetScaffold(needle: string): string {
  let n = clean(needle)
  for (let i = 0; i < 3; i++) {
    n = n.replace(/^(?:that|the|a|an|my|this|about)\s+/i, '')
  }
  n = n.replace(/^(?:likes?|dislikes?|notes?|memor(?:y|ies)|facts?)(?:\s+(?:about|of|regarding))?\s+/i, '')
  n = n.replace(/^(?:that|the|a|an|my|this|about)\s+/i, '')
  return clean(n)
}

function extractForgetNeedle(text: string): string {
  const like = /\b(?:forget(?:\s+that)?|don'?t\s+remember)(?:\s+that)?\s+i\s+(?:like|love|enjoy)\s+([^.!?]+)/i.exec(
    text
  )
  if (like) return stripForgetScaffold(like[1])

  const dislike =
    /\b(?:forget(?:\s+that)?|don'?t\s+remember)(?:\s+that)?\s+i\s+(?:dislike|hate|can'?t stand)\s+([^.!?]+)/i.exec(
      text
    )
  if (dislike) return stripForgetScaffold(dislike[1])

  const work = /\b(?:forget(?:\s+that)?|don'?t\s+remember)(?:\s+that)?\s+i\s+work\s+([^.!?]+)/i.exec(text)
  if (work) return stripForgetScaffold(work[1])

  const clearNote = /\bclear\s+(?:the\s+)?(?:note|memory|fact)(?:\s+about)?\s+(.+)/i.exec(text)
  if (clearNote) return stripForgetScaffold(clearNote[1])

  const forget = /\b(?:forget(?:\s+that)?|don'?t\s+remember)\s+(.+)/i.exec(text)
  if (forget) {
    return stripForgetScaffold(
      clean(forget[1]).replace(/^i\s+(?:like|love|enjoy|dislike|hate|can'?t stand|work)\s+/i, '')
    )
  }

  return ''
}

export type ForgetDisposition = 'deleted' | 'needs-confirm' | 'none'

export interface ForgetResult {
  memory: OperatorMemory
  removed: string[]
  disposition: ForgetDisposition
  candidates: ForgottenMemoryItem[]
  needle: string
}

export function collectForgetCandidates(memory: OperatorMemory, needle: string): ForgottenMemoryItem[] {
  const out: ForgottenMemoryItem[] = []
  if (!needle) return out
  for (const value of memory.likes) {
    if (matchesForgetNeedle(value, needle)) out.push({ kind: 'like', text: value })
  }
  for (const value of memory.dislikes) {
    if (matchesForgetNeedle(value, needle)) out.push({ kind: 'dislike', text: value })
  }
  for (const value of memory.notes) {
    if (matchesForgetNeedle(value, needle)) out.push({ kind: 'note', text: value })
  }
  for (const [key, value] of Object.entries(memory.facts)) {
    if (matchesForgetNeedle(key, needle) || matchesForgetNeedle(value, needle)) {
      out.push({ kind: 'fact', text: value, factKey: key })
    }
  }
  return out
}

function isConfidentForget(needle: string, candidates: ForgottenMemoryItem[]): boolean {
  if (candidates.length !== 1) return false
  if (isWeakNeedle(needle)) return false
  const [candidate] = candidates
  if (!candidate) return false
  if (candidate.text.toLowerCase() === needle.toLowerCase()) return true
  if (candidate.kind === 'fact' && candidate.factKey?.toLowerCase() === needle.toLowerCase()) return true
  // N3 (QA PR #11): a unique single-token needle that only appears inside a multi-word item
  // (e.g. "forget mom" vs "call mom") must ask before deleting.
  const needleIsSingleToken = !/\s/.test(needle.trim())
  const textIsMultiWord = /\s/.test(candidate.text.trim())
  if (needleIsSingleToken && textIsMultiWord) return false
  // Unique whole-phrase containment is confident only when the needle is specific (not a short pronoun).
  return needle.trim().length >= 3
}

function itemMetaFor(memory: OperatorMemory, item: ForgottenMemoryItem): MemoryItemMeta | undefined {
  const key = memoryItemKey(item.kind, item.text, item.factKey)
  const meta = memory.itemMeta?.[key]
  return meta ? { ...meta } : undefined
}

/** Apply a specific candidate list. Used for confident auto-deletes and confirmed forgets. */
export function applyForgetItems(
  memory: OperatorMemory,
  items: readonly ForgottenMemoryItem[],
  utterance: string,
  now = Date.now()
): { memory: OperatorMemory; removed: string[] } {
  const next = createMemory(memory)
  const snapshot: ForgottenMemoryItem[] = []
  const removed: string[] = []
  for (const item of items) {
    const meta = itemMetaFor(next, item)
    if (item.kind === 'like') {
      if (!next.likes.includes(item.text)) continue
      next.likes = next.likes.filter((value) => value !== item.text)
    } else if (item.kind === 'dislike') {
      if (!next.dislikes.includes(item.text)) continue
      next.dislikes = next.dislikes.filter((value) => value !== item.text)
    } else if (item.kind === 'note') {
      if (!next.notes.includes(item.text)) continue
      next.notes = next.notes.filter((value) => value !== item.text)
    } else if (item.kind === 'fact' && item.factKey && next.facts[item.factKey] === item.text) {
      delete next.facts[item.factKey]
    } else {
      continue
    }
    snapshot.push({ ...item, ...(meta ? { meta } : {}) })
    removed.push(item.text)
  }
  if (snapshot.length === 0) return { memory: createMemory(memory), removed: [] }
  next.updatedAt = now
  next.lastForgotten = { items: snapshot, forgottenAt: now, utterance }
  return { memory: next, removed }
}

/** Record foundry tasks cancelled through a forget phrase so undo can restore them. */
export function recordForgottenTasks(
  memory: OperatorMemory,
  tasks: readonly ForgottenTask[],
  utterance: string,
  now = Date.now()
): OperatorMemory {
  if (tasks.length === 0) return createMemory(memory)
  const next = createMemory(memory)
  next.updatedAt = now
  next.lastForgotten = {
    items: [],
    tasks: tasks.map(copyForgottenTask),
    forgottenAt: now,
    utterance
  }
  return next
}

export function forgetFromUtterance(
  memory: OperatorMemory,
  text: string,
  now = Date.now()
): ForgetResult {
  // Only real forget commands may delete. "Don't / never let me forget …" and reminder-task
  // phrases are a no-op even if a caller skips isForgetQuery.
  const empty: ForgetResult = { memory: createMemory(memory), removed: [], disposition: 'none', candidates: [], needle: '' }
  if (!isForgetQuery(text)) return empty
  const needle = extractForgetNeedle(text)
  if (!needle) return { ...empty, needle }
  const candidates = collectForgetCandidates(memory, needle).map((item) => ({
    ...item,
    ...(itemMetaFor(memory, item) ? { meta: itemMetaFor(memory, item) } : {})
  }))
  if (candidates.length === 0) return { ...empty, needle }
  if (!isConfidentForget(needle, candidates)) {
    return { memory: createMemory(memory), removed: [], disposition: 'needs-confirm', candidates, needle }
  }
  const applied = applyForgetItems(memory, candidates, text, now)
  return { ...applied, disposition: 'deleted', candidates, needle }
}

export function describeForgotten(item: ForgottenMemoryItem): string {
  if (item.kind === 'like') return `that you like ${item.text}`
  if (item.kind === 'dislike') return `that you dislike ${item.text}`
  if (item.kind === 'fact') {
    if (item.factKey === 'work') return `that you work ${item.text}`
    if (item.factKey) return `${item.factKey}: ${item.text}`
  }
  return `the note about ${item.text}`
}

export function forgetReply(removed: string[]): string {
  if (removed.length === 0) {
    return 'Ordis holds no matching habitat note to clear, Operator.'
  }
  const undo = ' Say "undo" if that was a mistake.'
  if (removed.length === 1) {
    return `Forgotten, Operator. Ordis has released the note about ${removed[0]}.${undo}`
  }
  return `Forgotten, Operator. Ordis has released those matching habitat notes.${undo}`
}

export function forgetConfirmPrompt(candidates: readonly ForgottenMemoryItem[]): string {
  const what = candidates.map(describeForgotten).join('; ')
  if (candidates.length === 1) {
    return `Ordis is not sure that should be forgotten, Operator. Shall Ordis forget ${what}? Say "yes" or "keep it".`
  }
  return `That could match more than one habitat note, Operator: ${what}. Say "yes" to forget those, or "keep them".`
}

export interface PendingForgetConfirm {
  needle: string
  candidates: ForgottenMemoryItem[]
  utterance: string
}

const FORGET_CONFIRM =
  /^\s*(?:yes(?:[,.]?\s*(?:please|forget(?:\s+(?:it|that|them|those))?)?)?|forget(?:\s+(?:it|that|them|those|all))?|delete(?:\s+(?:it|that|them|those|all))?|confirm(?:\s+(?:it|that)?)?)\s*[.!]?\s*$/i
const FORGET_REJECT =
  /^\s*(?:no(?:[,.]?\s*(?:thanks|thank you|keep(?:\s+(?:it|that|them))?)?)?|keep(?:\s+(?:it|that|them|those))?|don'?t(?:\s+forget)?|never mind|nevermind)\s*[.!]?\s*$/i

export function isConfirmForgetQuery(text: string): boolean {
  return FORGET_CONFIRM.test(foldApostrophes(text))
}

export function isRejectForgetQuery(text: string): boolean {
  return FORGET_REJECT.test(foldApostrophes(text))
}

export function isUndoForgetQuery(text: string): boolean {
  return /^\s*(?:please\s+)?(?:undo(?:\s+(?:that|the\s+)?forget(?:ting)?)?|restore(?:\s+(?:that|it|those|the\s+last\s+note)?)?)\s*[.!]?\s*$/i.test(
    foldApostrophes(text)
  )
}

export function handleForgetConfirmTurn(
  text: string,
  memory: OperatorMemory,
  pending: PendingForgetConfirm | undefined,
  now = Date.now()
): { memory: OperatorMemory; pending: PendingForgetConfirm | undefined; handled: boolean; reply: string; memoryChanged: boolean } {
  const none = { memory, pending, handled: false, reply: '', memoryChanged: false }
  if (!pending || pending.candidates.length === 0) return none
  if (isConfirmForgetQuery(text)) {
    const applied = applyForgetItems(memory, pending.candidates, pending.utterance, now)
    return {
      memory: applied.memory,
      pending: undefined,
      handled: true,
      memoryChanged: applied.removed.length > 0,
      reply: forgetReply(applied.removed)
    }
  }
  if (isRejectForgetQuery(text)) {
    return {
      memory,
      pending: undefined,
      handled: true,
      memoryChanged: false,
      reply: 'Kept, Operator. Nothing was forgotten.'
    }
  }
  return none
}

export function undoLastForget(
  memory: OperatorMemory,
  now = Date.now()
): { memory: OperatorMemory; restored: ForgottenMemoryItem[]; restoredTasks: ForgottenTask[] } {
  const batch = memory.lastForgotten
  const empty = { memory: createMemory(memory), restored: [] as ForgottenMemoryItem[], restoredTasks: [] as ForgottenTask[] }
  if (!batch) return empty
  const restoredTasks = (batch.tasks ?? []).map(copyForgottenTask)
  if (!batch.items.length && restoredTasks.length === 0) return empty
  const next = createMemory({ ...memory, lastForgotten: undefined })
  delete next.lastForgotten
  const itemMeta = { ...(next.itemMeta ?? {}) }
  const restored: ForgottenMemoryItem[] = []
  for (const item of batch.items) {
    if (item.kind === 'like' && !next.likes.includes(item.text)) next.likes.push(item.text)
    else if (item.kind === 'dislike' && !next.dislikes.includes(item.text)) next.dislikes.push(item.text)
    else if (item.kind === 'note' && !next.notes.includes(item.text)) next.notes.push(item.text)
    else if (item.kind === 'fact' && item.factKey && next.facts[item.factKey] === undefined) {
      next.facts[item.factKey] = item.text
    } else continue
    if (item.meta) itemMeta[memoryItemKey(item.kind, item.text, item.factKey)] = { ...item.meta }
    restored.push(item)
  }
  next.itemMeta = itemMeta
  next.updatedAt = now
  return { memory: next, restored, restoredTasks }
}

export function undoForgetReply(restored: ForgottenMemoryItem[], restoredTasks: ForgottenTask[] = []): string {
  if (restored.length === 0 && restoredTasks.length === 0) {
    return 'There is nothing recent to restore, Operator.'
  }
  if (restored.length === 0) {
    if (restoredTasks.length === 1) {
      const task = restoredTasks[0]
      if (task?.prompt) return `Restored, Operator. Ordis has returned the ${task.kind} to ${task.prompt}.`
      return `Restored, Operator. Ordis has returned that ${task?.kind ?? 'timer or reminder'}.`
    }
    return 'Restored, Operator. Ordis has returned those timers and reminders.'
  }
  if (restoredTasks.length === 0) {
    if (restored.length === 1) {
      return `Restored, Operator. Ordis has returned ${describeForgotten(restored[0] ?? { kind: 'note', text: 'that note' })}.`
    }
    return 'Restored, Operator. Ordis has returned those habitat notes.'
  }
  return 'Restored, Operator. Ordis has returned those habitat notes and foundry tasks.'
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
    itemMeta: parseItemMeta((disk as { itemMeta?: unknown }).itemMeta),
    lastForgotten: parseLastForgotten((disk as { lastForgotten?: unknown }).lastForgotten)
  })
}

function parseForgottenTask(raw: unknown): ForgottenTask | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const rec = raw as {
    id?: unknown
    kind?: unknown
    dueAt?: unknown
    prompt?: unknown
    createdAt?: unknown
    recurrence?: unknown
  }
  if (typeof rec.id !== 'string' || !rec.id) return undefined
  if (rec.kind !== 'timer' && rec.kind !== 'reminder') return undefined
  if (typeof rec.dueAt !== 'number' || !Number.isFinite(rec.dueAt)) return undefined
  if (typeof rec.prompt !== 'string') return undefined
  if (typeof rec.createdAt !== 'number' || !Number.isFinite(rec.createdAt)) return undefined
  const task: ForgottenTask = {
    id: rec.id,
    kind: rec.kind,
    dueAt: rec.dueAt,
    prompt: rec.prompt,
    createdAt: rec.createdAt
  }
  if (rec.recurrence && typeof rec.recurrence === 'object' && !Array.isArray(rec.recurrence)) {
    const cadence = (rec.recurrence as { cadence?: unknown }).cadence
    const hour = (rec.recurrence as { hour?: unknown }).hour
    const minute = (rec.recurrence as { minute?: unknown }).minute
    if (
      (cadence === 'daily' || cadence === 'weekdays') &&
      typeof hour === 'number' &&
      Number.isFinite(hour) &&
      typeof minute === 'number' &&
      Number.isFinite(minute)
    ) {
      const h = Math.trunc(hour)
      const m = Math.trunc(minute)
      if (h >= 0 && h <= 23 && m >= 0 && m <= 59) {
        task.recurrence = { cadence, hour: h, minute: m }
      }
    }
  }
  return task
}

function parseLastForgotten(raw: unknown): LastForgotten | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const rec = raw as { items?: unknown; tasks?: unknown; forgottenAt?: unknown; utterance?: unknown }
  if (typeof rec.forgottenAt !== 'number' || !Number.isFinite(rec.forgottenAt)) {
    return undefined
  }
  const kinds: ForgottenMemoryItem['kind'][] = ['like', 'dislike', 'note', 'fact']
  const items: ForgottenMemoryItem[] = []
  if (Array.isArray(rec.items)) {
    for (const entry of rec.items) {
      if (!entry || typeof entry !== 'object') continue
      const item = entry as { kind?: unknown; text?: unknown; factKey?: unknown; meta?: unknown }
      if (!kinds.includes(item.kind as ForgottenMemoryItem['kind'])) continue
      if (typeof item.text !== 'string' || !item.text) continue
      const kind = item.kind as ForgottenMemoryItem['kind']
      if (kind === 'fact' && (typeof item.factKey !== 'string' || !item.factKey)) continue
      const out: ForgottenMemoryItem = { kind, text: item.text }
      if (kind === 'fact') out.factKey = item.factKey as string
      const meta = item.meta && typeof item.meta === 'object' && !Array.isArray(item.meta)
        ? (item.meta as { createdAt?: unknown; migrated?: unknown })
        : null
      if (meta && typeof meta.createdAt === 'number' && Number.isFinite(meta.createdAt)) {
        out.meta = meta.migrated === true ? { createdAt: meta.createdAt, migrated: true } : { createdAt: meta.createdAt }
      }
      items.push(out)
    }
  }
  const tasks: ForgottenTask[] = []
  if (Array.isArray(rec.tasks)) {
    for (const entry of rec.tasks) {
      const task = parseForgottenTask(entry)
      if (task) tasks.push(task)
    }
  }
  if (items.length === 0 && tasks.length === 0) return undefined
  return {
    items,
    ...(tasks.length > 0 ? { tasks } : {}),
    forgottenAt: rec.forgottenAt,
    utterance: typeof rec.utterance === 'string' ? rec.utterance : ''
  }
}
