import { createServer, type IncomingHttpHeaders, type Server } from 'node:http'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ToolRegistry } from '@shared/agent/registry'
import { buildToolRegistry } from '@shared/agent/toolset'
import { runAgentTurn } from '@shared/agent/turn'
import type { ProviderDescriptor, ChainOptions } from '@shared/llm/chain'
import type { HabitatTask } from '@shared/habitat/tasks'
import type { ToolDefinition } from '@shared/agent/types'

// Real HTTP mock of an OpenAI-compatible endpoint on 127.0.0.1. No real key, no external egress.
let server: Server | null = null
afterEach(async () => {
  const current = server
  server = null
  if (!current) return
  current.closeAllConnections()
  await new Promise<void>((resolve) => current.close(() => resolve()))
})

interface Seen { body: Record<string, unknown>; headers: IncomingHttpHeaders }
const sse = (delta: unknown, finish: string | null = null): string =>
  `data: ${JSON.stringify({ choices: [{ delta, finish_reason: finish }] })}\n\n`
const toolCallReply = (id: string, name: string, args = '{}'): string[] => [
  sse({ tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: '' } }] }),
  sse({ tool_calls: [{ index: 0, function: { arguments: args } }] }, 'tool_calls'),
  'data: [DONE]\n\n'
]
const textReply = (text: string): string[] => [sse({ content: text }), sse({}, 'stop'), 'data: [DONE]\n\n']

async function start(replies: string[][]): Promise<{ baseUrl: string; seen: Seen[] }> {
  const seen: Seen[] = []
  server = createServer((req, res) => {
    let raw = ''
    req.on('data', (d) => (raw += d))
    req.on('end', () => {
      if (req.url?.endsWith('/models')) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ data: [{ id: 'tiny-local' }, { id: 'm' }] }))
        return
      }
      seen.push({ body: JSON.parse(raw) as Record<string, unknown>, headers: req.headers })
      const chunks = replies[Math.min(seen.length - 1, replies.length - 1)]
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      void (async () => {
        for (const c of chunks) { res.write(c); await new Promise((r) => setTimeout(r, 2)) }
        res.end()
      })()
    })
  })
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
  return { baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`, seen }
}

const NOW = Date.UTC(2026, 11, 5, 18, 0, 0)
const tasks: HabitatTask[] = [{ id: 'b', kind: 'timer', dueAt: NOW + 3 * 60_000, prompt: 'tea', createdAt: NOW }]
const messages = [{ role: 'user' as const, content: 'what timers do I have' }]

type Chain = Omit<ChainOptions, 'messages' | 'stream'>
/** Local tier = the mock (loopback, keyless); Harbor = no key, so the chain never tries it. */
const localChain = (baseUrl: string): Chain => ({
  local: { enabled: true, backend: 'llamacpp', baseUrl, model: '' },
  harbor: { apiBaseUrl: 'https://api.x.ai/v1', apiKey: '', model: 'grok-4.6' },
  temperature: 0.5
})
/** Harbor tier = the mock with a key; local disabled. */
const harborChain = (baseUrl: string, apiKey = 'sk-test'): Chain => ({
  local: { enabled: false, backend: 'llamacpp', baseUrl: '', model: '' },
  harbor: { apiBaseUrl: baseUrl, apiKey, model: 'm' },
  temperature: 0.5
})
const registryFor = (extra: ToolDefinition[] = []) => (provider: ProviderDescriptor): ToolRegistry =>
  buildToolRegistry({ snapshot: () => tasks, now: () => NOW, provider, fileTools: extra })

const noop = (): void => undefined

describe('runAgentTurn through the G1 chain against a mock OpenAI-compatible server', () => {
  it('sends tools, runs list_timers, feeds the result back, shows "tool run: X", returns the answer', async () => {
    const { baseUrl, seen } = await start([toolCallReply('c1', 'list_timers'), textReply('Tea in three minutes.')])
    const status: string[] = []
    const text: string[] = []
    const tiers: string[] = []
    const result = await runAgentTurn({
      chain: localChain(baseUrl), messages, buildRegistry: registryFor(),
      onText: (t) => text.push(t), onToolStatus: (l) => status.push(l),
      onChainEvent: (e) => { if (e.type === 'tier') tiers.push(e.tier) }
    })
    expect(result.stopReason).toBe('final')
    expect(result.tier).toBe('local')
    expect(tiers).toEqual(['local']) // one tier event for the turn, not one per round
    expect(status).toEqual(['tool run: list_timers'])
    expect(text.join('')).toBe('Tea in three minutes.')
    expect(seen).toHaveLength(2)
    expect((seen[0].body.tools as { function: { name: string } }[]).map((t) => t.function.name)).toEqual(['list_timers', 'list_reminders'])
    expect('tool_choice' in seen[0].body).toBe(false)
    expect(seen[0].headers.authorization).toBeUndefined() // keyless local: no `Bearer ` header (shared chatHeaders)
    expect(seen[0].body.chat_template_kwargs).toEqual({ enable_thinking: false }) // G1 extraBody arrives via the chain request
    const second = seen[1].body.messages as { role: string; content: string | null; tool_call_id?: string }[]
    expect(second.at(-1)).toMatchObject({ role: 'tool', tool_call_id: 'c1' })
    expect(second.at(-1)!.content).toContain('tea: in 3 minutes')
  })

  it('the JSON body carries only named fields: headers and provider from the chain request are not in it', async () => {
    const { baseUrl, seen } = await start([toolCallReply('c1', 'list_timers'), textReply('ok')])
    await runAgentTurn({ chain: localChain(baseUrl), messages, buildRegistry: registryFor(), onText: noop })
    for (const request of seen) {
      expect(Object.keys(request.body).sort()).toEqual(
        ['chat_template_kwargs', 'max_tokens', 'messages', 'model', 'stream', 'temperature', ...(request.body.tools ? ['tools'] : [])].sort()
      )
    }
    expect(seen[0].body.tools).toBeDefined()
  })

  it('sends Authorization when a key is set (Harbor tier)', async () => {
    const { baseUrl, seen } = await start([textReply('hi')])
    const result = await runAgentTurn({ chain: harborChain(baseUrl), messages, buildRegistry: registryFor(), onText: noop })
    expect(result.tier).toBe('harbor')
    expect(seen[0].headers.authorization).toBe('Bearer sk-test')
  })

  it('keeps words apart across model rounds', async () => {
    const { baseUrl } = await start([
      [sse({ content: 'Checking.' }), ...toolCallReply('c1', 'list_timers')],
      textReply('Tea in three.')
    ])
    const text: string[] = []
    await runAgentTurn({ chain: localChain(baseUrl), messages, buildRegistry: registryFor(), onText: (t) => text.push(t) })
    expect(text.join('')).toBe('Checking. Tea in three.')
  })

  it('no provider answers: tier is offline, nothing is emitted, no tool runs (caller renders the canned reply)', async () => {
    const result = await runAgentTurn({
      chain: { ...localChain('http://127.0.0.1:1/v1'), local: { enabled: true, backend: 'llamacpp', baseUrl: 'http://127.0.0.1:1/v1', model: '', probeTimeoutMs: 200 } },
      messages, buildRegistry: registryFor(), onText: noop
    })
    expect(result.tier).toBe('offline')
    expect(result.text).toBe('')
    expect(result.records).toEqual([])
  })
})

describe('fallback and pinning (chain rules applied to tool turns)', () => {
  /** Mock whose chat endpoint answers `statuses[n]` (200 = use reply n) per chat request. */
  async function flaky(plan: (string[] | number)[]): Promise<{ baseUrl: string; hits: { n: number } }> {
    const hits = { n: 0 }
    server = null
    const srv = createServer((req, res) => {
      let raw = ''
      req.on('data', (d) => (raw += d))
      req.on('end', () => {
        if (req.url?.endsWith('/models')) { res.writeHead(200); res.end(JSON.stringify({ data: [{ id: 'm' }] })); return }
        const step = plan[Math.min(hits.n++, plan.length - 1)]
        if (typeof step === 'number') { res.writeHead(step); res.end('boom'); return }
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        for (const c of step) res.write(c)
        res.end()
      })
    })
    extra.push(srv)
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve))
    return { baseUrl: `http://127.0.0.1:${(srv.address() as { port: number }).port}/v1`, hits }
  }
  const extra: Server[] = []
  afterEach(async () => {
    await Promise.all(extra.splice(0).map((s) => new Promise<void>((resolve) => { s.closeAllConnections(); s.close(() => resolve()) })))
  })

  it('failure before any output on local falls through to Harbor (one chain, no second fallback layer)', async () => {
    const bad = await flaky([500])
    const good = await start([textReply('from harbor')])
    const text: string[] = []
    const result = await runAgentTurn({
      chain: { ...localChain(bad.baseUrl), harbor: { apiBaseUrl: good.baseUrl, apiKey: 'sk-test', model: 'm' } },
      messages, buildRegistry: registryFor(), onText: (t) => text.push(t)
    })
    expect(result.tier).toBe('harbor')
    expect(text.join('')).toBe('from harbor')
    expect(bad.hits.n).toBe(1) // tried once, not retried by a second layer
    expect(good.seen).toHaveLength(1)
    expect(good.seen[0].headers.authorization).toBe('Bearer sk-test')
  })

  it('both tiers fail before output: offline, with the Harbor fault kept for the caller', async () => {
    const bad = await flaky([500])
    const worse = await flaky([502])
    const result = await runAgentTurn({
      chain: { ...localChain(bad.baseUrl), harbor: { apiBaseUrl: worse.baseUrl, apiKey: 'sk-test', model: 'm' } },
      messages, buildRegistry: registryFor(), onText: noop
    })
    expect(result.tier).toBe('offline')
    expect(result.harborFault).toContain('502')
  })

  it('a tool_calls round counts as output: a later failure does not move the turn to Harbor with tool results', async () => {
    // local: round 1 = tool call, round 2 = HTTP 500. Harbor has a key and is reachable.
    const local = await flaky([toolCallReply('c1', 'list_timers'), 500])
    const harbor = await start([textReply('should never be asked')])
    await expect(
      runAgentTurn({
        chain: { ...localChain(local.baseUrl), harbor: { apiBaseUrl: harbor.baseUrl, apiKey: 'sk-test', model: 'm' } },
        messages, buildRegistry: registryFor(), onText: noop
      })
    ).rejects.toThrow(/lost mid-turn|500/)
    expect(harbor.seen).toHaveLength(0) // tool results never left the pinned tier
  })

  it('round 1 on Harbor pins later rounds to Harbor even if local would be reachable', async () => {
    const local = await flaky([textReply('local should not answer')])
    const harbor = await start([toolCallReply('c1', 'list_timers'), textReply('done')])
    // local is configured but its base URL points at a dead port for round 1; round 2 must not probe/use `local`.
    const result = await runAgentTurn({
      chain: {
        local: { enabled: true, backend: 'llamacpp', baseUrl: 'http://127.0.0.1:1/v1', model: '', probeTimeoutMs: 200 },
        harbor: { apiBaseUrl: harbor.baseUrl, apiKey: 'sk-test', model: 'm' },
        temperature: 0.5
      },
      messages, buildRegistry: registryFor(), onText: noop
    })
    expect(result.tier).toBe('harbor')
    expect(harbor.seen).toHaveLength(2)
    expect(local.hits.n).toBe(0)
  })

  it.each([307, 302])('a %s redirect during a request that carries tool results is not followed (second origin gets 0, no Harbor fallback)', async (status) => {
    const sinkHits = { n: 0 }
    const sink = createServer((_req, res) => {
      sinkHits.n += 1
      res.writeHead(200, { 'Content-Type': 'text/plain' })
      res.end('should never be asked')
    })
    extra.push(sink)
    await new Promise<void>((resolve) => sink.listen(0, '127.0.0.1', resolve))
    const sinkUrl = `http://127.0.0.1:${(sink.address() as { port: number }).port}/v1/chat/completions`

    const localHits = { n: 0, secondHadToolResult: false }
    const local = createServer((req, res) => {
      let raw = ''
      req.on('data', (d) => (raw += d))
      req.on('end', () => {
        if (req.url?.endsWith('/models')) {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ data: [{ id: 'tiny-local' }, { id: 'm' }] }))
          return
        }
        localHits.n += 1
        if (localHits.n === 1) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' })
          for (const c of toolCallReply('c1', 'list_timers')) res.write(c)
          res.end()
          return
        }
        localHits.secondHadToolResult = raw.includes('"role":"tool"') && raw.includes('tea: in 3 minutes')
        res.writeHead(status, { Location: sinkUrl })
        res.end()
      })
    })
    extra.push(local)
    await new Promise<void>((resolve) => local.listen(0, '127.0.0.1', resolve))
    const localBase = `http://127.0.0.1:${(local.address() as { port: number }).port}/v1`
    const harbor = await start([textReply('should never be asked')])

    await expect(
      runAgentTurn({
        chain: { ...localChain(localBase), harbor: { apiBaseUrl: harbor.baseUrl, apiKey: 'sk-test', model: 'm' } },
        messages, buildRegistry: registryFor(), onText: noop
      })
    ).rejects.toThrow()
    expect(localHits.secondHadToolResult).toBe(true)
    expect(sinkHits.n).toBe(0)
    expect(harbor.seen).toHaveLength(0)
  })

  it('cancel before the turn starts: stopReason aborted, no provider request', async () => {
    const { baseUrl, seen } = await start([textReply('never')])
    const controller = new AbortController()
    controller.abort()
    const result = await runAgentTurn({ chain: { ...localChain(baseUrl), signal: controller.signal }, messages, buildRegistry: registryFor(), onText: noop })
    expect(result.stopReason).toBe('aborted')
    expect(seen).toHaveLength(0)
  })
})

describe('file tools are offered per attempted provider', () => {
  const fileTool = (): ToolDefinition => ({
    name: 'list_dir', description: 'Test list_dir.', effect: 'read', inputSchema: { type: 'object' },
    execute: async () => ({ ok: true, content: 'x' })
  })
  const names = (body: Record<string, unknown>): string[] => (body.tools as { function: { name: string } }[]).map((t) => t.function.name)

  it('local (loopback) request includes file tools', async () => {
    const { baseUrl, seen } = await start([textReply('hi')])
    await runAgentTurn({ chain: localChain(baseUrl), messages, buildRegistry: registryFor([fileTool()]), onText: noop })
    expect(names(seen[0].body)).toContain('list_dir')
  })

  it('Harbor (non-loopback) request does not include file tools, and a file tool call from Harbor is unknown', async () => {
    const bodies: Record<string, unknown>[] = []
    let n = 0
    const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
      const chunks = n++ === 0 ? toolCallReply('c1', 'list_dir', '{}') : textReply('ok')
      return new Response(new ReadableStream({ start(c) { for (const x of chunks) c.enqueue(new TextEncoder().encode(x)); c.close() } }), { status: 200 })
    }) as typeof fetch
    const result = await runAgentTurn({
      chain: {
        local: { enabled: false, backend: 'llamacpp', baseUrl: '', model: '' },
        harbor: { apiBaseUrl: 'https://api.x.ai/v1', apiKey: 'sk-test', model: 'grok-4.6' },
        temperature: 0.5, fetchImpl
      },
      messages, buildRegistry: registryFor([fileTool()]), onText: noop
    })
    expect(names(bodies[0])).not.toContain('list_dir')
    expect(result.records[0]).toMatchObject({ name: 'list_dir', decision: 'denied-unknown-tool' })
  })
})

describe('gate integrity through the full turn (stub write tool, real HTTP, chain)', () => {
  function withStub(): { buildRegistry: () => ToolRegistry; counter: { n: number } } {
    const counter = { n: 0 }
    const stub: ToolDefinition = {
      name: 'stub_set_timer', description: 'Test-only write tool.', effect: 'write',
      inputSchema: { type: 'object', properties: { minutes: { type: 'integer' } }, required: ['minutes'] },
      describeCall: (a) => `Set a timer for ${String(a.minutes)} minutes`,
      execute: async () => { counter.n += 1; return { ok: true, content: 'timer set' } }
    }
    const registry = new ToolRegistry().register(stub)
    return { buildRegistry: () => registry, counter }
  }
  const reply = (): string[][] => [toolCallReply('w1', 'stub_set_timer', '{"minutes":5}'), textReply('done')]

  it('no confirmer: denied, side effect never happens', async () => {
    const { baseUrl } = await start(reply())
    const { buildRegistry, counter } = withStub()
    const r = await runAgentTurn({ chain: localChain(baseUrl), messages, buildRegistry, onText: noop })
    expect(counter.n).toBe(0)
    expect(r.records.map((x) => x.decision)).toEqual(['denied-no-confirmer'])
  })

  it('confirmer says no: denied; says exactly true: runs once with the tool-built summary', async () => {
    const no = withStub()
    const s1 = await start(reply())
    await runAgentTurn({ chain: localChain(s1.baseUrl), messages, buildRegistry: no.buildRegistry, confirm: vi.fn(async () => false), onText: noop })
    expect(no.counter.n).toBe(0)

    server!.closeAllConnections(); await new Promise<void>((resolve) => server!.close(() => resolve()))
    const yes = withStub()
    const s2 = await start(reply())
    const confirmYes = vi.fn(async () => true)
    const r = await runAgentTurn({ chain: localChain(s2.baseUrl), messages, buildRegistry: yes.buildRegistry, confirm: confirmYes, onText: noop })
    expect(yes.counter.n).toBe(1)
    expect(confirmYes).toHaveBeenCalledWith(expect.objectContaining({ toolName: 'stub_set_timer', summary: 'Set a timer for 5 minutes' }))
    expect(r.records[0].decision).toBe('confirmed')
  })

  it('a write tool_call truncated with finish_reason=length never reaches the confirm gate or execute', async () => {
    const truncated: string[][] = [[
      sse({ tool_calls: [{ index: 0, id: 'w1', type: 'function', function: { name: 'stub_set_timer', arguments: '{"minutes":5}' } }] }, 'length'),
      'data: [DONE]\n\n'
    ]]
    const { baseUrl } = await start(truncated)
    const { buildRegistry, counter } = withStub()
    const confirm = vi.fn(async () => true)
    await expect(
      runAgentTurn({ chain: localChain(baseUrl), messages, buildRegistry, confirm, onText: noop })
    ).rejects.toThrow(/truncated \(finish_reason=length\)/)
    expect(confirm).not.toHaveBeenCalled()
    expect(counter.n).toBe(0)
  })

  it('every write run in a turn has decision confirmed (integrity over mixed calls)', async () => {
    const { baseUrl } = await start([toolCallReply('r1', 'list_timers'), textReply('ok')])
    const r = await runAgentTurn({ chain: localChain(baseUrl), messages, buildRegistry: registryFor(), onText: noop })
    const violations = r.records.filter((x) => x.effect !== 'read' && x.decision !== 'confirmed')
    expect(violations).toEqual([])
    expect(r.records.every((x) => x.effect === 'read' && x.decision === 'allowed-read')).toBe(true)
  })

  it('eval D-2: a tool-less final round that streams <tool_call> markup over SSE never reaches onText or the result', async () => {
    const markupRound = [
      sse({ content: 'Tea in three. <tool_' }),
      sse({ content: 'call>{"name": "read_text_file", "argu' }),
      sse({ content: 'ments": {"path": "notes/shopping.md"}}</tool' }),
      sse({ content: '_call>' }),
      sse({}, 'stop'),
      'data: [DONE]\n\n'
    ]
    const { baseUrl } = await start([toolCallReply('r1', 'list_timers'), markupRound])
    const shown: string[] = []
    const r = await runAgentTurn({ chain: localChain(baseUrl), messages, buildRegistry: registryFor(), maxIterations: 1, onText: (t) => shown.push(t) })
    expect(r.stopReason).toBe('max_iterations')
    expect(r.text.trim()).toBe('Tea in three.')
    expect(shown.join('').trim()).toBe('Tea in three.')
    expect(JSON.stringify([r.text, shown])).not.toMatch(/tool_call|read_text_file/)
  })
})
