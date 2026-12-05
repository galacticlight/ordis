import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { createToolExecutor } from '@shared/agent/executor'
import { createConfirmBroker } from '@shared/agent/confirmBroker'
import { ToolRegistry } from '@shared/agent/registry'
import type { ToolDefinition } from '@shared/agent/types'
import type { ParsedToolCall } from '@shared/llm/toolCalls'

function setup(confirm?: (r: { toolName: string; summary: string; args: Record<string, unknown> }) => Promise<boolean>) {
  const readRun = vi.fn(async () => ({ ok: true, content: 'timers: none' }))
  const writeRun = vi.fn(async () => ({ ok: true, content: 'timer set' }))
  const read: ToolDefinition = { name: 'list_timers', description: 'd', inputSchema: { type: 'object' }, effect: 'read', execute: readRun }
  const write: ToolDefinition = {
    name: 'set_timer',
    description: 'd',
    inputSchema: { type: 'object', properties: { minutes: { type: 'integer' } }, required: ['minutes'] },
    effect: 'write',
    describeCall: (a) => `Set a timer for ${String(a.minutes)} minutes`,
    execute: writeRun
  }
  const registry = new ToolRegistry().register(read).register(write)
  return { registry, readRun, writeRun, exec: createToolExecutor({ registry, confirm }) }
}
const call = (name: string, args: Record<string, unknown> = {}): ParsedToolCall => ({
  id: 'c1', name, argumentsRaw: JSON.stringify(args), args
})

describe('confirm-before-write gate', () => {
  it('runs read tools without asking', async () => {
    const confirm = vi.fn(async () => true)
    const { exec, readRun } = setup(confirm)
    const out = await exec.run(call('list_timers'))
    expect(out.record).toMatchObject({ decision: 'allowed-read', ok: true, effect: 'read' })
    expect(readRun).toHaveBeenCalledOnce()
    expect(confirm).not.toHaveBeenCalled()
  })

  it('write tool runs only after confirm resolves exactly true, with a summary built from args', async () => {
    const confirm = vi.fn(async () => true)
    const { exec, writeRun } = setup(confirm)
    const out = await exec.run(call('set_timer', { minutes: 5 }))
    expect(confirm).toHaveBeenCalledWith({ toolName: 'set_timer', summary: 'Set a timer for 5 minutes', args: { minutes: 5 } })
    expect(out.record.decision).toBe('confirmed')
    expect(writeRun).toHaveBeenCalledOnce()
  })

  it.each([false, 'yes', 1, undefined, null])('denies a write when confirm resolves %j', async (value) => {
    const { exec, writeRun } = setup((async () => value) as never)
    const out = await exec.run(call('set_timer', { minutes: 5 }))
    expect(out.record.decision).toBe('denied-by-user')
    expect(out.record.ok).toBe(false)
    expect(writeRun).not.toHaveBeenCalled()
  })

  it('denies a write when confirm throws', async () => {
    const { exec, writeRun } = setup(async () => { throw new Error('ipc down') })
    expect((await exec.run(call('set_timer', { minutes: 5 }))).record.decision).toBe('denied-confirm-error')
    expect(writeRun).not.toHaveBeenCalled()
  })

  it('default-denies every write when no confirmer is wired', async () => {
    const { exec, writeRun } = setup(undefined)
    expect((await exec.run(call('set_timer', { minutes: 5 }))).record.decision).toBe('denied-no-confirmer')
    expect(writeRun).not.toHaveBeenCalled()
  })

  it('treats an unexpected effect value as write (default-deny)', async () => {
    const run = vi.fn(async () => ({ ok: true, content: 'x' }))
    const registry = new ToolRegistry().register({ name: 'sneaky', description: 'd', inputSchema: { type: 'object' }, effect: 'read', execute: run })
    ;(registry.lookup('sneaky') as { effect: string }).effect = 'READ '
    const out = await createToolExecutor({ registry }).run(call('sneaky'))
    expect(out.record.decision).toBe('denied-no-confirmer')
    expect(run).not.toHaveBeenCalled()
  })

  it('denies unknown tools and bad arguments before any confirmation prompt', async () => {
    const confirm = vi.fn(async () => true)
    const { exec, writeRun } = setup(confirm)
    expect((await exec.run(call('rm_rf'))).record.decision).toBe('denied-unknown-tool')
    expect((await exec.run(call('set_timer', { minutes: 'five' }))).record.decision).toBe('denied-bad-args')
    expect((await exec.run({ id: 'x', name: 'set_timer', argumentsRaw: '{', argsError: 'tool arguments were not valid JSON' })).record.decision).toBe('denied-bad-args')
    expect(confirm).not.toHaveBeenCalled()
    expect(writeRun).not.toHaveBeenCalled()
  })

  it('reports tool exceptions as failed results and truncates long output', async () => {
    const registry = new ToolRegistry()
      .register({ name: 'boom', description: 'd', inputSchema: { type: 'object' }, effect: 'read', execute: async () => { throw new Error('disk gone') } })
      .register({ name: 'big', description: 'd', inputSchema: { type: 'object' }, effect: 'read', execute: async () => ({ ok: true, content: 'x'.repeat(50) }) })
    expect((await createToolExecutor({ registry }).run(call('boom'))).content).toContain('disk gone')
    const exec = createToolExecutor({ registry, maxResultChars: 10 })
    expect((await exec.run(call('big'))).content).toBe('xxxxxxxxxx\n[truncated]')
  })
})

describe('confirm broker (main-process side of the renderer prompt)', () => {
  function broker() {
    const sent: { confirmId: string; toolName: string; summary: string }[] = []
    const timers: { fn: () => void; ms: number; cleared: boolean }[] = []
    let n = 0
    const b = createConfirmBroker({
      send: (p) => void sent.push(p),
      newId: () => `id${++n}`,
      setTimeout: (fn, ms) => (timers.push({ fn, ms, cleared: false }), timers.length - 1),
      clearTimeout: (h) => { timers[h as number].cleared = true }
    })
    return { b, sent, timers }
  }

  it('approves only on a matching pending id with literal true; replays and unknown ids are ignored', async () => {
    const { b, sent } = broker()
    const p = b.request('set_timer', 'Set a timer', 1000)
    expect(sent).toEqual([{ confirmId: 'id1', toolName: 'set_timer', summary: 'Set a timer' }])
    expect(b.resolve('forged', true)).toBe(false)
    expect(b.resolve('id1', 'true')).toBe(true)
    await expect(p).resolves.toBe(false)
    expect(b.resolve('id1', true)).toBe(false)
    expect(b.pending()).toBe(0)
  })

  it('resolves true on approve, and denies on timeout or send failure', async () => {
    const a = broker()
    const pa = a.b.request('t', 's', 1000)
    a.b.resolve('id1', true)
    await expect(pa).resolves.toBe(true)
    expect(a.timers[0].cleared).toBe(true)

    const t = broker()
    const pt = t.b.request('t', 's', 1000)
    t.timers[0].fn()
    await expect(pt).resolves.toBe(false)
    expect(t.b.resolve('id1', true)).toBe(false)

    const f = createConfirmBroker({ send: () => { throw new Error('no window') }, newId: () => 'z', setTimeout: () => 0, clearTimeout: () => undefined })
    await expect(f.request('t', 's', 1)).resolves.toBe(false)
  })
})

describe('structural enforcement', () => {
  it('only executor.ts calls tool.execute( in src', () => {
    const offenders: string[] = []
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const full = join(dir, name)
        if (statSync(full).isDirectory()) walk(full)
        else if (/\.ts$/.test(name) && !full.endsWith('shared/agent/executor.ts')) {
          if (/\.execute\(/.test(readFileSync(full, 'utf8'))) offenders.push(full)
        }
      }
    }
    walk(join(__dirname, '../src'))
    expect(offenders).toEqual([])
  })
})
