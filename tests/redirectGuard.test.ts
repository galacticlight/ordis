import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import {
  LOCAL_REDIRECT_BLOCKED,
  LOCAL_REDIRECT_ERROR,
  isRedirectFailure,
  streamWithFallback,
  type ChainEvent,
  type ChainOptions
} from '@shared/llm/chain'
import { NO_REDIRECT } from '@shared/llm/fetchGuard'
import { health, listModels } from '@shared/llm/provider'
import { streamChatCompletion } from '@shared/llm/openaiCompatible'

// F1: a 3xx from loopback must not be followed, and a local redirect must not fall through to Harbor.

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

interface Hit {
  method: string
  path: string
  body: string
}

async function listen(handler: (req: IncomingMessage, res: ServerResponse, body: string) => void): Promise<{
  port: number
  base: string
  hits: Hit[]
}> {
  const hits: Hit[] = []
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (c: Buffer) => (body += c.toString()))
    req.on('end', () => {
      hits.push({ method: req.method ?? '', path: req.url ?? '', body })
      handler(req, res, body)
    })
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  return { port, base: `http://127.0.0.1:${port}/v1`, hits }
}

function redirectHandler(status: number, location: string) {
  return (_req: IncomingMessage, res: ServerResponse) => {
    res.writeHead(status, { Location: location })
    res.end()
  }
}

function okModels(ids: string[] = ['tiny-local']) {
  return (req: IncomingMessage, res: ServerResponse) => {
    if (req.url?.endsWith('/models')) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ data: ids.map((id) => ({ id })) }))
      return
    }
    res.writeHead(500)
    res.end('unexpected')
  }
}

async function drain(opts: ChainOptions): Promise<ChainEvent[]> {
  const events: ChainEvent[] = []
  for await (const ev of streamWithFallback(opts)) events.push(ev)
  return events
}

function countingFetch(harborHits: string[]): typeof fetch {
  return ((input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (url.includes('api.x.ai')) {
      harborHits.push(url)
      return Promise.reject(new Error('Harbor stub was contacted; this turn should have stayed offline'))
    }
    return globalThis.fetch(input, init)
  }) as typeof fetch
}

const messages = [{ role: 'user' as const, content: 'Operator status, and a private foundry note.' }]

function keyedHarbor(fetchImpl: typeof fetch, localBase: string, localEnabled = true): ChainOptions {
  return {
    local: { enabled: localEnabled, backend: 'llamacpp', baseUrl: localBase, model: '' },
    harbor: { apiBaseUrl: 'https://api.x.ai/v1', apiKey: 'xai-should-not-be-used', model: 'grok-4.6' },
    temperature: 0.5,
    messages,
    fetchImpl
  }
}

function offlineTurn(events: ChainEvent[]): void {
  expect(events).toHaveLength(1)
  const ev = events[0]
  expect(ev).toMatchObject({ type: 'tier', tier: 'offline', provider: { tier: 'offline', loopback: true } })
  // Callers render the canned precept on this event; no model tokens leave the chain.
  expect(events.every((e) => e.type !== 'token')).toBe(true)
}

describe('isRedirectFailure', () => {
  it('detects Node fetch redirect errors (TypeError + unexpected redirect cause)', () => {
    const error = new TypeError('fetch failed')
    error.cause = new Error('unexpected redirect')
    expect(isRedirectFailure(error)).toBe(true)
    expect(isRedirectFailure(new Error('ECONNREFUSED'))).toBe(false)
    expect(isRedirectFailure('nope')).toBe(false)
  })
})

describe('NO_REDIRECT is error mode', () => {
  it("is redirect: 'error'", () => {
    expect(NO_REDIRECT).toEqual({ redirect: 'error' })
  })
})

describe.each([307, 302] as const)('local %s redirect (probe and chat POST)', (status) => {
  it(`probe ${status}: second origin gets zero requests, keyed Harbor is not called, turn goes canned/offline`, async () => {
    const second = await listen((_req, res) => {
      res.writeHead(200)
      res.end('should-not-run')
    })
    const local = await listen(redirectHandler(status, `http://127.0.0.1:${second.port}/v1/models`))
    const harborHits: string[] = []
    const events = await drain(keyedHarbor(countingFetch(harborHits), local.base))
    expect(second.hits).toEqual([])
    expect(harborHits).toEqual([])
    offlineTurn(events)
    const ev = events[0]
    expect(ev.type === 'tier' && ev.skipped).toEqual([
      { tier: 'local', reason: LOCAL_REDIRECT_ERROR },
      { tier: 'harbor', reason: LOCAL_REDIRECT_BLOCKED }
    ])
  })

  it(`chat POST ${status}: probe succeeds, second origin and keyed Harbor get zero, turn goes canned/offline`, async () => {
    const second = await listen((_req, res) => {
      res.writeHead(200)
      res.end('should-not-run')
    })
    const local = await listen((req, res) => {
      if (req.url?.endsWith('/models')) {
        okModels()(req, res)
        return
      }
      redirectHandler(status, `http://127.0.0.1:${second.port}/v1/chat/completions`)(req, res)
    })
    const harborHits: string[] = []
    const events = await drain(keyedHarbor(countingFetch(harborHits), local.base))
    expect(second.hits).toEqual([])
    expect(harborHits).toEqual([])
    expect(second.hits.every((h) => h.body === '')).toBe(true)
    offlineTurn(events)
    const ev = events[0]
    expect(ev.type === 'tier' && ev.skipped.map((s) => s.tier)).toEqual(['local', 'harbor'])
    expect(ev.type === 'tier' && ev.skipped[0]?.reason).toBe(LOCAL_REDIRECT_ERROR)
    expect(ev.type === 'tier' && ev.skipped[1]?.reason).toBe(LOCAL_REDIRECT_BLOCKED)
  })
})

describe.each([307, 302] as const)('Harbor %s redirect is not followed', (status) => {
  it(`Harbor ${status}: Location server receives zero requests and the turn goes offline`, async () => {
    const second = await listen((_req, res) => {
      res.writeHead(200)
      res.end('should-not-run')
    })
    const harbor = await listen(redirectHandler(status, `http://127.0.0.1:${second.port}/v1/chat/completions`))
    const events = await drain({
      local: { enabled: false, backend: 'llamacpp', baseUrl: '', model: '' },
      harbor: { apiBaseUrl: harbor.base, apiKey: 'xai-test', model: 'grok-4.6' },
      temperature: 0.5,
      messages
    })
    expect(second.hits).toEqual([])
    offlineTurn(events)
    const ev = events[0]
    expect(ev.type === 'tier' && ev.skipped.some((s) => s.tier === 'harbor')).toBe(true)
  })
})

describe('listModels and health do not follow redirects', () => {
  it.each([307, 302] as const)('listModels / health %s: second origin gets zero requests', async (status) => {
    const second = await listen((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end('{"data":[]}')
    })
    const first = await listen(redirectHandler(status, `http://127.0.0.1:${second.port}/v1/models`))
    try {
      await listModels(first.base, 'k')
      expect.unreachable('listModels should reject a redirect')
    } catch (error) {
      expect(isRedirectFailure(error)).toBe(true)
    }
    expect(second.hits).toEqual([])
    const result = await health(first.base, 'k')
    expect(result.ok).toBe(false)
    expect(second.hits).toEqual([])
  })
})

describe('streamChatCompletion itself refuses redirects', () => {
  it('307 on the POST does not reach the Location server', async () => {
    const second = await listen((_req, res) => {
      res.writeHead(200)
      res.end('stolen')
    })
    const first = await listen(redirectHandler(307, `http://127.0.0.1:${second.port}/v1/chat/completions`))
    await expect(
      (async () => {
        for await (const _ of streamChatCompletion({
          apiBaseUrl: first.base,
          apiKey: '',
          model: 'tiny-local',
          messages
        })) {
          /* drain */
        }
      })()
    ).rejects.toThrow()
    expect(second.hits).toEqual([])
  })
})
