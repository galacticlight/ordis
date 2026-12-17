import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { VizController } from '../src/main/viz/controller'
import { resolveVizHelper } from '../src/main/viz/helperPath'
import { VizTap } from '../src/main/viz/vizTap'
import { createFileTools, setFileReferenceObserver } from '../src/main/fileTools'
import { formatMemoryBlock, composeMessages } from '../src/shared/personality/engine'
import { DEFAULT_MEMORY } from '../src/shared/types'

// XDE-17: vizEnabled=false (the default) attaches zero listeners and spawns nothing; observers never change output.
describe('viz off is a no-op', () => {
  it('a VizTap with no listener emits nothing for any source', () => {
    const tap = new VizTap()
    const emit = vi.spyOn(tap, 'emit')
    expect(tap.active).toBe(false)
    tap.chain({ type: 'tier', tier: 'local' })
    tap.chain({ type: 'firstToken', tier: 'local', msFromRequest: 1 })
    tap.token()
    tap.tool({ name: 'list_dir', effect: 'read', decision: 'allowed-read', ok: true, ms: 1 })
    tap.retrieval({ mode: 'all', total: 1, items: [{ id: 'like:0', score: 1 }] })
    tap.fileRef('/tmp/x', 'list_dir')
    tap.persona('avatar')
    expect(emit).not.toHaveBeenCalled()
  })

  it('setEnabled(false) and an unbuilt helper: zero listeners, zero spawns', () => {
    const tap = new VizTap()
    const spawnHelper = vi.fn()
    const logs: string[] = []
    const off = new VizController({ tap, resolveHelper: () => ({ command: '/x', html: '/y' }), spawnHelper, persona: () => 'ordis' })
    off.setEnabled(false)
    expect(spawnHelper).not.toHaveBeenCalled()
    expect(tap.listenerCount('event')).toBe(0)
    const missing = new VizController({
      tap,
      resolveHelper: () => ({ reason: 'helper binary not built' }),
      spawnHelper,
      persona: () => 'ordis',
      log: (m) => logs.push(m)
    })
    missing.setEnabled(true)
    missing.setEnabled(true)
    expect(spawnHelper).not.toHaveBeenCalled()
    expect(tap.listenerCount('event')).toBe(0)
    expect(logs).toEqual(['[ordis] viz window not started: helper binary not built'])
  })

  it('helper discovery: non-darwin is a logged no-op; darwin needs both binary and page', () => {
    expect(resolveVizHelper({ env: {}, platform: 'linux', exists: () => true })).toEqual({
      reason: 'unsupported platform linux (helper is darwin-arm64 only)'
    })
    expect(resolveVizHelper({ env: {}, platform: 'darwin', appPath: '/app', exists: () => false })).toHaveProperty('reason')
    const ok = resolveVizHelper({
      env: {},
      platform: 'darwin',
      resourcesPath: '/R',
      appPath: '/app',
      exists: (p) => p === '/app/native/OrdisVizHelper/.build/release/OrdisVizHelper' || p === '/R/viz/ordis-viz.html'
    })
    expect(ok).toEqual({ command: '/app/native/OrdisVizHelper/.build/release/OrdisVizHelper', html: '/R/viz/ordis-viz.html' })
  })

  it('formatMemoryBlock / composeMessages output is identical with and without the observer', () => {
    const small = { ...DEFAULT_MEMORY, likes: ['jazz'], notes: ['keeps bonsai'] }
    const big = { ...DEFAULT_MEMORY, likes: ['jazz', 'tea', 'rain'], notes: ['keeps bonsai', 'rides a bike', 'reads at night'], facts: { city: 'Lisbon' } }
    for (const mem of [small, big]) {
      const seen: unknown[] = []
      expect(formatMemoryBlock(mem, 'what about jazz', (r) => seen.push(r))).toBe(formatMemoryBlock(mem, 'what about jazz'))
      expect(composeMessages(mem, [], 'jazz?', (r) => seen.push(r))).toEqual(composeMessages(mem, [], 'jazz?'))
      expect(seen.length).toBe(2)
      for (const r of seen as Array<{ items: Array<Record<string, unknown>> }>) {
        for (const it of r.items) expect(Object.keys(it).sort()).toEqual(['id', 'score'])
      }
    }
    const ranked: Array<{ mode: string; items: Array<{ id: string }> }> = []
    formatMemoryBlock(big, 'jazz', (r) => ranked.push(r))
    expect(ranked[0]!.mode).toBe('ranked')
    expect(ranked[0]!.items[0]!.id).toBe('like:0')
    // No query (greeting path): observer not called.
    const none = vi.fn()
    formatMemoryBlock(big, undefined, none)
    expect(none).not.toHaveBeenCalled()
  })

  describe('file tool reference observer', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'ordis-viz-files-')))
    writeFileSync(join(root, 'notes.txt'), 'hello shared file\n')
    afterAll(() => rmSync(root, { recursive: true, force: true }))
    const run = async (onReference?: (p: string, t: string) => void) => {
      const tools = createFileTools({ roots: [root], boundary: () => 'B', ...(onReference ? { onReference } : {}) })
      const read = tools.find((t) => t.name === 'read_text_file')!
      const list = tools.find((t) => t.name === 'list_dir')!
      return [await read.execute({ path: 'notes.txt' }, {} as never), await list.execute({ path: '' }, {} as never)]
    }
    it('results are identical with and without onReference; the observer sees the real path and tool', async () => {
      const refs: Array<[string, string]> = []
      const withObs = await run((p, t) => refs.push([p, t]))
      expect(withObs).toEqual(await run())
      expect(refs).toEqual([
        [join(root, 'notes.txt'), 'read_text_file'],
        [root, 'list_dir']
      ])
    })
    it('the process-wide observer (index.ts wires the viz tap) is used when none is passed; inactive tap emits nothing', async () => {
      const tap = new VizTap()
      const emit = vi.spyOn(tap, 'emit')
      setFileReferenceObserver((p, t) => tap.fileRef(p, t))
      try {
        await run()
        expect(emit).not.toHaveBeenCalled()
        const seen: unknown[] = []
        tap.on('event', (e) => seen.push(e))
        await run()
        expect(seen).toEqual([
          { kind: 'fileRef', path: join(root, 'notes.txt'), tool: 'read_text_file' },
          { kind: 'fileRef', path: root, tool: 'list_dir' }
        ])
      } finally {
        setFileReferenceObserver(null)
      }
    })
    it('a throwing observer never changes a tool result', async () => {
      const res = await run(() => {
        throw new Error('boom')
      })
      expect(res).toEqual(await run())
    })
  })
})
