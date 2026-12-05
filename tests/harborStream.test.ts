import { createServer, type Server } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { LlmError, parseSseError, streamChatCompletion } from '@shared/llm/openaiCompatible'

// Real HTTP mock of an OpenAI-compatible endpoint: no real key, no external egress (127.0.0.1 only).
let server: Server | null = null

afterEach(async () => {
  const current = server
  server = null
  if (!current) return
  current.closeAllConnections()
  await new Promise<void>((resolve) => current.close(() => resolve()))
})

const delta = (content: string): string => `data: {"choices":[{"delta":{"content":"${content}"}}]}\n\n`

async function run(
  chunks: (string | Buffer)[],
  status = 200
): Promise<{ tokens: string[]; error: unknown; auth: string }> {
  let auth = ''
  server = createServer((req, res) => {
    auth = String(req.headers.authorization ?? '')
    res.writeHead(status, { 'Content-Type': 'text/event-stream' })
    void (async () => {
      for (const chunk of chunks) {
        res.write(chunk)
        await new Promise((r) => setTimeout(r, 3))
      }
      res.end()
    })()
  })
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  const tokens: string[] = []
  let error: unknown = null
  try {
    for await (const token of streamChatCompletion({
      apiBaseUrl: `http://127.0.0.1:${port}/v1/`,
      apiKey: 'mock-key',
      model: 'grok-4.6',
      messages: [{ role: 'user', content: 'hi' }]
    })) {
      tokens.push(token)
    }
  } catch (e) {
    error = e
  }
  return { tokens, error, auth }
}

describe('Harbor stream against a mock server', () => {
  it('sends the bearer key and reassembles tokens split mid-line and mid-utf8', async () => {
    const event = Buffer.from(delta('é'))
    const cut = event.indexOf(0xc3) + 1
    const result = await run([
      event.subarray(0, cut),
      event.subarray(cut),
      Buffer.from('data: {"choices":[{"del'),
      Buffer.from('ta":{"content":"!"}}]}\r\n\r\n'),
      'data: [DONE]\n\n'
    ])
    expect(result.error).toBeNull()
    expect(result.auth).toBe('Bearer mock-key')
    expect(result.tokens.join('')).toBe('é!')
  })

  it('keeps the last event when the stream ends without a newline or [DONE]', async () => {
    const result = await run([delta('A'), delta('B').trim()])
    expect(result.error).toBeNull()
    expect(result.tokens).toEqual(['A', 'B'])
  })

  it('throws on an in-stream error event instead of silently truncating', async () => {
    const result = await run([delta('A'), 'data: {"error":{"message":"overloaded"}}\n\n'])
    expect(result.tokens).toEqual(['A'])
    expect(result.error).toBeInstanceOf(LlmError)
    expect((result.error as Error).message).toContain('overloaded')
  })

  it('throws when a 200 stream carries no text so the caller can fall back offline', async () => {
    const result = await run(['data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n', 'data: [DONE]\n\n'])
    expect(result.tokens).toEqual([])
    expect(result.error).toBeInstanceOf(LlmError)
    expect((result.error as Error).message).toContain('no text')
    const bare = await run([])
    expect(bare.error).toBeInstanceOf(LlmError)
  })

  it('surfaces an HTTP 401 with its status', async () => {
    const result = await run(['{"error":"bad key"}'], 401)
    expect(result.error).toBeInstanceOf(LlmError)
    expect((result.error as LlmError).status).toBe(401)
  })

  it('parseSseError reads string and object errors only', () => {
    expect(parseSseError('data: {"error":"x"}')).toBe('x')
    expect(parseSseError('data: {"error":{"message":"y"}}')).toBe('y')
    expect(parseSseError('data: {"choices":[]}')).toBeNull()
    expect(parseSseError('data: [DONE]')).toBeNull()
    expect(parseSseError(': ping')).toBeNull()
  })
})
