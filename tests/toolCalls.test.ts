import { describe, expect, it } from 'vitest'
import { ToolCallAccumulator } from '@shared/llm/toolCalls'
import { chatCompletionsBody, parseSseChunk, parseSseLine } from '@shared/llm/openaiCompatible'

describe('ToolCallAccumulator', () => {
  it('merges streamed argument fragments by index', () => {
    const acc = new ToolCallAccumulator()
    acc.push([{ index: 0, id: 'call_a', type: 'function', function: { name: 'list_timers', arguments: '' } }])
    acc.push([{ index: 0, function: { arguments: '{"kind"' } }])
    acc.push([{ index: 0, function: { arguments: ':"timer"}' } }])
    const calls = acc.finish()
    expect(calls).toEqual([
      { id: 'call_a', name: 'list_timers', argumentsRaw: '{"kind":"timer"}', args: { kind: 'timer' } }
    ])
  })

  it('keeps parallel calls separate and ordered', () => {
    const acc = new ToolCallAccumulator()
    acc.push([{ index: 1, id: 'b', function: { name: 'two', arguments: '{}' } }])
    acc.push([{ index: 0, id: 'a', function: { name: 'one', arguments: '{"x":1}' } }])
    const calls = acc.finish()
    expect(calls.map((c) => c.name)).toEqual(['two', 'one'])
    expect(calls[1].args).toEqual({ x: 1 })
  })

  it('handles missing index and id: new name starts a call, bare fragment continues it', () => {
    const acc = new ToolCallAccumulator()
    acc.push([{ function: { name: 'one', arguments: '{"a"' } }])
    acc.push([{ function: { arguments: ':1}' } }])
    acc.push([{ function: { name: 'two', arguments: '{}' } }])
    const calls = acc.finish()
    expect(calls.map((c) => [c.name, c.args])).toEqual([
      ['one', { a: 1 }],
      ['two', {}]
    ])
    expect(calls[0].id).toBe('call_0')
  })

  it('handles whole calls in one chunk, each reusing index 0 with distinct ids (Ollama-like, synthetic)', () => {
    const acc = new ToolCallAccumulator()
    acc.push([{ index: 0, id: 'call_x1', type: 'function', function: { name: 'list_timers', arguments: '{}' } }])
    acc.push([{ index: 0, id: 'call_x2', type: 'function', function: { name: 'list_reminders', arguments: '{}' } }])
    expect(acc.finish().map((c) => [c.id, c.name, c.args])).toEqual([
      ['call_x1', 'list_timers', {}],
      ['call_x2', 'list_reminders', {}]
    ])
  })

  it('same index, no ids, different names: two calls; repeated same name still merges fragments', () => {
    const acc = new ToolCallAccumulator()
    acc.push([{ index: 0, function: { name: 'a', arguments: '{"k"' } }])
    acc.push([{ index: 0, function: { name: 'a', arguments: ':1}' } }])
    acc.push([{ index: 0, function: { name: 'b', arguments: '{}' } }])
    expect(acc.finish().map((c) => [c.name, c.args])).toEqual([
      ['a', { k: 1 }],
      ['b', {}]
    ])
  })

  it('accepts the unwrapped llama.cpp shape and object arguments', () => {
    const acc = new ToolCallAccumulator()
    acc.push([{ name: 'python', arguments: { code: 'print(1)' } }])
    expect(acc.finish()[0]).toMatchObject({ name: 'python', args: { code: 'print(1)' } })
  })

  it('flags invalid JSON and non-object arguments instead of guessing', () => {
    const bad = new ToolCallAccumulator()
    bad.push([{ index: 0, id: 'x', function: { name: 't', arguments: '{"a":' } }])
    expect(bad.finish()[0].argsError).toMatch(/valid JSON/)
    const arr = new ToolCallAccumulator()
    arr.push([{ index: 0, id: 'y', function: { name: 't', arguments: '[1]' } }])
    expect(arr.finish()[0].argsError).toMatch(/JSON object/)
  })

  it('drops nameless calls and ignores junk input', () => {
    const acc = new ToolCallAccumulator()
    acc.push('nope')
    acc.push([null, 5, { index: 0, function: { arguments: '{}' } }])
    expect(acc.finish()).toEqual([])
    expect(acc.dropped).toBe(1)
  })
})

describe('request body and SSE chunk parsing', () => {
  const base = { apiBaseUrl: 'http://x/v1', apiKey: 'k', model: 'm', messages: [{ role: 'user' as const, content: 'hi' }] }

  it('omits tools unless provided (body unchanged for existing callers)', () => {
    const body = chatCompletionsBody(base)
    expect('tools' in body).toBe(false)
    expect('tool_choice' in body).toBe(false)
    expect(chatCompletionsBody({ ...base, tools: [] }).tools).toBeUndefined()
  })

  it('sends tools; tool_choice only when not the default (Ollama /v1 does not list tool_choice)', () => {
    const tools = [{ type: 'function' as const, function: { name: 't', description: 'd', parameters: { type: 'object' } } }]
    const body = chatCompletionsBody({ ...base, tools })
    expect(body.tools).toEqual(tools)
    expect('tool_choice' in body).toBe(false)
    expect('tool_choice' in chatCompletionsBody({ ...base, tools, toolChoice: 'auto' })).toBe(false)
    expect(chatCompletionsBody({ ...base, tools, toolChoice: 'none' }).tool_choice).toBe('none')
  })

  it('parseSseChunk exposes tool_calls and finish_reason; parseSseLine still ignores them', () => {
    const line =
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"t","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}'
    const chunk = parseSseChunk(line)
    expect(chunk).toMatchObject({ text: null, finishReason: 'tool_calls' })
    expect(Array.isArray((chunk as { toolCalls: unknown }).toolCalls)).toBe(true)
    expect(parseSseLine(line)).toBeNull()
    expect(parseSseChunk('data: [DONE]')).toBe('[DONE]')
    expect(parseSseChunk(': ping')).toBeNull()
  })
})
