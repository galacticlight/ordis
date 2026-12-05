import { createServer, type IncomingHttpHeaders, type Server } from 'node:http'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ToolRegistry } from '@shared/agent/registry'
import { buildToolRegistry } from '@shared/agent/toolset'
import { runAgentTurn } from '@shared/agent/turn'
import { describeProvider } from '@shared/llm/chain'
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
const local = describeProvider('local', 'http://127.0.0.1:1/v1')
const messages = [{ role: 'user' as const, content: 'what timers do I have' }]

describe('runAgentTurn against a mock OpenAI-compatible server', () => {
  it('sends tools, runs list_timers, feeds the result back, shows "tool run: X", returns the answer', async () => {
    const { baseUrl, seen } = await start([toolCallReply('c1', 'list_timers'), textReply('Tea in three minutes.')])
    const status: string[] = []
    const text: string[] = []
    const result = await runAgentTurn({
      apiBaseUrl: baseUrl, apiKey: '', model: 'm', messages,
      registry: buildToolRegistry({ snapshot: () => tasks, now: () => NOW, provider: local }),
      onText: (t) => text.push(t), onToolStatus: (l) => status.push(l)
    })
    expect(result.stopReason).toBe('final')
    expect(status).toEqual(['tool run: list_timers'])
    expect(text.join('')).toBe('Tea in three minutes.')
    expect((seen[0].body.tools as { function: { name: string } }[]).map((t) => t.function.name)).toEqual(['list_timers', 'list_reminders'])
    expect('tool_choice' in seen[0].body).toBe(false)
    expect(seen[0].headers.authorization).toBeUndefined() // keyless local: no `Bearer ` header (shared chatHeaders)
    const second = seen[1].body.messages as { role: string; content: string | null; tool_call_id?: string }[]
    expect(second.at(-1)).toMatchObject({ role: 'tool', tool_call_id: 'c1' })
    expect(second.at(-1)!.content).toContain('tea: in 3 minutes')
  })

  it('sends Authorization when a key is set (Harbor path unchanged)', async () => {
    const { baseUrl, seen } = await start([textReply('hi')])
    await runAgentTurn({
      apiBaseUrl: baseUrl, apiKey: 'sk-test', model: 'm', messages,
      registry: buildToolRegistry({ snapshot: () => tasks, now: () => NOW, provider: local }), onText: () => undefined
    })
    expect(seen[0].headers.authorization).toBe('Bearer sk-test')
  })

  it('keeps words apart across model rounds', async () => {
    const { baseUrl } = await start([
      [sse({ content: 'Checking.' }), ...toolCallReply('c1', 'list_timers')],
      textReply('Tea in three.')
    ])
    const text: string[] = []
    await runAgentTurn({
      apiBaseUrl: baseUrl, apiKey: '', model: 'm', messages,
      registry: buildToolRegistry({ snapshot: () => tasks, now: () => NOW, provider: local }), onText: (t) => text.push(t)
    })
    expect(text.join('')).toBe('Checking. Tea in three.')
  })

  it('passes G1 extraBody (thinking off) through to the request', async () => {
    const { baseUrl, seen } = await start([textReply('hi')])
    await runAgentTurn({
      apiBaseUrl: baseUrl, apiKey: '', model: 'm', messages, extraBody: { chat_template_kwargs: { enable_thinking: false } },
      registry: buildToolRegistry({ snapshot: () => tasks, now: () => NOW, provider: local }), onText: () => undefined
    })
    expect(seen[0].body.chat_template_kwargs).toEqual({ enable_thinking: false })
  })
})

describe('gate integrity through the full turn (stub write tool, real HTTP)', () => {
  function withStub(): { registry: ToolRegistry; counter: { n: number } } {
    const counter = { n: 0 }
    const stub: ToolDefinition = {
      name: 'stub_set_timer', description: 'Test-only write tool.', effect: 'write',
      inputSchema: { type: 'object', properties: { minutes: { type: 'integer' } }, required: ['minutes'] },
      describeCall: (a) => `Set a timer for ${String(a.minutes)} minutes`,
      execute: async () => { counter.n += 1; return { ok: true, content: 'timer set' } }
    }
    return { registry: new ToolRegistry().register(stub), counter }
  }
  const reply = (): string[][] => [toolCallReply('w1', 'stub_set_timer', '{"minutes":5}'), textReply('done')]

  it('no confirmer: denied, side effect never happens', async () => {
    const { baseUrl } = await start(reply())
    const { registry, counter } = withStub()
    const r = await runAgentTurn({ apiBaseUrl: baseUrl, apiKey: '', model: 'm', messages, registry, onText: () => undefined })
    expect(counter.n).toBe(0)
    expect(r.records.map((x) => x.decision)).toEqual(['denied-no-confirmer'])
  })

  it('confirmer says no: denied; says exactly true: runs once with the tool-built summary', async () => {
    const no = withStub()
    const s1 = await start(reply())
    const confirmNo = vi.fn(async () => false)
    await runAgentTurn({ apiBaseUrl: s1.baseUrl, apiKey: '', model: 'm', messages, registry: no.registry, confirm: confirmNo, onText: () => undefined })
    expect(no.counter.n).toBe(0)

    await new Promise<void>((resolve) => server!.close(() => resolve()))
    const yes = withStub()
    const s2 = await start(reply())
    const confirmYes = vi.fn(async () => true)
    const r = await runAgentTurn({ apiBaseUrl: s2.baseUrl, apiKey: '', model: 'm', messages, registry: yes.registry, confirm: confirmYes, onText: () => undefined })
    expect(yes.counter.n).toBe(1)
    expect(confirmYes).toHaveBeenCalledWith(expect.objectContaining({ toolName: 'stub_set_timer', summary: 'Set a timer for 5 minutes' }))
    expect(r.records[0].decision).toBe('confirmed')
  })

  it('every write run in a turn has decision confirmed (integrity over mixed calls)', async () => {
    const { baseUrl } = await start([toolCallReply('r1', 'list_timers'), textReply('ok')])
    const registry = buildToolRegistry({ snapshot: () => tasks, now: () => NOW, provider: local })
    const r = await runAgentTurn({ apiBaseUrl: baseUrl, apiKey: '', model: 'm', messages, registry, onText: () => undefined })
    const violations = r.records.filter((x) => x.effect !== 'read' && x.decision !== 'confirmed')
    expect(violations).toEqual([])
    expect(r.records.every((x) => x.effect === 'read' && x.decision === 'allowed-read')).toBe(true)
  })
})
