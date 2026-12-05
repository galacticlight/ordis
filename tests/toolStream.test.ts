import { createServer, type Server } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { LlmError, streamChatEvents, type ChatEvent } from '@shared/llm/openaiCompatible'

// Real HTTP mock of an OpenAI-compatible endpoint on 127.0.0.1: no real key, no external egress.
let server: Server | null = null
afterEach(async () => {
  const current = server
  server = null
  if (!current) return
  current.closeAllConnections()
  await new Promise<void>((resolve) => current.close(() => resolve()))
})

async function run(chunks: string[]): Promise<{ events: ChatEvent[]; error: unknown; body: Record<string, unknown> }> {
  let body: Record<string, unknown> = {}
  server = createServer((req, res) => {
    let raw = ''
    req.on('data', (d) => (raw += d))
    req.on('end', () => {
      body = JSON.parse(raw) as Record<string, unknown>
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      void (async () => {
        for (const c of chunks) {
          res.write(c)
          await new Promise((r) => setTimeout(r, 3))
        }
        res.end()
      })()
    })
  })
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  const events: ChatEvent[] = []
  let error: unknown = null
  try {
    for await (const e of streamChatEvents({
      apiBaseUrl: `http://127.0.0.1:${port}/v1`,
      apiKey: 'test',
      model: 'm',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ type: 'function', function: { name: 'list_timers', description: 'd', parameters: { type: 'object' } } }]
    })) {
      events.push(e)
    }
  } catch (e) {
    error = e
  }
  return { events, error, body }
}

const sse = (delta: unknown, finish: string | null = null): string =>
  `data: ${JSON.stringify({ choices: [{ delta, finish_reason: finish }] })}\n\n`

describe('streamChatEvents', () => {
  it('sends tools and merges streamed tool_call deltas into one event', async () => {
    const { events, error, body } = await run([
      sse({ tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'list_timers', arguments: '' } }] }),
      sse({ tool_calls: [{ index: 0, function: { arguments: '{"kind":' } }] }),
      sse({ tool_calls: [{ index: 0, function: { arguments: '"timer"}' } }] }, 'tool_calls'),
      'data: [DONE]\n\n'
    ])
    expect(error).toBeNull()
    expect(Array.isArray(body.tools)).toBe(true)
    expect('tool_choice' in body).toBe(false)
    expect(events).toEqual([
      {
        type: 'tool_calls',
        finishReason: 'tool_calls',
        calls: [{ id: 'c1', name: 'list_timers', argumentsRaw: '{"kind":"timer"}', args: { kind: 'timer' } }]
      }
    ])
  })

  it('yields text then tool_calls when both appear', async () => {
    const { events } = await run([
      sse({ content: 'One moment, ' }),
      sse({ content: 'Operator.' }),
      sse({ tool_calls: [{ index: 0, id: 'c', function: { name: 'list_timers', arguments: '{}' } }] }, 'tool_calls'),
      'data: [DONE]\n\n'
    ])
    expect(events.map((e) => e.type)).toEqual(['text', 'text', 'tool_calls'])
  })

  it('plain text replies behave like before', async () => {
    const { events, error } = await run([sse({ content: 'Hello' }), sse({}, 'stop'), 'data: [DONE]\n\n'])
    expect(error).toBeNull()
    expect(events).toEqual([{ type: 'text', text: 'Hello' }])
  })

  it('keeps a tool call in a final event with no trailing newline or [DONE]', async () => {
    const tail = `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c', function: { name: 't', arguments: '{}' } }] } }] })}`
    const { events, error } = await run([tail])
    expect(error).toBeNull()
    expect(events[0]).toMatchObject({ type: 'tool_calls' })
  })

  it('fails on an empty reply and on in-stream errors', async () => {
    const empty = await run(['data: [DONE]\n\n'])
    expect(empty.error).toBeInstanceOf(LlmError)
    const failed = await run(['data: {"error":{"message":"boom"}}\n\n'])
    expect(String((failed.error as Error).message)).toContain('boom')
  })
})
