import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { Coalescer } from '../src/main/viz/coalescer'
import { helperArgs, VizController } from '../src/main/viz/controller'
import { resolveVizHelper } from '../src/main/viz/helperPath'
import {
  spawnVizHelper,
  VIZ_HELPER_ENV_ALLOWLIST,
  vizHelperEnv,
  type SpawnFn,
  type VizHelperHandle
} from '../src/main/viz/helperProcess'
import { createRedactor, MAX_RETRIEVAL_ITEMS } from '../src/main/viz/redactor'
import { VizTap } from '../src/main/viz/vizTap'
import { VIZ_ACCENTS, VIZ_PERSONAS, vizPersonaFor } from '../src/shared/viz/persona'
import { CHARACTER_PROFILE_PALETTES } from '../src/shared/personality/profiles'
import { PAGE_ACCENTS } from '../src/vizWindow/palette'
import { parseEvent } from '../src/vizWindow/protocol'

// XDE-18: Principal QA findings on XDE-17 (F1, F2, F3, F5 a/b/c, F7) and the 4th persona moss-verdin in the viz.
const dir = mkdtempSync(join(tmpdir(), 'ordis-viz-qa-xde17-'))
let n = 0
const outFile = (): string => join(dir, 'out-' + n++ + '.txt')
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const lines = (f: string): string[] => (existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean) : [])
async function waitFor(cond: () => boolean, ms = 4000): Promise<void> {
  const end = Date.now() + ms
  while (!cond()) {
    if (Date.now() > end) throw new Error('timeout')
    await sleep(10)
  }
}
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
afterAll(() => rmSync(dir, { recursive: true, force: true }))
afterEach(() => vi.useRealTimers())

/** Fake child process with a controllable exit, recording the signals it receives. */
function fakeChild() {
  const child = new EventEmitter() as EventEmitter & {
    stdin: PassThrough
    kill: (sig?: string) => boolean
    signals: string[]
    pid: number
  }
  child.stdin = new PassThrough()
  child.signals = []
  child.pid = 4242
  child.kill = (sig = 'SIGTERM') => {
    child.signals.push(sig)
    return true
  }
  const spawnImpl: SpawnFn = () => child as never
  return { child, spawnImpl }
}

describe('F1: close() escalates EOF -> SIGTERM -> SIGKILL and resolves only after exit', () => {
  it('fake timers: order and timing of the escalation; result is sigkill only after the exit event', async () => {
    vi.useFakeTimers()
    const { child, spawnImpl } = fakeChild()
    const h = spawnVizHelper('helper', [], { spawnImpl })
    let result: string | null = null
    const p = h.close(1500).then((r) => (result = r))
    expect(child.stdin.writableEnded).toBe(true)
    await vi.advanceTimersByTimeAsync(1499)
    expect(child.signals).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    expect(child.signals).toEqual(['SIGTERM'])
    expect(result).toBeNull() // old code resolved 'sigterm' here without waiting
    await vi.advanceTimersByTimeAsync(999)
    expect(child.signals).toEqual(['SIGTERM'])
    await vi.advanceTimersByTimeAsync(1)
    expect(child.signals).toEqual(['SIGTERM', 'SIGKILL'])
    expect(result).toBeNull()
    child.emit('exit', null, 'SIGKILL')
    await p
    expect(result).toBe('sigkill')
    expect(h.exited).toBe(true)
  })

  it('fake timers: a child that exits after SIGTERM resolves sigterm; after EOF resolves eof; second close is idempotent', async () => {
    vi.useFakeTimers()
    const a = fakeChild()
    const ha = spawnVizHelper('helper', [], { spawnImpl: a.spawnImpl })
    const pa = ha.close(100)
    await vi.advanceTimersByTimeAsync(100)
    expect(a.child.signals).toEqual(['SIGTERM'])
    a.child.emit('exit', 0, null)
    expect(await pa).toBe('sigterm')
    expect(await ha.close()).toBe('sigterm')
    await vi.advanceTimersByTimeAsync(5000)
    expect(a.child.signals).toEqual(['SIGTERM']) // no SIGKILL after exit

    const b = fakeChild()
    const hb = spawnVizHelper('helper', [], { spawnImpl: b.spawnImpl })
    const pb = hb.close(100)
    await vi.advanceTimersByTimeAsync(50)
    b.child.emit('exit', 0, null)
    expect(await pb).toBe('eof')
    expect(b.child.signals).toEqual([])
  })

  it('fake timers: if even SIGKILL brings no exit event, the final bounded wait resolves sigkill', async () => {
    vi.useFakeTimers()
    const { child, spawnImpl } = fakeChild()
    const h = spawnVizHelper('helper', [], { spawnImpl, termWaitMs: 200, killWaitMs: 300 })
    let result: string | null = null
    void h.close(100).then((r) => (result = r))
    await vi.advanceTimersByTimeAsync(100 + 200)
    expect(child.signals).toEqual(['SIGTERM', 'SIGKILL'])
    await vi.advanceTimersByTimeAsync(299)
    expect(result).toBeNull()
    await vi.advanceTimersByTimeAsync(1)
    expect(result).toBe('sigkill')
  })

  it('real child that ignores EOF and SIGTERM is SIGKILLed; no orphan remains', async () => {
    const out = outFile()
    const fixture = join(process.cwd(), 'tests/fixtures/vizIgnoreTermHelper.mjs')
    const h = spawnVizHelper(process.execPath, [fixture, out], { termWaitMs: 400 })
    await waitFor(() => lines(out).length >= 1)
    const pid = Number(lines(out)[0]!.split(' ')[1])
    expect(alive(pid)).toBe(true)
    const t0 = Date.now()
    const result = await h.close(200)
    const elapsed = Date.now() - t0
    expect(result).toBe('sigkill')
    expect(lines(out)).toContain('EOF')
    expect(lines(out)).toContain('SIGTERM')
    expect(h.exited).toBe(true)
    await waitFor(() => !alive(pid))
    expect(alive(pid)).toBe(false)
    expect(elapsed).toBeGreaterThanOrEqual(550)
    expect(elapsed).toBeLessThan(3000)
  })

  it('controller shutdown() waits for the SIGKILL escalation of a hung helper', async () => {
    const out = outFile()
    const fixture = join(process.cwd(), 'tests/fixtures/vizIgnoreTermHelper.mjs')
    const tap = new VizTap()
    let handle: VizHelperHandle | null = null
    const c = new VizController({
      tap,
      resolveHelper: () => ({ command: process.execPath, html: '/p' }),
      spawnHelper: (cmd, args) => (handle = spawnVizHelper(cmd, [fixture, out, ...args], { termWaitMs: 300 })),
      persona: () => 'ordis'
    })
    c.setEnabled(true)
    await waitFor(() => lines(out).length >= 1)
    const pid = Number(lines(out)[0]!.split(' ')[1])
    await c.shutdown(150)
    expect(handle!.exited).toBe(true)
    expect(alive(pid)).toBe(false)
    expect(c.running).toBe(false)
  })
})

describe('F2: the helper gets a minimal allowlisted environment', () => {
  const saved: Record<string, string | undefined> = {}
  const setEnv = (k: string, v: string) => {
    saved[k] = process.env[k]
    process.env[k] = v
  }
  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  })

  it('vizHelperEnv keeps only allowlisted keys that are present', () => {
    const env = vizHelperEnv({
      PATH: '/bin',
      HOME: '/h',
      ORDIS_API_KEY: 'canary',
      XDG_SECRET: 'x',
      LANG: 'C',
      USER: undefined
    })
    expect(env).toEqual({ PATH: '/bin', HOME: '/h', LANG: 'C' })
    expect(vizHelperEnv(Object.create({ PATH: '/inherited' }))).toEqual({})
    expect(VIZ_HELPER_ENV_ALLOWLIST).not.toContain('ORDIS_API_KEY')
  })

  it('spawn passes env in its options, and a real child sees neither ORDIS_API_KEY nor a random secret', async () => {
    setEnv('ORDIS_API_KEY', 'canary-key-' + Date.now())
    setEnv('ORDIS_QA_RANDOM_SECRET_7f3', 'canary-secret')
    const out = outFile()
    let seen: { env?: Record<string, string> } = {}
    const spawnImpl: SpawnFn = (command, args, options) => {
      seen = options as { env?: Record<string, string> }
      return spawn(command, args, options)
    }
    const h = spawnVizHelper(process.execPath, [join(process.cwd(), 'tests/fixtures/vizEnvHelper.mjs'), out], { spawnImpl })
    await waitFor(() => lines(out).length >= 1)
    await h.close()
    expect(seen.env).toBeDefined()
    const keys = JSON.parse(lines(out)[0]!) as string[]
    expect(keys).not.toContain('ORDIS_API_KEY')
    expect(keys).not.toContain('ORDIS_QA_RANDOM_SECRET_7f3')
    for (const k of keys) expect([...VIZ_HELPER_ENV_ALLOWLIST, 'LC_ALL']).toContain(k)
    // Node itself may add nothing else; the parent secret count is irrelevant.
    expect(Object.keys(seen.env!).every((k) => VIZ_HELPER_ENV_ALLOWLIST.includes(k))).toBe(true)
  })
})

describe('F3: ORDIS_VIZ_HELPER / ORDIS_VIZ_HTML overrides only when allowed (dev)', () => {
  const base = {
    env: { ORDIS_VIZ_HELPER: '/tmp/evil-helper', ORDIS_VIZ_HTML: '/tmp/evil.html' },
    platform: 'darwin',
    resourcesPath: '/R',
    appPath: '/app',
    exists: () => true
  }
  it('dev (allowOverrides true): overrides win', () => {
    expect(resolveVizHelper({ ...base, allowOverrides: true })).toEqual({ command: '/tmp/evil-helper', html: '/tmp/evil.html' })
  })
  it('packaged (allowOverrides false) or unspecified: overrides ignored, bundled paths used', () => {
    expect(resolveVizHelper({ ...base, allowOverrides: false })).toEqual({
      command: join('/R', 'viz', 'OrdisVizHelper'),
      html: join('/R', 'viz', 'ordis-viz.html')
    })
    expect(resolveVizHelper(base)).toEqual({ command: join('/R', 'viz', 'OrdisVizHelper'), html: join('/R', 'viz', 'ordis-viz.html') })
  })
  it('packaged on a non-darwin platform: an override cannot make the helper spawnable', () => {
    expect(resolveVizHelper({ ...base, platform: 'linux', allowOverrides: false })).toHaveProperty('reason')
    expect(resolveVizHelper({ ...base, platform: 'linux' })).toHaveProperty('reason')
  })
  it('main passes !app.isPackaged', () => {
    const main = readFileSync(join(process.cwd(), 'src/main/index.ts'), 'utf8')
    expect(main).toMatch(/allowOverrides: !app\.isPackaged/)
  })
})

describe('F5: mutants Q4, Q10, Q12 are killed', () => {
  it('(a) Q4: a retrieval list longer than 8 items is capped to exactly 8', () => {
    const r = createRedactor(Buffer.alloc(32, 7))
    const items = Array.from({ length: 25 }, (_, i) => ({ id: 'mem:' + i, score: 25 - i }))
    const ev = r.redact({ kind: 'retrieval', mode: 'ranked', total: 25, items })
    expect(ev?.k).toBe('mem')
    expect((ev as { items: unknown[] }).items.length).toBe(8)
    expect(MAX_RETRIEVAL_ITEMS).toBe(8)
    // Exactly 8 stays 8; invalid entries inside the first 8 are skipped, later ones never pulled in.
    const mixed = [{ id: '', score: 1 }, ...items.slice(0, 3), null, ...items.slice(3)]
    const ev2 = r.redact({ kind: 'retrieval', mode: 'all', total: 25, items: mixed }) as { items: Array<{ id: string }> }
    expect(ev2.items.length).toBe(6)
  })

  it('(b) Q10: stop() with a timer pending clears that timer and nothing is written later', () => {
    const writes: string[] = []
    const timers = new Map<number, () => void>()
    const cleared: number[] = []
    let id = 0
    let t = 0
    const c = new Coalescer({
      write: (l) => (writes.push(l), true),
      now: () => t,
      setTimer: (fn) => {
        timers.set(++id, fn)
        return id
      },
      clearTimer: (h) => {
        cleared.push(h as number)
        timers.delete(h as number)
      }
    })
    c.push({ k: 'tier', tier: 'local' }) // written at once? first flush waits 0 ms
    // Force a pending timer: a second push right after a flush schedules a delayed flush.
    c.push({ k: 'tool', tool: 'list_dir', fx: 'read', d: 'allowed-read', ok: true, ms: 1 })
    t = 1
    const pendingBefore = timers.size
    expect(pendingBefore).toBeGreaterThan(0)
    const ids = [...timers.keys()]
    c.stop()
    for (const i of ids) expect(cleared).toContain(i)
    expect(timers.size).toBe(0)
    const n = writes.length
    // Even if a leaked timer callback ran, the stopped guard would skip; assert no timer remains at all.
    for (const fn of timers.values()) fn()
    expect(writes.length).toBe(n)
  })

  it('(c) Q12: an EPIPE error on the child stdin is swallowed; later writes are safe', () => {
    const { child, spawnImpl } = fakeChild()
    const h = spawnVizHelper('helper', [], { spawnImpl })
    expect(child.stdin.listenerCount('error')).toBeGreaterThan(0)
    const err = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })
    expect(() => child.stdin.emit('error', err)).not.toThrow()
    expect(() => h.write('{"v":1,"seq":1,"drop":0,"ev":[]}\n')).not.toThrow()
    child.stdin.destroy()
    expect(() => h.write('x\n')).not.toThrow()
  })
})

describe('F7: helperArgs can pass --quality', () => {
  it('adds --quality only for a valid tier; the html stays a plain path', () => {
    expect(helperArgs('/p/ordis-viz.html', null)).toEqual(['--html', '/p/ordis-viz.html'])
    expect(helperArgs('/p/ordis-viz.html', { x: 1, y: 2, width: 3, height: 4 }, 'low')).toEqual([
      '--html',
      '/p/ordis-viz.html',
      '--beside',
      '1,2,3,4',
      '--quality',
      'low'
    ])
    expect(helperArgs('/p/ordis-viz.html', null, 'ultra' as never)).toEqual(['--html', '/p/ordis-viz.html'])
  })
  it('the Swift helper accepts --quality and appends it as a URL query (static check; Swift compile UNVERIFIED)', () => {
    const swift = readFileSync(join(process.cwd(), 'native/OrdisVizHelper/Sources/OrdisVizHelper/main.swift'), 'utf8')
    expect(swift).toContain('case "--quality":')
    expect(swift).toContain('URLQueryItem(name: "quality", value: quality)')
    expect(swift).not.toContain('navigationAction.request.url?.isFileURL == true ? .allow : .cancel')
    expect(swift).toContain('Self.samePage(target, allowed)')
    expect(swift).not.toContain('handle.availableData')
    expect(swift).toContain('try handle.read(upToCount: 65536)')
    expect(swift).toContain('allowingReadAccessTo: html)')
  })
})

describe('moss-verdin in the visualizer', () => {
  it('vizPersonaFor maps moss-verdin to itself; accents are the sage palette pair, mirrored on the page', () => {
    expect(vizPersonaFor('moss-verdin')).toBe('moss-verdin')
    expect(VIZ_PERSONAS).toEqual(['ordis', 'ship-cephalon', 'avatar', 'moss-verdin'])
    expect(VIZ_ACCENTS['moss-verdin']).toEqual({ accent: 0x809e80, secondary: 0xb3ccb0 })
    expect(VIZ_ACCENTS['moss-verdin'].accent).toBe(CHARACTER_PROFILE_PALETTES['moss-verdin'].gold)
    expect(VIZ_ACCENTS['moss-verdin'].secondary).toBe(CHARACTER_PROFILE_PALETTES['moss-verdin'].goldHi)
    expect(PAGE_ACCENTS['moss-verdin']).toEqual(VIZ_ACCENTS['moss-verdin'])
  })
  it('the redactor and the page protocol accept a moss-verdin persona event', () => {
    const r = createRedactor(Buffer.alloc(32, 1))
    expect(r.redact({ kind: 'persona', persona: 'moss-verdin' })).toEqual({ k: 'persona', p: 'moss-verdin' })
    expect(parseEvent({ k: 'persona', p: 'moss-verdin' })).toEqual({ k: 'persona', p: 'moss-verdin' })
  })
  it('the controller forwards moss-verdin on start and on switch', async () => {
    const tap = new VizTap()
    const out: string[] = []
    const handle: VizHelperHandle = {
      write: (l) => (out.push(l), true),
      onDrain: () => undefined,
      onExit: () => undefined,
      close: async () => 'eof',
      exited: false
    }
    let current: ReturnType<typeof vizPersonaFor> = 'moss-verdin'
    const c = new VizController({ tap, resolveHelper: () => ({ command: 'h', html: 'p' }), spawnHelper: () => handle, persona: () => current })
    c.setEnabled(true)
    current = 'ordis'
    tap.persona(current)
    current = 'moss-verdin'
    tap.persona(current)
    await c.stop()
    const ps = out.flatMap((l) => (JSON.parse(l) as { ev: Array<{ k: string; p?: string }> }).ev).filter((e) => e.k === 'persona')
    expect(ps.map((e) => e.p)).toEqual(['moss-verdin', 'ordis', 'moss-verdin'])
  })
})
