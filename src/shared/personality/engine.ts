import { markLocalOnly } from '../llm/localOnly'
import { activeCharacterProfile, getPack } from './pack'
import { NORTH_STAR } from '../types'
import { activePersonaName } from './precepts'
import { CHARACTER_PROFILE_LABELS, isCharacterProfileId } from './profiles'
import type { ChatMessage, OperatorMemory, StreamChunk } from '../types'
import { tokenizeForStream } from '../llm/tokenize'
import { ToolMarkupFilter } from '../llm/toolMarkup'
import {
  isAbandonRequest,
  isFaultPerformanceRequest,
  isGadgetInsult,
  looksLikeApiConfigured,
  pickFallback,
  routeLocalReply
} from './fallbacks'
import { greeting, idleChatter, statusLine } from './idle'
import { buildSystemPrompt, personaIdentityActive, REQUIRED_PRECEPT_FRAGMENTS, SIGNATURE_LINE } from './precepts'
import { guardOutgoing, isClean } from './traps'
import { itemsFromMemory, rankMemories } from '../memory/retrieval'

export { SIGNATURE_LINE, REQUIRED_PRECEPT_FRAGMENTS, buildSystemPrompt }
export { greeting, idleChatter, statusLine }
export { routeLocalReply }

export interface EngineConfig {
  apiKey: string
  apiBaseUrl: string
  random?: () => number
}

/**
 * Read-only observation of which memory items a prompt carried (ids + scores, never text). Optional: the
 * visualizer (XDE-17) passes it only while vizEnabled is on; the returned block is identical either way.
 */
export interface MemoryRetrievalObservation {
  mode: 'ranked' | 'all'
  total: number
  items: Array<{ id: string; score: number }>
}

/** Above this many memory items, the prompt carries only the top-k retrieved items. */
export const MEMORY_INJECT_K = 5

/**
 * Memory block for the system prompt. With at most MEMORY_INJECT_K items (or no query) every item is
 * pasted, exactly as before. With more, only the top-k BM25 matches for `query` are injected,
 * with newer memories moved ahead of ones they supersede (rankMemories).
 * BM25 is pure in-process code; the embedder stays off here (see docs/memory-v2.md).
 */
export function formatMemoryBlock(
  memory: OperatorMemory,
  query?: string,
  onRetrieved?: (retrieval: MemoryRetrievalObservation) => void
): string {
  const items = itemsFromMemory(memory)
  if (query === undefined || items.length <= MEMORY_INJECT_K) {
    if (query !== undefined && onRetrieved) {
      onRetrieved({ mode: 'all', total: items.length, items: items.map((i) => ({ id: i.id, score: 1 })) })
    }
    return formatAllMemory(memory)
  }
  const top = rankMemories(query, items, MEMORY_INJECT_K)
  onRetrieved?.({ mode: 'ranked', total: items.length, items: top.map((t) => ({ id: t.item.id, score: t.score })) })
  const lines: string[] = [
    `Preferred address: ${memory.addressAs}`,
    `Operator true name (rarely use): ${memory.operatorName}`
  ]
  if (top.length > 0) {
    lines.push(
      `Relevant memory (top ${top.length} of ${items.length} by keyword match):\n- ${top.map((t) => t.item.text).join('\n- ')}`
    )
  } else {
    lines.push(`Relevant memory: none matched this turn (${items.length} items on file).`)
  }
  return lines.join('\n')
}

/** Pre-v2 behaviour: paste every memory item. */
export function formatAllMemory(memory: OperatorMemory): string {
  const lines: string[] = [
    `Preferred address: ${memory.addressAs}`,
    `Operator true name (rarely use): ${memory.operatorName}`
  ]
  if (memory.likes.length > 0) {
    lines.push(`Likes: ${memory.likes.join('; ')}`)
  }
  if (memory.dislikes.length > 0) {
    lines.push(`Dislikes: ${memory.dislikes.join('; ')}`)
  }
  if (memory.notes.length > 0) {
    lines.push(`Notes:\n- ${memory.notes.join('\n- ')}`)
  }
  const facts = Object.entries(memory.facts)
  if (facts.length > 0) {
    lines.push(`Facts:\n${facts.map(([k, v]) => `- ${k}: ${v}`).join('\n')}`)
  }
  return lines.join('\n')
}

export function composeMessages(
  memory: OperatorMemory,
  history: readonly ChatMessage[],
  latest: string,
  onRetrieved?: (retrieval: MemoryRetrievalObservation) => void
): { role: 'system' | 'user' | 'assistant'; content: string }[] {
  const recent = history.slice(-16)
  const system = buildSystemPrompt(formatMemoryBlock(memory, latest, onRetrieved)) + personaSwitchNote(recent)
  const messages: { role: 'system' | 'user' | 'assistant'; content: string }[] = [
    { role: 'system', content: system }
  ]
  for (const item of recent) {
    if (item.role === 'system') {
      continue
    }
    const turn = { role: item.role === 'operator' ? ('user' as const) : ('assistant' as const), content: item.content }
    // Tagged turns reach the local tier only (chain.ts / turn.ts drop them for Harbor).
    messages.push(item.localOnly === true ? markLocalOnly(turn) : turn)
  }
  messages.push({ role: 'user', content: latest })
  return messages
}

/**
 * XDE-19 runtime persona-switch boundary. When an earlier assistant turn in the replayed history was spoken by a
 * different persona than the one active now, the system prompt ends with a note naming the active persona, so the
 * model answers as it from this turn on. Returns '' when every earlier reply matches (always so while profiles have
 * never been on: untagged replies count as Ordis), which keeps the default prompt byte-identical.
 */
export function personaSwitchNote(history: readonly ChatMessage[]): string {
  const replies = history.filter((item) => item.role === 'ordis')
  if (replies.length === 0) return ''
  const current = activeCharacterProfile() ?? 'ordis'
  const earlier = new Set(replies.map((item) => (isCharacterProfileId(item.persona) ? item.persona : 'ordis')))
  if ([...earlier].every((id) => id === current)) return ''
  const name = activePersonaName()
  const before = [...earlier].filter((id) => id !== current).map((id) => CHARACTER_PROFILE_LABELS[id])
  return (
    '\n\nPERSONA SWITCH\nThe active persona is now ' + name + '. Earlier replies in this conversation were spoken by ' +
    before.join(' and ') + '. From this turn on, respond solely as ' + name + ', in ' + name +
    '\u2019s own voice and identity, not as any previous persona.'
  )
}

/** Tag an assistant reply with the profile active now (only while profiles are on, so off history stays unchanged). */
export function tagReplyPersona<T extends ChatMessage>(reply: T): T {
  const active = activeCharacterProfile()
  if (active !== null) reply.persona = active
  return reply
}

/** YAML loyalty / refuse lines that must win over the live model. */
export function canonicalReply(operatorText: string): string | null {
  if (
    isFaultPerformanceRequest(operatorText) ||
    isAbandonRequest(operatorText) ||
    isGadgetInsult(operatorText)
  ) {
    return routeLocalReply(operatorText, () => 0)
  }
  return null
}

export function offlineReply(operatorText: string, config: EngineConfig): string {
  return guardOutgoing(
    pickFallback(operatorText, config.random, { linked: looksLikeApiConfigured(config.apiKey, config.apiBaseUrl) })
  )
}

/** Spoken and captioned when a live model reply ends up empty (for example it was only a dropped tool_call block). */
export const BLANK_REPLY_LINE = 'Operator, that came back blank. Ask me again.'

export function isBlankReply(text: string): boolean {
  return text.trim().length === 0
}

export function shouldUseOffline(config: EngineConfig): boolean {
  return !looksLikeApiConfigured(config.apiKey, config.apiBaseUrl)
}

/** Tokenize only AFTER guardOutgoing so captions never flash a trap hit. */
export function streamText(text: string): StreamChunk[] {
  const clean = guardOutgoing(text)
  const tokens = tokenizeForStream(clean)
  const chunks: StreamChunk[] = tokens.map((value) => ({ type: 'token' as const, value }))
  chunks.push({ type: 'done', value: clean })
  return chunks
}


const SENTENCE = /[.!?…]+(?:['")\]]+)?(?:\s+|$)/g

function isEllipsisRun(matched: string): boolean {
  const run = /^[.!?…]+/.exec(matched)?.[0] ?? ''
  return /^(\.{2,}|…+)$/.test(run)
}

/** The text before index ends in an ALL-CAPS word (two or more capitals), ignoring trailing spaces. */
function endsWithCapsWord(text: string, index: number): boolean {
  return /\b[A-Z]{2,}\s*$/.test(text.slice(0, index))
}

/** After a caps word, what follows decides whether a lone "." closes the sentence or starts "...uh,". */
type CapsStop = 'ellipsis-follows' | 'undecided' | 'sentence'

function classifyCapsStop(tail: string, forceRest: boolean): CapsStop {
  if (/^\s*(?:\.{2,}|…)/.test(tail)) return 'ellipsis-follows'
  // Only blanks and partial ellipsis dots so far: the next delta decides. End of stream decides for us.
  if (!forceRest && /^[\s.…]*$/.test(tail)) return 'undecided'
  return 'sentence'
}

function nextSentence(text: string, forceRest: boolean): { sentence: string; rest: string } | null {
  const re = new RegExp(SENTENCE.source, SENTENCE.flags)
  let match: RegExpExecArray | null
  while ((match = re.exec(text)) !== null) {
    if (isEllipsisRun(match[0])) {
      continue
    }
    const end = match.index + match[0].length
    // F-2: a lone "." (or "!") right after a caps word may be the first dot of a streamed "...uh,".
    // Splitting here would score the half-slip as uncorrected rage and drop the whole reply.
    if (endsWithCapsWord(text, match.index)) {
      const stop = classifyCapsStop(text.slice(end), forceRest)
      if (stop === 'ellipsis-follows') continue
      if (stop === 'undecided') return null
    }
    if (end > 0) {
      return { sentence: text.slice(0, end), rest: text.slice(end) }
    }
  }
  if (forceRest && text.length > 0) {
    return { sentence: text, rest: '' }
  }
  return null
}

/**
 * Emits overlay tokens at sentence boundaries after a trap check, so captions animate live without a flash.
 * Raw `<tool_call>...</tool_call>` markup is dropped before the trap check (see toolMarkup.ts), so it never reaches
 * a caption, the speech chunker or the stored reply, on the plain chat path as well as the agent path.
 */
export class LiveCaptionGuard {
  private pending = ''
  private spoken = ''
  private closed = false
  private readonly markup = new ToolMarkupFilter()

  get text(): string {
    return this.spoken
  }

  push(token: string): StreamChunk[] {
    if (this.closed) {
      return []
    }
    this.pending += this.markup.push(token)
    return this.release(false)
  }

  finish(): StreamChunk[] {
    if (!this.closed) this.pending += this.markup.flush()
    const chunks = this.closed ? [] : this.release(true)
    this.closed = true
    chunks.push({ type: 'done', value: this.spoken })
    return chunks
  }

  private release(end: boolean): StreamChunk[] {
    const chunks: StreamChunk[] = []
    while (!this.closed) {
      const split = nextSentence(this.pending, end)
      if (split === null) {
        break
      }
      this.pending = split.rest
      const candidate = `${this.spoken}${split.sentence}`
      if (!isClean(split.sentence) || !isClean(candidate)) {
        this.spoken = guardOutgoing(candidate)
        this.pending = ''
        this.closed = true
        chunks.push({ type: 'done', value: this.spoken })
        return chunks
      }
      this.spoken = candidate
      for (const value of tokenizeForStream(split.sentence)) {
        chunks.push({ type: 'token', value })
      }
    }
    return chunks
  }
}

export function newMessage(role: ChatMessage['role'], content: string): ChatMessage {
  return {
    id: `${role}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    role,
    content,
    createdAt: Date.now()
  }
}

export function preceptsAreLoaded(): boolean {
  const prompt = buildSystemPrompt('')
  const pack = getPack()
  return (
    // XDE-19: a non-Ordis persona carries its own north star instead of the Ordis signature and 'You are Ordis'.
    (personaIdentityActive()
      ? prompt.includes(getPack().north_star) &&
        REQUIRED_PRECEPT_FRAGMENTS.filter((frag) => frag !== 'You are Ordis' && frag !== NORTH_STAR).every((frag) =>
          prompt.toLowerCase().includes(frag.toLowerCase())
        )
      : prompt.includes(SIGNATURE_LINE) &&
        REQUIRED_PRECEPT_FRAGMENTS.every((frag) => prompt.toLowerCase().includes(frag.toLowerCase()))) &&
    pack.style.glitch.enabled === false &&
    pack.style.glitch.outburst_budget === 0
  )
}
