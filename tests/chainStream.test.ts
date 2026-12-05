import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  describeProvider,
  resolveMaxTokens,
  streamWithFallback,
  TOOL_CALL_BAD_ARGS,
  TOOL_CALL_TRUNCATED,
  type ChainStreamRequest,
  type ChainOptions,
  type ChainEvent
} from '@shared/llm/chain'
import { chatHeaders, LlmError, streamChatCompletion } from '@shared/llm/openaiCompatible'
import { DEFAULT_MAX_TOKENS_CHAT, DEFAULT_MAX_TOKENS_TOOL, LOCAL_PROFILES } from '@shared/llm/localProfiles'

// Bodies captured from streamWithFallback on 8f28e31 (no `stream` option) against a 127.0.0.1 mock.
const FIXTURE = JSON.parse(
  readFileSync(join(process.cwd(), 'tests/fixtures/chainRequestBodies.json'), 'utf8')
) as { local: string; harbor: string; sourceCommit: string }

const servers: Server[] = []

afterEach(async () => {
  const open = servers.splice(0)
  await Promise.all(
    open.map(
      (s) =>
        new Promise<void>((resolve) => {
          s.closeAllConnections()
          s.close(() => resolve())
        })
    )
  )
})

type Handler = (req: IncomingMessage, res: ServerResponse, body: string) => void

async function serve(handler: Handler): Promise<{ base: string; bodies: string[] }> {
  const bodies: string[] = []
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (c: Buffer) => (body += c.toString()))
    req.on('end', () => {
      if (req.url?.endsWith('/chat/completions')) bodies.push(body)
      handler(req, res, body)
    })
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  return { base: `http://127.0.0.1:${port}/v1`, bodies }
}

const sse = (content: string): string => `data: {"choices":[{"delta":{"content":${JSON.stringify(content)}}}]}\n\n`

function openAi(words: string[], models: string[] = ['tiny-local']): Handler {
  return (req, res) => {
    if (req.url?.endsWith('/models')) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ data: models.map((id) => ({ id })) }))
      return
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    for (const w of words) res.write(sse(w))
    res.end('data: [DONE]\n\n')
  }
}

async function deadBase(): Promise<string> {
  const server = createServer()
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  await new Promise<void>((resolve) => server.close(() => resolve()))
  return `http://127.0.0.1:${port}/v1`
}

const localPlain: ChainOptions = {
  local: { enabled: true, backend: 'llamacpp', baseUrl: '', model: '' },
  harbor: { apiBaseUrl: '', apiKey: '', model: 'grok-4.6' },
  temperature: 0.5,
  messages: [{ role: 'user', content: 'hello' }]
}

const harborPlain = (base: string): ChainOptions => ({
  local: { enabled: false, backend: 'llamacpp', baseUrl: '', model: '' },
  harbor: { apiBaseUrl: base, apiKey: 'xai-test', model: 'grok-4.6', reasoningEffort: 'low' },
  temperature: 0.85,
  messages: [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'hello' }
  ]
})

async function drain(opts: ChainOptions): Promise<ChainEvent[]> {
  const events: ChainEvent[] = []
  for await (const ev of streamWithFallback(opts)) events.push(ev)
  return events
}

describe('request body is byte-identical to the pre-injection chain (8f28e31 fixture)', () => {
  it('local path: omitted stream, and streamChatCompletion, match the captured body', async () => {
    expect(FIXTURE.sourceCommit).toBe('8f28e317df19bc2873e112b33e282357433acab6')
    const a = await serve(openAi(['ok']))
    await drain({ ...localPlain, local: { ...localPlain.local, baseUrl: a.base } })
    const b = await serve(openAi(['ok']))
    await drain({
      ...localPlain,
      local: { ...localPlain.local, baseUrl: b.base },
      stream: streamChatCompletion
    })
    expect(a.bodies).toHaveLength(1)
    expect(b.bodies).toHaveLength(1)
    expect(a.bodies[0]).toBe(FIXTURE.local)
    expect(b.bodies[0]).toBe(FIXTURE.local)
    expect(Buffer.from(a.bodies[0]).equals(Buffer.from(FIXTURE.local))).toBe(true)
  })

  it('Harbor path: omitted stream, and streamChatCompletion, match the captured body', async () => {
    const a = await serve(openAi(['ok'], ['grok-4.6']))
    await drain(harborPlain(a.base))
    const b = await serve(openAi(['ok'], ['grok-4.6']))
    await drain({ ...harborPlain(b.base), stream: streamChatCompletion })
    expect(a.bodies[0]).toBe(FIXTURE.harbor)
    expect(b.bodies[0]).toBe(FIXTURE.harbor)
  })
})

describe('injected stream function', () => {
  it('is called per attempted tier with baseUrl, model, chatHeaders, and provider descriptor', async () => {
    const local = await serve(openAi(['ok']))
    const calls: ChainStreamRequest[] = []
    async function* stream(request: ChainStreamRequest): AsyncGenerator<{ type: 'text'; text: string }> {
      calls.push(request)
      yield { type: 'text', text: 'from-inject' }
    }
    const events = await drain({
      ...localPlain,
      local: { ...localPlain.local, baseUrl: local.base },
      stream
    })
    expect(calls).toHaveLength(1)
    const req = calls[0]
    expect(req.apiBaseUrl).toBe(local.base)
    expect(req.model).toBe('tiny-local')
    expect(req.headers).toEqual(chatHeaders(''))
    expect(Object.hasOwn(req.headers, 'Authorization')).toBe(false)
    expect(req.provider).toEqual({ tier: 'local', loopback: true })
    expect(req.provider).toEqual(describeProvider('local', local.base))
    expect(req.apiKey).toBe('')
    expect(events.map((e) => e.type)).toEqual(['tier', 'firstToken', 'token'])
    expect(events.some((e) => e.type === 'token' && e.value === 'from-inject')).toBe(true)
    expect(local.bodies).toHaveLength(0) // injected stream did not have to hit the server
  })

  it('falls through to Harbor with Harbor headers and descriptor when the local stream fails first', async () => {
    const calls: ChainStreamRequest[] = []
    async function* stream(request: ChainStreamRequest): AsyncGenerator<{ type: 'text'; text: string }> {
      calls.push(request)
      if (request.provider.tier === 'local') throw new Error('local model unload')
      yield { type: 'text', text: 'harbor-ok' }
    }
    const events = await drain({
      local: { enabled: true, backend: 'llamacpp', baseUrl: (await serve(openAi(['x']))).base, model: '' },
      harbor: { apiBaseUrl: 'https://api.x.ai/v1', apiKey: 'xai-test', model: 'grok-4.6', reasoningEffort: 'low' },
      temperature: 0.5,
      messages: [{ role: 'user', content: 'hello' }],
      stream
    })
    expect(calls.map((c) => c.provider.tier)).toEqual(['local', 'harbor'])
    expect(calls[0].headers).toEqual(chatHeaders(''))
    expect(calls[1].apiBaseUrl).toBe('https://api.x.ai/v1')
    expect(calls[1].model).toBe('grok-4.6')
    expect(calls[1].headers).toEqual(chatHeaders('xai-test'))
    expect(calls[1].provider).toEqual({ tier: 'harbor', loopback: false })
    expect(events.some((e) => e.type === 'token' && e.value === 'harbor-ok')).toBe(true)
    const tier = events.find((e) => e.type === 'tier')
    expect(tier?.type === 'tier' && tier.provider).toEqual({ tier: 'harbor', loopback: false })
    expect(tier?.type === 'tier' && tier.skipped[0]?.tier).toBe('local')
  })

  it('does not call Harbor when no key is stored, even if the local stream fails', async () => {
    const calls: ChainStreamRequest[] = []
    const stream = (request: ChainStreamRequest): AsyncIterable<string> => {
      calls.push(request)
      return {
        [Symbol.asyncIterator]: () => ({
          next: async () => Promise.reject(new Error('local down'))
        })
      }
    }
    const events = await drain({
      ...localPlain,
      local: { ...localPlain.local, baseUrl: (await serve(openAi(['x']))).base },
      harbor: { apiBaseUrl: 'https://api.x.ai/v1', apiKey: '', model: 'grok-4.6' },
      stream
    })
    expect(calls).toHaveLength(1)
    expect(calls[0].provider.tier).toBe('local')
    expect(events[0]).toMatchObject({ type: 'tier', tier: 'offline', provider: { tier: 'offline', loopback: true } })
  })

  it('does not fall back after the injected stream has yielded, and does not fall back on cancel', async () => {
    const calls: string[] = []
    async function* afterText(request: ChainStreamRequest): AsyncGenerator<string> {
      calls.push(`text:${request.provider.tier}`)
      yield 'Half'
      throw new Error('kv cache full')
    }
    const local = await serve(openAi(['x']))
    await expect(
      drain({
        local: { enabled: true, backend: 'llamacpp', baseUrl: local.base, model: '' },
        harbor: { apiBaseUrl: 'https://api.x.ai/v1', apiKey: 'k', model: 'grok-4.6' },
        temperature: 0.5,
        messages: [{ role: 'user', content: 'hello' }],
        stream: afterText
      })
    ).rejects.toThrow(/kv cache full/)
    expect(calls).toEqual(['text:local'])

    calls.length = 0
    const abort = new AbortController()
    async function* hanging(request: ChainStreamRequest): AsyncGenerator<string> {
      calls.push(`hang:${request.provider.tier}`)
      await new Promise((_, reject) => {
        request.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })))
      })
      yield 'never'
    }
    const local2 = await serve(openAi(['x']))
    setTimeout(() => abort.abort(), 40)
    await expect(
      drain({
        local: { enabled: true, backend: 'llamacpp', baseUrl: local2.base, model: '', firstTokenTimeoutMs: 5000 },
        harbor: { apiBaseUrl: 'https://api.x.ai/v1', apiKey: 'k', model: 'grok-4.6' },
        temperature: 0.5,
        messages: [{ role: 'user', content: 'hello' }],
        signal: abort.signal,
        stream: hanging
      })
    ).rejects.toThrow(/aborted/)
    expect(calls).toEqual(['hang:local'])
  })

  it('applies the first-token timeout to the injected stream and then falls back', async () => {
    const calls: string[] = []
    async function* stream(request: ChainStreamRequest): AsyncGenerator<string> {
      calls.push(request.provider.tier)
      if (request.provider.tier === 'local') {
        await new Promise(() => undefined)
      }
      yield 'late-harbor'
    }
    const local = await serve(openAi(['x']))
    const started = Date.now()
    const events = await drain({
      local: { enabled: true, backend: 'llamacpp', baseUrl: local.base, model: '', firstTokenTimeoutMs: 80 },
      harbor: { apiBaseUrl: 'https://api.x.ai/v1', apiKey: 'k', model: 'grok-4.6' },
      temperature: 0.5,
      messages: [{ role: 'user', content: 'hello' }],
      stream
    })
    expect(calls).toEqual(['local', 'harbor'])
    expect(Date.now() - started).toBeLessThan(2000)
    expect(events.some((e) => e.type === 'token' && e.value === 'late-harbor')).toBe(true)
    const tier = events.find((e) => e.type === 'tier')
    expect(tier?.type === 'tier' && tier.skipped[0]?.reason).toMatch(/no first token within 80 ms/)
  })

  it('does not call the injected stream when the local probe fails (still 400 ms class probe, then Harbor/offline)', async () => {
    const calls: ChainStreamRequest[] = []
    async function* stream(request: ChainStreamRequest): AsyncGenerator<string> {
      calls.push(request)
      yield 'should-not-run-for-dead-local'
    }
    const events = await drain({
      local: { enabled: true, backend: 'llamacpp', baseUrl: await deadBase(), model: '', probeTimeoutMs: 60 },
      harbor: { apiBaseUrl: '', apiKey: '', model: 'grok-4.6' },
      temperature: 0.5,
      messages: [{ role: 'user', content: 'hello' }],
      stream
    })
    expect(calls).toHaveLength(0)
    expect(events[0]).toMatchObject({ type: 'tier', tier: 'offline' })
  })

  it('passes streamChatEvents-shaped tool_calls through and counts them as first output (no fallback)', async () => {
    const calls: string[] = []
    async function* stream(request: ChainStreamRequest): AsyncGenerator<unknown> {
      calls.push(request.provider.tier)
      yield { type: 'tool_calls', calls: [{ id: '1', name: 'list_timers', arguments: '{}' }], finishReason: 'tool_calls' }
    }
    const local = await serve(openAi(['x']))
    const events = await drain({
      local: { enabled: true, backend: 'llamacpp', baseUrl: local.base, model: '' },
      harbor: { apiBaseUrl: 'https://api.x.ai/v1', apiKey: 'k', model: 'grok-4.6' },
      temperature: 0.5,
      messages: [{ role: 'user', content: 'hello' }],
      stream
    })
    expect(calls).toEqual(['local'])
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'tier', tier: 'local' }),
        expect.objectContaining({
          type: 'tool_calls',
          calls: [{ id: '1', name: 'list_timers', arguments: '{}' }],
          finishReason: 'tool_calls'
        })
      ])
    )
  })
})

describe('max_tokens caps', () => {
  it('profile defaults are 512 chat and 2048 tool on both profiles', () => {
    expect(LOCAL_PROFILES['m1-16gb'].maxTokensChat).toBe(DEFAULT_MAX_TOKENS_CHAT)
    expect(LOCAL_PROFILES['m1-16gb'].maxTokensTool).toBe(DEFAULT_MAX_TOKENS_TOOL)
    expect(LOCAL_PROFILES['m5pro-64gb'].maxTokensChat).toBe(512)
    expect(LOCAL_PROFILES['m5pro-64gb'].maxTokensTool).toBe(2048)
    const chatOpts: ChainOptions = { ...localPlain, local: { ...localPlain.local, baseUrl: 'http://127.0.0.1:1/v1' } }
    expect(resolveMaxTokens(chatOpts)).toBe(512)
    expect(resolveMaxTokens({ ...chatOpts, stream: streamChatCompletion })).toBe(512)
  })

  it('local chat POST sends max_tokens 512', async () => {
    const server = await serve(openAi(['ok']))
    await drain({ ...localPlain, local: { ...localPlain.local, baseUrl: server.base } })
    expect(JSON.parse(server.bodies[0]).max_tokens).toBe(512)
  })

  it('Harbor chat POST sends max_tokens 512', async () => {
    const server = await serve(openAi(['ok'], ['grok-4.6']))
    await drain(harborPlain(server.base))
    expect(JSON.parse(server.bodies[0]).max_tokens).toBe(512)
  })

  it('an injected tools stream gets the 2048 tool cap (caller can override on the request)', async () => {
    const seen: number[] = []
    const server = await serve(openAi(['ok']))
    async function* toolsStream(request: ChainStreamRequest): AsyncGenerator<{ type: 'text'; text: string }> {
      seen.push(request.maxTokens ?? -1)
      yield { type: 'text', text: 'ok' }
    }
    await drain({
      ...localPlain,
      local: { ...localPlain.local, baseUrl: server.base },
      stream: toolsStream
    })
    expect(seen).toEqual([2048])
    expect(resolveMaxTokens({ ...localPlain, stream: toolsStream })).toBe(2048)
    expect(resolveMaxTokens({ ...localPlain, stream: toolsStream, maxTokens: 128 })).toBe(128)
  })
})

describe('truncated or unparseable tool_calls', () => {
  it('finishReason=length becomes a fault, does not fall back to Harbor after output started', async () => {
    const calls: string[] = []
    async function* stream(request: ChainStreamRequest): AsyncGenerator<unknown> {
      calls.push(request.provider.tier)
      yield {
        type: 'tool_calls',
        calls: [{ id: '1', name: 'stub_set_timer', argumentsRaw: '{"minutes":5}', args: { minutes: 5 } }],
        finishReason: 'length'
      }
    }
    const local = await serve(openAi(['x']))
    await expect(
      drain({
        local: { enabled: true, backend: 'llamacpp', baseUrl: local.base, model: '' },
        harbor: { apiBaseUrl: 'https://api.x.ai/v1', apiKey: 'k', model: 'grok-4.6' },
        temperature: 0.5,
        messages: [{ role: 'user', content: 'hello' }],
        stream
      })
    ).rejects.toSatisfy((error: unknown) => error instanceof LlmError && error.message === TOOL_CALL_TRUNCATED)
    expect(calls).toEqual(['local'])
  })

  it('unparseable tool argument JSON becomes a fault, not a call', async () => {
    async function* stream(): AsyncGenerator<unknown> {
      yield {
        type: 'tool_calls',
        calls: [{ id: '1', name: 'stub_set_timer', argumentsRaw: '{"minutes":', argsError: 'tool arguments were not valid JSON' }],
        finishReason: 'tool_calls'
      }
    }
    const local = await serve(openAi(['x']))
    await expect(
      drain({
        ...localPlain,
        local: { ...localPlain.local, baseUrl: local.base },
        stream
      })
    ).rejects.toSatisfy((error: unknown) => error instanceof LlmError && error.message === TOOL_CALL_BAD_ARGS)
  })

  it('plain text truncated by length just ends the reply', async () => {
    async function* stream(): AsyncGenerator<unknown> {
      yield { type: 'text', text: 'Status is nominal.' }
    }
    const local = await serve(openAi(['x']))
    const events = await drain({
      ...localPlain,
      local: { ...localPlain.local, baseUrl: local.base },
      stream
    })
    expect(events.some((e) => e.type === 'token' && e.value === 'Status is nominal.')).toBe(true)
    expect(events.some((e) => e.type === 'tier' && e.tier === 'local')).toBe(true)
  })
})
