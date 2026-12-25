import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { streamWithFallback, type ChainOptions, type ChainEvent } from '@shared/llm/chain'
import { streamChatEvents } from '@shared/llm/openaiCompatible'
import { entropyFromTopLogprobs, parseSseTokenEntropies, VIZ_TOP_LOGPROBS, type TokenEntropy } from '@shared/llm/tokenEntropy'
import { supportsTokenLogprobs } from '@shared/llm/localEndpoint'

const FIXTURE = JSON.parse(readFileSync(join(process.cwd(), 'tests/fixtures/chainRequestBodies.json'), 'utf8')) as {
  local: string
  harbor: string
}

const servers: Server[] = []
afterEach(async () => {
  const open = servers.splice(0)
  await Promise.all(open.map((s) => new Promise<void>((resolve) => { s.closeAllConnections(); s.close(() => resolve()) })))
})

// Logprobs shaped like llama-server b13004 streaming output (box capture, 2026-12-16 PT).
const lp = (token: string, logprob: number, top: number[]) => ({
  id: 1, token, bytes: [], logprob, top_logprobs: top.map((l, i) => ({ id: i, token: 'alt' + i, bytes: [], logprob: l }))
})
const chunk = (content: string, logprobs?: unknown): string =>
  'data: ' + JSON.stringify({ choices: [{ finish_reason: null, index: 0, delta: { content }, ...(logprobs ? { logprobs } : {}) }] }) + '\n\n'

function sseWithLogprobs(req: IncomingMessage, res: ServerResponse): void {
  if (req.url?.endsWith('/models')) {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ data: [{ id: 'tiny-local' }] }))
    return
  }
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  res.write(chunk('', undefined)) // role-only first chunk
  res.write(chunk('Hello', { content: [lp('Hello', -0.03873319551348686, [-0.03873319551348686, -4.158590793609619, -5.32232141494751, -5.337097644805908, -5.5270771980285645])] }))
  res.write(chunk(',', { content: [lp(',', -0.667, [-0.667, -1.5, -3, -4, -5])] }))
  res.write(chunk('!', null))
  res.end('data: [DONE]\n\n')
}

async function serve(): Promise<{ base: string; bodies: string[] }> {
  const bodies: string[] = []
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (c: Buffer) => (body += c.toString()))
    req.on('end', () => {
      if (req.url?.endsWith('/chat/completions')) bodies.push(body)
      sseWithLogprobs(req, res)
    })
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { base: 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/v1', bodies }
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
  messages: [{ role: 'system', content: 'sys' }, { role: 'user', content: 'hello' }]
})

const tools = [{ type: 'function' as const, function: { name: 'get_time', description: 't', parameters: { type: 'object', properties: {} } } }]

async function drain(opts: ChainOptions): Promise<ChainEvent[]> {
  const events: ChainEvent[] = []
  for await (const ev of streamWithFallback(opts)) events.push(ev)
  return events
}

describe('viz logprobs opt-in: viz off leaves the request bodies unchanged', () => {
  it('local llama.cpp: omitted and vizEnabled:false equal the fixture byte for byte', async () => {
    for (const viz of [undefined, false]) {
      const s = await serve()
      const seen: TokenEntropy[] = []
      await drain({ ...localPlain, local: { ...localPlain.local, baseUrl: s.base }, vizEnabled: viz, onTokenEntropy: (e) => seen.push(...e) })
      expect(s.bodies).toHaveLength(1)
      expect(s.bodies[0]).toBe(FIXTURE.local)
      expect(Buffer.from(s.bodies[0]).equals(Buffer.from(FIXTURE.local))).toBe(true)
      expect(seen).toHaveLength(0) // callback never fires while viz is off, even if the server sends logprobs
    }
  })

  it('Harbor: vizEnabled:true still matches the Harbor fixture', async () => {
    const s = await serve()
    await drain({ ...harborPlain(s.base), vizEnabled: true })
    expect(s.bodies[0]).toBe(FIXTURE.harbor)
  })
})

describe('viz logprobs opt-in: viz on', () => {
  it('local llama.cpp chat turn appends logprobs:true, top_logprobs:5 and nothing else', async () => {
    const s = await serve()
    await drain({ ...localPlain, local: { ...localPlain.local, baseUrl: s.base }, vizEnabled: true })
    expect(VIZ_TOP_LOGPROBS).toBe(5)
    expect(s.bodies[0]).toBe(FIXTURE.local.replace(/}$/, ',"logprobs":true,"top_logprobs":5}'))
  })

  it('never sends logprobs to Ollama or MLX', async () => {
    for (const backend of ['ollama', 'mlx'] as const) {
      const s = await serve()
      await drain({ ...localPlain, local: { ...localPlain.local, backend, baseUrl: s.base }, vizEnabled: true })
      const body = JSON.parse(s.bodies[0]) as Record<string, unknown>
      expect('logprobs' in body).toBe(false)
      expect('top_logprobs' in body).toBe(false)
    }
    expect(supportsTokenLogprobs('llamacpp')).toBe(true)
    expect(supportsTokenLogprobs('ollama')).toBe(false)
    expect(supportsTokenLogprobs('mlx')).toBe(false)
  })

  it('never sends logprobs on a tool turn (llama-server rejects logprobs + tools + stream)', async () => {
    const s = await serve()
    await drain({
      ...localPlain,
      local: { ...localPlain.local, baseUrl: s.base },
      vizEnabled: true,
      stream: (request) => streamChatEvents({ ...request, tools })
    })
    const body = JSON.parse(s.bodies[0]) as Record<string, unknown>
    expect(body.tools).toBeDefined()
    expect('logprobs' in body).toBe(false)
    expect('top_logprobs' in body).toBe(false)
  })

  it('falls back to Harbor without logprobs when the local server is down', async () => {
    const dead = createServer()
    await new Promise<void>((resolve) => dead.listen(0, '127.0.0.1', resolve))
    const deadBase = 'http://127.0.0.1:' + (dead.address() as { port: number }).port + '/v1'
    await new Promise<void>((resolve) => dead.close(() => resolve()))
    const s = await serve()
    await drain({ ...harborPlain(s.base), local: { enabled: true, backend: 'llamacpp', baseUrl: deadBase, model: '' }, vizEnabled: true })
    const body = JSON.parse(s.bodies[0]) as Record<string, unknown>
    expect(body.model).toBe('grok-4.6')
    expect('logprobs' in body).toBe(false)
  })

  it('reports per-token entropy from the streamed logprobs and leaves the text unchanged', async () => {
    const s = await serve()
    const seen: TokenEntropy[] = []
    const events = await drain({ ...localPlain, local: { ...localPlain.local, baseUrl: s.base }, vizEnabled: true, onTokenEntropy: (e) => seen.push(...e) })
    const text = events.filter((e) => e.type === 'token').map((e) => (e as { value: string }).value).join('')
    expect(text).toBe('Hello,!')
    expect(seen).toHaveLength(2)
    expect(seen[0].k).toBe(5)
    expect(seen[0].bits).toBeCloseTo(0.2434, 3) // top-5 renormalized, box capture of llama-server b13004
    expect(seen[0].topkMass).toBeCloseTo(0.9913, 3)
  })

  it('a throwing viz callback never breaks the reply', async () => {
    const s = await serve()
    const events = await drain({ ...localPlain, local: { ...localPlain.local, baseUrl: s.base }, vizEnabled: true, onTokenEntropy: () => { throw new Error('viz broke') } })
    expect(events.filter((e) => e.type === 'token')).toHaveLength(3)
  })
})

describe('tokenEntropy', () => {
  it('H = 0 for a single certain token and log2(n) for n equal alternatives', () => {
    expect(entropyFromTopLogprobs([{ logprob: 0 }])?.bits).toBeCloseTo(0, 12)
    expect(entropyFromTopLogprobs([{ logprob: Math.log(0.5) }, { logprob: Math.log(0.5) }])?.bits).toBeCloseTo(1, 12)
    const four = [0, 1, 2, 3].map(() => ({ logprob: Math.log(0.25) }))
    expect(entropyFromTopLogprobs(four)?.bits).toBeCloseTo(2, 12)
  })

  it('renormalizes the top-k and reports the covered mass', () => {
    const e = entropyFromTopLogprobs([{ logprob: Math.log(0.4) }, { logprob: Math.log(0.2) }])
    const q = 0.4 / 0.6
    expect(e?.bits).toBeCloseTo(-(q * Math.log2(q) + (1 - q) * Math.log2(1 - q)), 12)
    expect(e?.topkMass).toBeCloseTo(0.6, 12)
    expect(e?.k).toBe(2)
  })

  it('ignores malformed entries and returns null when nothing is usable', () => {
    expect(entropyFromTopLogprobs([])).toBeNull()
    expect(entropyFromTopLogprobs([{ logprob: 'x' }, {}])).toBeNull()
    expect(entropyFromTopLogprobs([{ logprob: 0 }, { logprob: Number.NaN }])?.k).toBe(1)
  })

  it('parses SSE lines and skips everything else', () => {
    const line = chunk('Hello', { content: [lp('Hello', -0.04, [-0.04, -4])] })
    expect(parseSseTokenEntropies(line)).toHaveLength(1)
    expect(parseSseTokenEntropies(chunk('Hello'))).toEqual([])
    expect(parseSseTokenEntropies(chunk('Hello', null))).toEqual([])
    expect(parseSseTokenEntropies('data: [DONE]')).toEqual([])
    expect(parseSseTokenEntropies('data: {not json')).toEqual([])
    expect(parseSseTokenEntropies(': comment')).toEqual([])
  })
})
