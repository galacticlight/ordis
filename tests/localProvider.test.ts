import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { HARBOR_UNLINKED, describeProvider, pickLocalModel, streamWithFallback, type ChainEvent, type ChainOptions } from '@shared/llm/chain'
import {
  LOCAL_BACKEND_BASE_URLS,
  isLoopback,
  isLoopbackUrl,
  localSettingsFromEnv,
  normalizeLocalSettings,
  probeLocal,
  resolveLocalBaseUrl
} from '@shared/llm/localEndpoint'
import { LOCAL_PROFILES, thinkingOffBody } from '@shared/llm/localProfiles'
import { chatHeaders } from '@shared/llm/openaiCompatible'
import { health, listModels } from '@shared/llm/provider'
import { DEFAULT_SETTINGS } from '@shared/types'

// G1 fallback chain: local keyless -> Harbor -> offline. Every server here is a 127.0.0.1 mock;
// "Harbor" is pointed at a loopback mock too, so the suite makes no off-machine request.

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

interface Seen {
  method: string
  path: string
  auth: string
  body: string
}

type Handler = (req: IncomingMessage, res: ServerResponse, body: string) => void

async function serve(handler: Handler): Promise<{ base: string; seen: Seen[] }> {
  const seen: Seen[] = []
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (c: Buffer) => (body += c.toString()))
    req.on('end', () => {
      seen.push({ method: req.method ?? '', path: req.url ?? '', auth: String(req.headers.authorization ?? ''), body })
      handler(req, res, body)
    })
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  return { base: `http://127.0.0.1:${port}/v1`, seen }
}

/** A loopback port with nothing listening (server opened then closed). */
async function deadBase(): Promise<string> {
  const server = createServer()
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  await new Promise<void>((resolve) => server.close(() => resolve()))
  return `http://127.0.0.1:${port}/v1`
}

const sse = (content: string): string => `data: {"choices":[{"delta":{"content":${JSON.stringify(content)}}}]}\n\n`

function openAiMock(words: string[], models: string[] = ['tiny-local']): Handler {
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

function options(partial: {
  local?: Partial<ChainOptions['local']>
  harbor?: Partial<ChainOptions['harbor']>
  signal?: AbortSignal
  fetchImpl?: typeof fetch
}): ChainOptions {
  return {
    local: { enabled: true, backend: 'llamacpp', baseUrl: '', model: '', ...partial.local },
    harbor: { apiBaseUrl: '', apiKey: '', model: 'grok-4.6', ...partial.harbor },
    temperature: 0.5,
    messages: [{ role: 'user', content: 'hello' }],
    signal: partial.signal,
    fetchImpl: partial.fetchImpl
  }
}

async function collect(opts: ChainOptions): Promise<{ events: ChainEvent[]; text: string; tier: string; error: unknown }> {
  const events: ChainEvent[] = []
  let error: unknown = null
  try {
    for await (const e of streamWithFallback(opts)) events.push(e)
  } catch (e) {
    error = e
  }
  const text = events.map((e) => (e.type === 'token' ? e.value : '')).join('')
  const tierEvent = events.find((e) => e.type === 'tier')
  return { events, text, tier: tierEvent?.type === 'tier' ? tierEvent.tier : 'none', error }
}

/** fetch that records every URL and refuses anything that is not loopback. */
function recordingFetch(): { fetchImpl: typeof fetch; urls: string[] } {
  const urls: string[] = []
  const fetchImpl = ((input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    urls.push(url)
    if (!isLoopbackUrl(url)) return Promise.reject(new Error(`test refused non-loopback ${url}`))
    return globalThis.fetch(input, init)
  }) as typeof fetch
  return { fetchImpl, urls }
}

describe('fallback chain', () => {
  it('local up: answers from the local model with no Authorization header and never touches Harbor', async () => {
    const local = await serve(openAiMock(['Operator, ', 'local ', 'link.']))
    const harbor = await serve(openAiMock(['harbor']))
    const r = await collect(options({ local: { baseUrl: local.base }, harbor: { apiBaseUrl: harbor.base, apiKey: 'k' } }))
    expect(r.error).toBeNull()
    expect(r.tier).toBe('local')
    expect(r.text).toBe('Operator, local link.')
    expect(harbor.seen).toHaveLength(0)
    expect(local.seen.every((s) => s.auth === '')).toBe(true)
    const chat = local.seen.find((s) => s.path.endsWith('/chat/completions'))!
    expect(JSON.parse(chat.body)).toMatchObject({ model: 'tiny-local', stream: true })
    expect(JSON.parse(chat.body).reasoning_effort).toBeUndefined()
    const ft = r.events.find((e) => e.type === 'firstToken')
    expect(ft && ft.type === 'firstToken' && ft.tier === 'local' && ft.msFromRequest >= 0).toBe(true)
  })

  it('configured local model overrides the listed one (swappable by config)', async () => {
    const local = await serve(openAiMock(['ok'], ['a', 'b']))
    await collect(options({ local: { baseUrl: local.base, model: 'qwen-swap' } }))
    const chat = local.seen.find((s) => s.path.endsWith('/chat/completions'))!
    expect(JSON.parse(chat.body).model).toBe('qwen-swap')
  })

  it('local down, Harbor up: falls back to Harbor with its key', async () => {
    const harbor = await serve(openAiMock(['Harbor ', 'reply.']))
    const r = await collect(options({ local: { baseUrl: await deadBase() }, harbor: { apiBaseUrl: harbor.base, apiKey: 'xai-test' } }))
    expect(r.tier).toBe('harbor')
    expect(r.text).toBe('Harbor reply.')
    expect(harbor.seen[0].auth).toBe('Bearer xai-test')
    const tier = r.events[0]
    expect(tier.type === 'tier' && tier.skipped.map((s) => s.tier)).toEqual(['local'])
  })

  it('local down, Harbor down: ends offline with both skips recorded', async () => {
    const harbor = await serve((_req, res) => {
      res.writeHead(503)
      res.end('down')
    })
    const r = await collect(options({ local: { baseUrl: await deadBase() }, harbor: { apiBaseUrl: harbor.base, apiKey: 'k' } }))
    expect(r.error).toBeNull()
    expect(r.tier).toBe('offline')
    expect(r.text).toBe('')
    const tier = r.events[0]
    expect(tier.type === 'tier' && tier.skipped.map((s) => s.tier)).toEqual(['local', 'harbor'])
    expect(tier.type === 'tier' && tier.skipped[1].reason).toMatch(/503/)
  })

  it('local down, Harbor unlinked: offline with no request off loopback', async () => {
    const rec = recordingFetch()
    const r = await collect(
      options({ local: { baseUrl: await deadBase() }, harbor: { apiBaseUrl: 'https://api.x.ai/v1', apiKey: '' }, fetchImpl: rec.fetchImpl })
    )
    expect(r.tier).toBe('offline')
    expect(rec.urls.every(isLoopbackUrl)).toBe(true)
    const tier = r.events[0]
    expect(tier.type === 'tier' && tier.skipped[1]).toEqual({ tier: 'harbor', reason: HARBOR_UNLINKED })
  })

  it('local up, Harbor unlinked: the network-off case still gets a model reply', async () => {
    const local = await serve(openAiMock(['Offline ', 'but thinking.']))
    const rec = recordingFetch()
    const r = await collect(options({ local: { baseUrl: local.base }, fetchImpl: rec.fetchImpl }))
    expect(r.tier).toBe('local')
    expect(r.text).toBe('Offline but thinking.')
    expect(rec.urls.every(isLoopbackUrl)).toBe(true)
  })

  it('local chat errors before any token: falls through to Harbor', async () => {
    const local = await serve((req, res) => {
      if (req.url?.endsWith('/models')) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end('{"data":[{"id":"m"}]}')
        return
      }
      res.writeHead(500)
      res.end('model load failed')
    })
    const harbor = await serve(openAiMock(['H']))
    const r = await collect(options({ local: { baseUrl: local.base }, harbor: { apiBaseUrl: harbor.base, apiKey: 'k' } }))
    expect(r.tier).toBe('harbor')
  })

  it('local silent past its first-token budget: aborts and falls back fast', async () => {
    const local = await serve((req, res) => {
      if (req.url?.endsWith('/models')) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end('{"data":[{"id":"m"}]}')
        return
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' }) // never sends a token
    })
    const harbor = await serve(openAiMock(['late but here']))
    const started = Date.now()
    const r = await collect(
      options({ local: { baseUrl: local.base, firstTokenTimeoutMs: 80 }, harbor: { apiBaseUrl: harbor.base, apiKey: 'k' } })
    )
    expect(r.tier).toBe('harbor')
    expect(Date.now() - started).toBeLessThan(2000)
    const tier = r.events[0]
    expect(tier.type === 'tier' && tier.skipped[0].reason).toMatch(/no first token within 80 ms/)
  })

  it('hung local probe times out quickly', async () => {
    const local = await serve(() => undefined) // accepts, never answers
    const started = Date.now()
    const r = await collect(options({ local: { baseUrl: local.base, probeTimeoutMs: 60 } }))
    expect(r.tier).toBe('offline')
    expect(Date.now() - started).toBeLessThan(2000)
    const tier = r.events[0]
    expect(tier.type === 'tier' && tier.skipped[0].reason).toBe('local probe timed out')
  })

  it('local disabled: never probed', async () => {
    const local = await serve(openAiMock(['x']))
    const r = await collect(options({ local: { enabled: false, baseUrl: local.base } }))
    expect(r.tier).toBe('offline')
    expect(local.seen).toHaveLength(0)
  })

  it('non-loopback local URL is refused without any request', async () => {
    const rec = recordingFetch()
    const r = await collect(options({ local: { baseUrl: 'http://192.168.1.20:8080/v1' }, fetchImpl: rec.fetchImpl }))
    expect(r.tier).toBe('offline')
    expect(rec.urls).toHaveLength(0)
    const tier = r.events[0]
    expect(tier.type === 'tier' && tier.skipped[0].reason).toMatch(/not loopback/)
  })

  it('failure after text has streamed is rethrown, not silently re-asked of Harbor', async () => {
    const local = await serve((req, res) => {
      if (req.url?.endsWith('/models')) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end('{"data":[{"id":"m"}]}')
        return
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write(sse('Half '))
      res.end('data: {"error":{"message":"kv cache full"}}\n\n')
    })
    const harbor = await serve(openAiMock(['H']))
    const r = await collect(options({ local: { baseUrl: local.base }, harbor: { apiBaseUrl: harbor.base, apiKey: 'k' } }))
    expect(r.text).toBe('Half ')
    expect(String(r.error)).toMatch(/kv cache full/)
    expect(harbor.seen).toHaveLength(0)
  })

  it('operator abort stops the chain instead of falling back', async () => {
    const local = await serve((req, res) => {
      if (req.url?.endsWith('/models')) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end('{"data":[{"id":"m"}]}')
        return
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    })
    const harbor = await serve(openAiMock(['H']))
    const abort = new AbortController()
    setTimeout(() => abort.abort(), 50)
    const r = await collect(
      options({ local: { baseUrl: local.base, firstTokenTimeoutMs: 5000 }, harbor: { apiBaseUrl: harbor.base, apiKey: 'k' }, signal: abort.signal })
    )
    expect(r.error).not.toBeNull()
    expect(harbor.seen).toHaveLength(0)
  })
})

describe('local endpoint config', () => {
  it('defaults: local on, llama.cpp backend, empty URL/model so the server decides', () => {
    expect(DEFAULT_SETTINGS.localEnabled).toBe(true)
    expect(DEFAULT_SETTINGS.localBackend).toBe('llamacpp')
    expect(DEFAULT_SETTINGS.localBaseUrl).toBe('')
    expect(DEFAULT_SETTINGS.localModel).toBe('')
  })

  it('backend defaults are all 127.0.0.1 with documented ports', () => {
    expect(LOCAL_BACKEND_BASE_URLS).toEqual({
      llamacpp: 'http://127.0.0.1:9931/v1',
      mlx: 'http://127.0.0.1:8080/v1',
      ollama: 'http://127.0.0.1:11434/v1'
    })
    expect(resolveLocalBaseUrl('ollama', '')).toBe('http://127.0.0.1:11434/v1')
    expect(resolveLocalBaseUrl('mlx', 'http://localhost:9000/v1/')).toBe('http://127.0.0.1:9000/v1')
  })

  it('loopback check', () => {
    for (const ok of ['http://127.0.0.1:8080/v1', 'http://[::1]:8080/v1']) {
      expect(isLoopbackUrl(ok)).toBe(true)
    }
    expect(isLoopbackUrl('http://localhost:11434/v1')).toBe(true)
    for (const bad of [
      'https://api.x.ai/v1',
      'http://192.168.1.2:8080/v1',
      'http://127.0.0.1.evil.com/v1',
      'http://user:pw@127.0.0.1/v1',
      'file:///etc/passwd',
      'not a url'
    ]) {
      expect(isLoopbackUrl(bad)).toBe(false)
    }
  })

  it('http://localhost:port is rewritten to 127.0.0.1 and used for the local tier; no other names', async () => {
    const local = await serve(openAiMock(['from-loop']))
    const port = new URL(local.base).port
    const urls: string[] = []
    const fetchImpl = ((input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      urls.push(url)
      return globalThis.fetch(input, init)
    }) as typeof fetch
    const r = await collect(
      options({ local: { baseUrl: `http://localhost:${port}/v1` }, fetchImpl })
    )
    expect(r.tier).toBe('local')
    expect(r.text).toBe('from-loop')
    expect(urls.length).toBeGreaterThan(0)
    expect(urls.every((u) => u.startsWith(`http://127.0.0.1:${port}/`))).toBe(true)
    expect(urls.every((u) => !u.includes('localhost'))).toBe(true)
    expect(isLoopbackUrl('http://localhost.evil.com/v1')).toBe(false)
    expect(isLoopbackUrl('http://[::1]:8080/v1')).toBe(true)
  })

  it('probe refuses non-loopback before fetching', async () => {
    let called = false
    const probe = await probeLocal('https://api.x.ai/v1', {
      fetchImpl: (() => {
        called = true
        return Promise.reject(new Error('x'))
      }) as typeof fetch
    })
    expect(probe.ok).toBe(false)
    expect(called).toBe(false)
  })

  it('normalizes persisted values and env overrides', () => {
    const d = normalizeLocalSettings({}, DEFAULT_SETTINGS)
    expect(normalizeLocalSettings({ localBackend: 'bogus', localEnabled: 'yes', localModel: ' m ' }, d)).toEqual({
      ...d,
      localModel: 'm'
    })
    expect(localSettingsFromEnv({ ORDIS_LOCAL: '0' }, d).localEnabled).toBe(false)
    expect(localSettingsFromEnv({}, d).localEnabled).toBe(true)
    expect(
      localSettingsFromEnv({ ORDIS_LOCAL_BACKEND: 'ollama', ORDIS_LOCAL_MODEL: 'qwen3:4b', ORDIS_LOCAL_BASE_URL: 'http://127.0.0.1:1/v1' }, d)
    ).toEqual({
      localEnabled: true,
      localBackend: 'ollama',
      localProfile: 'm1-16gb',
      localModel: 'qwen3:4b',
      localBaseUrl: 'http://127.0.0.1:1/v1'
    })
    expect(localSettingsFromEnv({ ORDIS_LOCAL_PROFILE: 'm5pro-64gb' }, d).localProfile).toBe('m5pro-64gb')
    expect(localSettingsFromEnv({ ORDIS_LOCAL_PROFILE: 'huge' }, d).localProfile).toBe('m1-16gb')
  })

  it('chatHeaders omits Authorization entirely when the key is empty or whitespace', () => {
    for (const key of ['', '  ', '\t\n']) {
      const headers = chatHeaders(key)
      expect(headers).toEqual({ 'Content-Type': 'application/json' })
      expect(Object.hasOwn(headers, 'Authorization')).toBe(false)
      expect(JSON.stringify(headers)).not.toMatch(/Bearer/)
    }
    expect(chatHeaders('k')).toEqual({ 'Content-Type': 'application/json', Authorization: 'Bearer k' })
  })
})

describe('local model profiles (G13)', () => {
  it('16 GB M1 is the default profile; the 64 GB profile is an untuned placeholder', () => {
    expect(DEFAULT_SETTINGS.localProfile).toBe('m1-16gb')
    expect(LOCAL_PROFILES['m1-16gb'].models).toEqual({
      llamacpp: 'ggml-org/Qwen3.5-4B-GGUF',
      mlx: 'mlx-community/Qwen3.5-4B-MLX-4bit',
      ollama: 'qwen3.5:4b'
    })
    expect(LOCAL_PROFILES['m1-16gb'].maxTokensChat).toBe(512)
    expect(LOCAL_PROFILES['m1-16gb'].maxTokensTool).toBe(2048)
    expect(LOCAL_PROFILES['m5pro-64gb'].maxTokensChat).toBe(512)
    expect(LOCAL_PROFILES['m5pro-64gb'].tuned).toBe(false)
    expect(Object.values(LOCAL_PROFILES['m5pro-64gb'].models).every((m) => m === '')).toBe(true)
  })

  it('model pick: explicit setting > listed profile model > first listed > profile as-is', () => {
    expect(pickLocalModel('mine', 'qwen3.5:4b', ['qwen3.5:4b'])).toBe('mine')
    expect(pickLocalModel('', 'qwen3.5:4b', ['llama3.1:8b', 'qwen3.5:4b'])).toBe('qwen3.5:4b')
    expect(pickLocalModel('', 'qwen3.5:4b', ['gemma4:e4b'])).toBe('gemma4:e4b')
    expect(pickLocalModel('', 'qwen3.5:4b', [])).toBe('qwen3.5:4b')
    expect(pickLocalModel('', '', [])).toBe('')
  })

  it('profile model is chosen when the server lists it, and thinking is turned off per backend', async () => {
    const local = await serve(openAiMock(['ok'], ['other', 'qwen3.5:4b']))
    await collect(options({ local: { baseUrl: local.base, backend: 'ollama', profile: 'm1-16gb' } }))
    const body = JSON.parse(local.seen.find((s) => s.path.endsWith('/chat/completions'))!.body)
    expect(body.model).toBe('qwen3.5:4b')
    expect(body.reasoning_effort).toBe('none')
    expect(thinkingOffBody('llamacpp')).toEqual({ chat_template_kwargs: { enable_thinking: false } })
  })

  it('llama.cpp backend sends chat_template_kwargs and keeps stream/model authoritative', async () => {
    const local = await serve(openAiMock(['ok'], ['whatever.gguf']))
    await collect(options({ local: { baseUrl: local.base, backend: 'llamacpp' } }))
    const body = JSON.parse(local.seen.find((s) => s.path.endsWith('/chat/completions'))!.body)
    expect(body).toMatchObject({ model: 'whatever.gguf', stream: true, chat_template_kwargs: { enable_thinking: false } })
  })
})

describe('isLoopback and provider descriptor (agent/tools seam)', () => {
  it('isLoopback reuses the localEndpoint loopback check', () => {
    expect(isLoopback('http://127.0.0.1:9931/v1')).toBe(true)
    expect(isLoopback('http://localhost:11434/v1')).toBe(true)
    expect(isLoopback('http://[::1]:8080/v1')).toBe(true)
    expect(isLoopback('https://api.x.ai/v1')).toBe(false)
    expect(isLoopback('http://192.168.1.2:8080/v1')).toBe(false)
    expect(isLoopback('http://user:pw@127.0.0.1/v1')).toBe(false)
    expect(isLoopback('http://127.0.0.1.evil.com/v1')).toBe(false)
    expect(isLoopback('file:///etc/passwd')).toBe(false)
    expect(isLoopback('not a url')).toBe(false)
    for (const url of [
      'http://127.0.0.1:8080/v1',
      'https://api.x.ai/v1',
      'http://user:pw@127.0.0.1/v1',
      'not a url'
    ]) {
      expect(isLoopback(url)).toBe(isLoopbackUrl(url))
    }
  })

  it('describeProvider: offline is always loopback; harbor follows its URL; local follows its URL', () => {
    expect(describeProvider('offline')).toEqual({ tier: 'offline', loopback: true })
    expect(describeProvider('offline', 'https://api.x.ai/v1')).toEqual({ tier: 'offline', loopback: true })
    expect(describeProvider('harbor', 'https://api.x.ai/v1')).toEqual({ tier: 'harbor', loopback: false })
    expect(describeProvider('harbor', 'http://127.0.0.1:9999/v1')).toEqual({ tier: 'harbor', loopback: true })
    expect(describeProvider('local', 'http://127.0.0.1:9931/v1')).toEqual({ tier: 'local', loopback: true })
    expect(describeProvider('local', 'https://example.com/v1')).toEqual({ tier: 'local', loopback: false })
  })

  it('chain exposes provider.loopback true on a local win', async () => {
    const local = await serve(openAiMock(['ok']))
    const r = await collect(options({ local: { baseUrl: local.base } }))
    const tier = r.events.find((e) => e.type === 'tier')
    expect(tier).toMatchObject({ type: 'tier', tier: 'local', provider: { tier: 'local', loopback: true } })
  })

  it('chain exposes provider.loopback false when the active tier is Harbor on a non-loopback URL', async () => {
    const rec = recordingFetch()
    // local down; Harbor base is xAI but fetch is stubbed so no off-machine call is made
    const harborFetch: typeof fetch = ((input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url.includes('api.x.ai')) {
        const body = 'data: {"choices":[{"delta":{"content":"cloud"}}]}\n\ndata: [DONE]\n\n'
        return Promise.resolve(
          new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
        )
      }
      return rec.fetchImpl(input, init)
    }) as typeof fetch
    const r = await collect(
      options({
        local: { baseUrl: await deadBase() },
        harbor: { apiBaseUrl: 'https://api.x.ai/v1', apiKey: 'k' },
        fetchImpl: harborFetch
      })
    )
    expect(r.tier).toBe('harbor')
    const tier = r.events.find((e) => e.type === 'tier')
    expect(tier).toMatchObject({ type: 'tier', tier: 'harbor', provider: { tier: 'harbor', loopback: false } })
  })

  it('chain exposes provider.loopback true on the offline fallback', async () => {
    const r = await collect(options({ local: { enabled: false } }))
    const tier = r.events.find((e) => e.type === 'tier')
    expect(tier).toMatchObject({ type: 'tier', tier: 'offline', provider: { tier: 'offline', loopback: true } })
  })
})

describe('chatHeaders on /models (listModels and health)', () => {
  it('sends no Authorization header when the key is empty or whitespace', async () => {
    const auths: string[] = []
    const local = await serve((req, res) => {
      auths.push(String(req.headers.authorization ?? ''))
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end('{"data":[{"id":"m"}]}')
    })
    const fetchImpl = globalThis.fetch
    expect(await listModels(local.base, '', fetchImpl)).toEqual(['m'])
    expect(await listModels(local.base, '  ', fetchImpl)).toEqual(['m'])
    const ok = await health(local.base, '', fetchImpl)
    expect(ok.ok).toBe(true)
    expect(auths.every((a) => a === '')).toBe(true)
  })

  it('sends Bearer when a key is stored', async () => {
    let auth = ''
    const local = await serve((req, res) => {
      auth = String(req.headers.authorization ?? '')
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end('{"data":[]}')
    })
    await health(local.base, 'stored-key', globalThis.fetch)
    expect(auth).toBe('Bearer stored-key')
  })
})
