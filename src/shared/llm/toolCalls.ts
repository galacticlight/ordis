/**
 * Wire types and a streaming accumulator for OpenAI-compatible `tools` / `tool_calls`.
 * Pure: no I/O, no imports from openaiCompatible.ts (which imports these types).
 */

/** OpenAI-style tool spec sent in the request body. `parameters` is a JSON Schema object. */
export interface OpenAiToolSpec {
  type: 'function'
  function: {
    name: string
    description: string
    parameters: Record<string, unknown>
  }
}

export interface WireToolCall {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}

export type WireMessage =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string | null; tool_calls?: WireToolCall[] }
  | { role: 'tool'; tool_call_id: string; content: string }

/** A completed tool call as parsed from the stream. `args` is set only when the JSON parsed to an object. */
export interface ParsedToolCall {
  id: string
  name: string
  argumentsRaw: string
  args?: Record<string, unknown>
  /** Set when the arguments were not a JSON object; the call must not run. */
  argsError?: string
}

interface Slot {
  id: string
  name: string
  args: string
  order: number
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

/**
 * Merges `delta.tool_calls` fragments into whole calls.
 *
 * Tolerances (ASSUMPTION: unverified against xAI, llama.cpp --jinja and Ollama; covered by unit tests only):
 * - slot key is `index` when numeric, else `id`, else "continue the last slot" for a bare argument fragment;
 * - `name` is set once (first non-empty wins), `id` is set once, `arguments` fragments are concatenated;
 * - `arguments` may arrive as an object (not a string): it is serialised and replaces the buffer;
 * - a repeated numeric `index` carrying a different `id` or `name` starts a new call (Ollama /v1 shape: UNVERIFIED);
 * - the `function` wrapper may be absent (llama.cpp doc sample shows `{name, arguments}` at top level);
 * - a call with no name is dropped and counted in `dropped`.
 */
export class ToolCallAccumulator {
  private slots = new Map<string, Slot>()
  private lastKey: string | null = null
  private counter = 0
  dropped = 0

  push(rawToolCalls: unknown): void {
    if (!Array.isArray(rawToolCalls)) return
    for (const raw of rawToolCalls) {
      const item = asRecord(raw)
      if (!item) continue
      const fn = asRecord(item.function) ?? item
      const id = typeof item.id === 'string' && item.id.length > 0 ? item.id : ''
      const name = typeof fn.name === 'string' ? fn.name : ''
      const slot = this.slotFor(item.index, id, name)
      if (id && !slot.id) slot.id = id
      if (name && !slot.name) slot.name = name
      const args = fn.arguments
      if (typeof args === 'string') slot.args += args
      else if (args !== undefined && args !== null && typeof args === 'object') slot.args = JSON.stringify(args)
    }
  }

  private slotFor(index: unknown, id: string, name: string): Slot {
    let key: string
    if (typeof index === 'number') key = `i:${index}`
    else if (id) key = `id:${id}`
    else if (this.lastKey !== null && !(name && this.slots.get(this.lastKey)?.name)) key = this.lastKey
    else key = `n:${this.counter}`
    let found = this.slots.get(key)
    // Some servers reuse `index` 0 for every call (ASSUMPTION, unverified). A different non-empty `id`
    // or a different `name` on an already-named slot therefore starts a new call instead of merging.
    if (found && ((id && found.id && id !== found.id) || (name && found.name && name !== found.name))) {
      key = `${key}#${this.counter}`
      found = undefined
    }
    this.lastKey = key
    if (found) return found
    const slot: Slot = { id: '', name: '', args: '', order: this.counter }
    this.counter += 1
    this.slots.set(key, slot)
    return slot
  }

  hasCalls(): boolean {
    return [...this.slots.values()].some((slot) => slot.name.length > 0)
  }

  finish(): ParsedToolCall[] {
    const out: ParsedToolCall[] = []
    const ordered = [...this.slots.values()].sort((a, b) => a.order - b.order)
    for (const slot of ordered) {
      if (!slot.name) {
        this.dropped += 1
        continue
      }
      const call: ParsedToolCall = {
        id: slot.id || `call_${slot.order}`,
        name: slot.name,
        argumentsRaw: slot.args
      }
      const text = slot.args.trim()
      if (text === '') {
        call.args = {}
      } else {
        try {
          const parsed = JSON.parse(text) as unknown
          const obj = asRecord(parsed)
          if (obj) call.args = obj
          else call.argsError = 'tool arguments must be a JSON object'
        } catch {
          call.argsError = 'tool arguments were not valid JSON'
        }
      }
      out.push(call)
    }
    return out
  }
}
