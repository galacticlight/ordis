import { describe, expect, it, vi } from 'vitest'
import { runAgentLoop } from '@shared/agent/loop'
import { createToolExecutor } from '@shared/agent/executor'
import { ToolRegistry } from '@shared/agent/registry'
import type { ChatEvent } from '@shared/llm/openaiCompatible'
import type { WireMessage } from '@shared/llm/toolCalls'

const toolCall = (id: string, name: string, args: Record<string, unknown> = {}): ChatEvent => ({
  type: 'tool_calls', finishReason: 'tool_calls', calls: [{ id, name, argumentsRaw: JSON.stringify(args), args }]
})

function scripted(turns: ChatEvent[][]) {
  const seen: { messages: WireMessage[]; toolCount: number }[] = []
  let i = 0
  const stream = (messages: WireMessage[], tools: unknown[]): AsyncIterable<ChatEvent> => {
    seen.push({ messages: [...messages], toolCount: tools.length })
    const turn = turns[Math.min(i++, turns.length - 1)]
    return (async function* () { for (const e of turn) yield e })()
  }
  return { stream, seen }
}

const messages: WireMessage[] = [{ role: 'user', content: 'what timers do I have' }]

describe('runAgentLoop', () => {
  const read = vi.fn(async () => ({ ok: true, content: 'tea in 3 minutes' }))
  const registry = new ToolRegistry().register({ name: 'list_timers', description: 'd', inputSchema: { type: 'object' }, effect: 'read', execute: read })
  const write = vi.fn(async () => ({ ok: true, content: 'done' }))
  registry.register({ name: 'set_timer', description: 'd', inputSchema: { type: 'object' }, effect: 'write', execute: write })
  const executor = createToolExecutor({ registry })
  const tools = registry.openAiTools()

  it('feeds tool results back and returns the final text', async () => {
    const s = scripted([[toolCall('c1', 'list_timers')], [{ type: 'text', text: 'Tea in three.' }]])
    const chunks: string[] = []
    const r = await runAgentLoop({ stream: s.stream, executor, tools, messages, onText: (t) => chunks.push(t) })
    expect(r.stopReason).toBe('final')
    expect(r.text).toBe('Tea in three.')
    expect(r.iterations).toBe(2)
    expect(chunks).toEqual(['Tea in three.'])
    const second = s.seen[1].messages
    expect(second.at(-2)).toMatchObject({ role: 'assistant', content: null, tool_calls: [{ id: 'c1', function: { name: 'list_timers', arguments: '{}' } }] })
    expect(second.at(-1)).toEqual({ role: 'tool', tool_call_id: 'c1', content: 'tea in 3 minutes' })
  })

  it('a write call without a confirmer is denied and the model is told so', async () => {
    const s = scripted([[toolCall('w1', 'set_timer')], [{ type: 'text', text: 'I could not.' }]])
    const r = await runAgentLoop({ stream: s.stream, executor, tools, messages })
    expect(write).not.toHaveBeenCalled()
    expect(r.records[0].decision).toBe('denied-no-confirmer')
    expect(s.seen[1].messages.at(-1)).toMatchObject({ role: 'tool', content: expect.stringContaining('Denied') })
  })

  it('stops after maxIterations with one final tool-less call', async () => {
    const s = scripted([[toolCall('a', 'list_timers')], [toolCall('b', 'list_timers')], [{ type: 'text', text: 'Enough.' }]])
    const r = await runAgentLoop({ stream: s.stream, executor, tools, messages, maxIterations: 2 })
    expect(r.stopReason).toBe('max_iterations')
    expect(r.text).toBe('Enough.')
    expect(s.seen.map((x) => x.toolCount)).toEqual([2, 2, 0])
  })

  it('caps calls per turn without dropping tool messages', async () => {
    const calls = ['a', 'b', 'c'].map((id) => ({ id, name: 'list_timers', argumentsRaw: '{}', args: {} }))
    const s = scripted([[{ type: 'tool_calls', finishReason: 'tool_calls', calls }], [{ type: 'text', text: 'ok' }]])
    const r = await runAgentLoop({ stream: s.stream, executor, tools, messages, maxCallsPerTurn: 2 })
    const toolMsgs = s.seen[1].messages.filter((m) => m.role === 'tool')
    expect(toolMsgs).toHaveLength(3)
    expect(r.records).toHaveLength(2)
    expect(toolMsgs[2]).toMatchObject({ content: expect.stringContaining('too many') })
  })

  it('returns aborted without calling the model when the signal is already aborted', async () => {
    const ac = new AbortController()
    ac.abort()
    const s = scripted([[{ type: 'text', text: 'x' }]])
    const r = await runAgentLoop({ stream: s.stream, executor, tools, messages, signal: ac.signal })
    expect(r.stopReason).toBe('aborted')
    expect(s.seen).toHaveLength(0)
  })
})
