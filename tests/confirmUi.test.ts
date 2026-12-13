import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createConfirmBroker } from '@shared/agent/confirmBroker'
import { CONFIRM_ARM_MS, confirmCaption, confirmKeyDecision } from '@shared/agent/confirmUi'

describe('confirm caption and keys', () => {
  it('caption states the action and the keys, and shows a long summary in full (no 90-char cut; caption scrolls)', () => {
    expect(confirmCaption('Set a timer for 5 minutes')).toBe('Confirm: Set a timer for 5 minutes. Enter = yes, Esc = no.')
    const long = confirmCaption('x'.repeat(500))
    expect(long).toContain('x'.repeat(500))
    expect(long).not.toContain('…')
    expect(confirmCaption('a\n\nb   c')).toContain('a b c')
  })

  it('Enter approves only after the arm delay and never on key repeat; Esc denies at once', () => {
    expect(confirmKeyDecision({ key: 'Enter' }, 1000, 1000 + CONFIRM_ARM_MS - 1)).toBeNull()
    expect(confirmKeyDecision({ key: 'Enter' }, 1000, 1000 + CONFIRM_ARM_MS)).toBe('approve')
    expect(confirmKeyDecision({ key: 'Enter', repeat: true }, 0, 99999)).toBeNull()
    expect(confirmKeyDecision({ key: 'Enter', isComposing: true }, 0, 99999)).toBeNull()
    expect(confirmKeyDecision({ key: 'Escape' }, 1000, 1000)).toBe('deny')
    expect(confirmKeyDecision({ key: 'y' }, 0, 99999)).toBeNull()
    expect(confirmKeyDecision({ key: ' ' }, 0, 99999)).toBeNull()
  })
})

describe('confirm broker: dismiss and denyAll', () => {
  function make() {
    const dismissed: string[] = []
    let n = 0
    const timers: (() => void)[] = []
    const b = createConfirmBroker({
      send: () => undefined, dismiss: (id) => void dismissed.push(id), newId: () => `id${++n}`,
      setTimeout: (fn) => (timers.push(fn), timers.length - 1), clearTimeout: () => undefined
    })
    return { b, dismissed, timers }
  }

  it('denyAll resolves every pending request false and dismisses each prompt', async () => {
    const { b, dismissed } = make()
    const p1 = b.request('t', 's', 1000)
    const p2 = b.request('t', 's', 1000)
    b.denyAll()
    await expect(Promise.all([p1, p2])).resolves.toEqual([false, false])
    expect(dismissed.sort()).toEqual(['id1', 'id2'])
    expect(b.pending()).toBe(0)
    expect(b.resolve('id1', true)).toBe(false)
  })

  it('timeout and approval both dismiss the prompt', async () => {
    const { b, dismissed, timers } = make()
    const p = b.request('t', 's', 1000)
    timers[0]()
    await expect(p).resolves.toBe(false)
    const q = b.request('t', 's', 1000)
    b.resolve('id2', true)
    await expect(q).resolves.toBe(true)
    expect(dismissed).toEqual(['id1', 'id2'])
  })

  it('a dismiss that throws (renderer gone) still resolves', async () => {
    const b = createConfirmBroker({
      send: () => undefined, dismiss: () => { throw new Error('gone') }, newId: () => 'z',
      setTimeout: () => 0, clearTimeout: () => undefined
    })
    const p = b.request('t', 's', 1)
    b.denyAll()
    await expect(p).resolves.toBe(false)
  })
})

describe('IPC surface (static checks; no Electron integration test exists)', () => {
  const src = (rel: string): string => readFileSync(join(__dirname, '../src', rel), 'utf8')

  it('preload adds exactly two confirm entries and nothing that can run a tool', () => {
    const preload = src('preload/index.ts')
    expect(preload).toContain("subscribe('ordis:confirm', cb)")
    expect(preload).toContain("ipcRenderer.invoke('agent:confirm', confirmId, approved === true)")
    const channels = [...preload.matchAll(/ipcRenderer\.invoke\('([^']+)'/g)].map((m) => m[1])
    // P1 added agent:confirm; P2 added the two folder-root channels. Nothing else under agent:.
    expect(channels.filter((c) => c.startsWith('agent:')).sort()).toEqual(['agent:add-root', 'agent:confirm', 'agent:remove-root'])
    expect(channels.filter((c) => c.startsWith('agent:')).some((c) => /tool|execute|run|read|file|path/i.test(c))).toBe(false)
  })

  it('main answers agent:confirm only for the overlay window and only through the broker', () => {
    const main = src('main/index.ts')
    expect(main).toContain("ipcMain.handle('agent:confirm'")
    expect(main).toContain('if (!isTrustedEvent(event, overlay)) return false')
    expect(main).toContain('confirmBroker.resolve(')
    expect((main.match(/ipcMain\.handle\('agent:confirm'/g) ?? []).length).toBe(1)
  })

  it('runAgentTurn is only reachable behind selectChatMode(settings) === agent', () => {
    const main = src('main/index.ts')
    const guard = main.indexOf("selectChatMode(settings) === 'agent'")
    const call = main.indexOf('await runAgentTurn(')
    expect(guard).toBeGreaterThan(-1)
    expect(call).toBeGreaterThan(guard)
    expect(main.match(/runAgentTurn\(/g)?.length).toBe(1)
  })

  it('pending confirmations are denied on overlay close, new turn and quit', () => {
    const main = src('main/index.ts')
    expect((main.match(/confirmBroker\.denyAll\(\)/g) ?? []).length).toBeGreaterThanOrEqual(3)
    expect(main).toContain("win.on('closed', () => confirmBroker.denyAll())")
  })
})
