import { describe, expect, it } from 'vitest'
import { chatCompletionsBody, EXTRA_BODY_BLOCKED_KEYS, type StreamChatOptions } from '@shared/llm/openaiCompatible'

// QA PQE-36 L-2: extraBody is spread first and the tools guard only checked options.tools, so
// extraBody {tools:[...]} could put tools and logprobs in the same body, and {logprobs:true} could turn logprobs on.
const base: StreamChatOptions = {
  apiBaseUrl: 'http://127.0.0.1:8080/v1',
  apiKey: '',
  model: 'tiny-local',
  messages: [{ role: 'user', content: 'hi' }]
}
const tool = { type: 'function', function: { name: 'list_timers', parameters: { type: 'object', properties: {} } } } as never

describe('extraBody cannot inject or override guarded keys (QA L-2)', () => {
  it('extraBody {tools} is dropped, so viz logprobs are not combined with smuggled tools', () => {
    const body = chatCompletionsBody({ ...base, topLogprobs: 5, extraBody: { tools: [tool] } })
    expect(body.tools).toBeUndefined()
    expect(body.logprobs).toBe(true)
  })

  it('extraBody {tools, tool_choice} is dropped when no tools are requested', () => {
    const body = chatCompletionsBody({ ...base, extraBody: { tools: [tool], tool_choice: 'required' } })
    expect(body.tools).toBeUndefined()
    expect(body.tool_choice).toBeUndefined()
  })

  it('extraBody cannot override the tools or tool_choice the caller set', () => {
    const body = chatCompletionsBody({ ...base, tools: [tool], toolChoice: 'none', extraBody: { tools: [], tool_choice: 'required' } })
    expect(body.tools).toEqual([tool])
    expect(body.tool_choice).toBe('none')
    expect(body.logprobs).toBeUndefined()
  })

  it('extraBody {logprobs, top_logprobs} cannot turn logprobs on while viz is off', () => {
    const body = chatCompletionsBody({ ...base, extraBody: { logprobs: true, top_logprobs: 20 } })
    expect(body.logprobs).toBeUndefined()
    expect(body.top_logprobs).toBeUndefined()
  })

  it('extraBody cannot override model, stream, messages, or set functions/store/previous_response_id', () => {
    const body = chatCompletionsBody({
      ...base,
      extraBody: { model: 'other', stream: false, messages: [], functions: [{}], function_call: 'auto', store: true, previous_response_id: 'x' }
    })
    expect(body.model).toBe('tiny-local')
    expect(body.stream).toBe(true)
    expect(body.messages).toEqual(base.messages)
    for (const k of ['functions', 'function_call', 'store', 'previous_response_id']) expect(body[k], k).toBeUndefined()
  })

  it('backend switches still pass through extraBody unchanged', () => {
    expect(chatCompletionsBody({ ...base, extraBody: { chat_template_kwargs: { enable_thinking: false } } }).chat_template_kwargs).toEqual({
      enable_thinking: false
    })
    expect(chatCompletionsBody({ ...base, extraBody: { reasoning_effort: 'none' } }).reasoning_effort).toBe('none')
  })

  it('a __proto__ key in extraBody does not pollute the body prototype', () => {
    const extra = JSON.parse('{"__proto__": {"polluted": true}, "reasoning_effort": "none"}') as Record<string, unknown>
    const body = chatCompletionsBody({ ...base, extraBody: extra })
    expect(Object.getPrototypeOf(body)).toBe(Object.prototype)
    expect((body as { polluted?: unknown }).polluted).toBeUndefined()
  })

  it('lists the guarded keys', () => {
    for (const k of ['tools', 'tool_choice', 'logprobs', 'top_logprobs']) expect(EXTRA_BODY_BLOCKED_KEYS).toContain(k)
  })

  it('case variants and padded names of guarded keys are dropped too (QA round 3 I-1)', () => {
    const body = chatCompletionsBody({
      ...base,
      extraBody: { Tools: [tool], TOOLS: [tool], 'tools ': [tool], Tool_Choice: 'required', Logprobs: true, Top_Logprobs: 20, Model: 'other' }
    })
    for (const k of ['Tools', 'TOOLS', 'tools ', 'Tool_Choice', 'Logprobs', 'Top_Logprobs', 'Model']) expect(k in body, k).toBe(false)
    expect(body.tools).toBeUndefined()
    expect(body.model).toBe('tiny-local')
  })
})
