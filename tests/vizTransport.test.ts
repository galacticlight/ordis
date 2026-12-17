import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { VizController } from '../src/main/viz/controller'
import { spawnVizHelper, type SpawnFn } from '../src/main/viz/helperProcess'
import { VizTap } from '../src/main/viz/vizTap'

// XDE-17 transport + lifecycle: NDJSON over a spawned child's stdin; EOF exit on toggle-off and quit.
const FIXTURE = join(process.cwd(), 'tests/fixtures/vizMockHelper.mjs')
const dir = mkdtempSync(join(tmpdir(), 'ordis-viz-transport-'))
let n = 0
const outFile = (): string => join(dir, 'out-' + n++ + '.ndjson')
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const readOut = (f: string): string[] => (existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean) : [])
async function waitFor(cond: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms
  while (!cond()) {
    if (Date.now() > end) throw new Error('timeout')
    await sleep(10)
  }
}
afterAll(() => rmSync(dir, { recursive: true, force: true }))

function controllerFor(out: string, extra: string[] = [], seen: { options?: unknown; args?: readonly string[] } = {}) {
  const tap = new VizTap()
  const spawnImpl: SpawnFn = (command, args, options) => {
    seen.options = options
    seen.args = args
    return spawn(command, args, options)
  }
  const controller = new VizController({
    tap,
    resolveHelper: () => ({ command: process.execPath, html: '/opt/ordis/ordis-viz.html' }),
    spawnHelper: (command, args) => spawnVizHelper(command, [FIXTURE, out, ...extra, ...args], { spawnImpl }),
    persona: () => 'ordis',
    besideBounds: () => ({ x: 1200, y: 80, width: 360, height: 420 }),
    coalescer: { intervalMs: 34 }
  })
  return { tap, controller }
}

describe('viz helper transport', () => {
  it('spawns with a stdin pipe only: no IPC channel, no extra fds, stdout ignored', async () => {
    const out = outFile()
    const seen: { options?: { stdio?: unknown }; args?: readonly string[] } = {}
    const { controller } = controllerFor(out, [], seen)
    controller.setEnabled(true)
    expect(seen.options?.stdio).toEqual(['pipe', 'ignore', 'inherit'])
    expect(seen.args).toContain('--html')
    expect(seen.args).toContain('1200,80,360,420')
    await controller.stop()
  })

  it('end to end: redacted NDJSON reaches the helper; toggle-off closes stdin and the helper exits on EOF', async () => {
    const out = outFile()
    const { tap, controller } = controllerFor(out)
    controller.setEnabled(true)
    expect(tap.listenerCount('event')).toBe(1)
    tap.chain({ type: 'tier', tier: 'local' })
    tap.chain({ type: 'firstToken', tier: 'local', msFromRequest: 140 })
    for (let i = 0; i < 40; i++) tap.token()
    tap.tool({ name: 'read_text_file', effect: 'read', decision: 'allowed-read', ok: true, ms: 33 })
    tap.retrieval({ mode: 'ranked', total: 12, items: [{ id: 'note:4', score: 3.3 }, { id: 'fact:car', score: 1.2 }] })
    tap.fileRef('/Users/op-home/Documents/plan.md', 'read_text_file')
    await sleep(150)
    await controller.stop()
    expect(tap.listenerCount('event')).toBe(0)
    const lines = readOut(out)
    expect(lines[0]).toMatch(/^ARGV /)
    expect(lines[lines.length - 1]).toBe('EOF')
    const frames = lines.slice(1, -1).map((l) => JSON.parse(l) as { v: number; ev: Array<{ k: string }> })
    expect(frames.length).toBeGreaterThan(0)
    const kinds = frames.flatMap((f) => f.ev.map((e) => e.k))
    for (const k of ['persona', 'tier', 'ft', 'tok', 'tool', 'mem', 'ref']) expect(kinds).toContain(k)
    const wire = lines.join('\n')
    for (const leak of ['op-home', 'plan.md', 'note:4', 'fact:car', '/Users']) expect(wire).not.toContain(leak)
    for (const l of lines.slice(1, -1)) expect(Buffer.byteLength(l + '\n')).toBeLessThanOrEqual(4096)
  })

  it('app quit (shutdown) also ends stdin -> EOF exit', async () => {
    const out = outFile()
    const { tap, controller } = controllerFor(out)
    controller.setEnabled(true)
    tap.persona('avatar')
    await controller.shutdown()
    expect(readOut(out).pop()).toBe('EOF')
    expect(controller.running).toBe(false)
  })

  it('a helper that ignores EOF is stopped by the bounded SIGTERM fallback', async () => {
    const out = outFile()
    const h = spawnVizHelper(process.execPath, [FIXTURE, out, '--ignore-eof'])
    h.write(JSON.stringify({ v: 1, seq: 1, drop: 0, ev: [] }) + '\n')
    await waitFor(() => readOut(out).length >= 2)
    const t0 = Date.now()
    expect(await h.close(300)).toBe('sigterm')
    await waitFor(() => h.exited)
    expect(Date.now() - t0).toBeLessThan(2000)
  })

  it('closing the helper window (child exits) detaches the tap: a toggle-off for the session', async () => {
    const out = outFile()
    const { tap, controller } = controllerFor(out, ['--exit-after-first'])
    controller.setEnabled(true) // persona event is the first line
    await waitFor(() => !controller.running)
    expect(tap.listenerCount('event')).toBe(0)
    expect(tap.active).toBe(false)
  })

  it('a missing binary is logged, never thrown', async () => {
    const logs: string[] = []
    const h = spawnVizHelper(join(dir, 'does-not-exist'), [], { log: (m) => logs.push(m) })
    await waitFor(() => h.exited)
    expect(logs.join(' ')).toMatch(/viz helper failed to start: ENOENT/)
    expect(await h.close()).toBe('already-exited')
  })
})

describe('viz has no network surface (source scan)', () => {
  const files = [
    ...readdirSync('src/main/viz').map((f) => join('src/main/viz', f)),
    ...readdirSync('src/vizWindow').map((f) => join('src/vizWindow', f)),
    'src/shared/viz/settings.ts',
    'src/shared/viz/persona.ts',
    'scripts/buildVizWindow.mjs'
  ]
  it.each(files)('%s imports no socket/HTTP module and calls no network API', (f) => {
    const src = readFileSync(f, 'utf8')
    expect(src).not.toMatch(/from ['"](node:)?(net|http|https|http2|dgram|tls|dns|ws)['"]/)
    expect(src).not.toMatch(/\b(fetch|XMLHttpRequest|WebSocket|EventSource|sendBeacon)\s*\(/)
    expect(src).not.toMatch(/new\s+(WebSocket|EventSource|XMLHttpRequest)\b/)
    expect(src).not.toMatch(/createServer|\.listen\(/)
  })
})
