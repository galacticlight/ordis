import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { isSenderWindow, type SenderWindow } from '../src/main/ipcSender'

const root = process.cwd()
const main = readFileSync(join(root, 'src/main/index.ts'), 'utf8')

function fakeWindow(destroyed = false): SenderWindow & { webContents: object } {
  return { isDestroyed: () => destroyed, webContents: {} }
}

describe('isSenderWindow (same rule as main fromOverlay)', () => {
  it('trusts only the exact WebContents of a live window', () => {
    const win = fakeWindow()
    expect(isSenderWindow(win.webContents, win)).toBe(true)
    expect(isSenderWindow({}, win)).toBe(false)
    expect(isSenderWindow(fakeWindow().webContents, win)).toBe(false)
    expect(isSenderWindow(undefined, win)).toBe(false)
  })

  it('rejects when the window is closed, destroyed, or absent (never matches undefined === undefined)', () => {
    const gone = fakeWindow(true)
    expect(isSenderWindow(gone.webContents, gone)).toBe(false)
    expect(isSenderWindow({}, null)).toBe(false)
    expect(isSenderWindow(undefined, null)).toBe(false)
    expect(isSenderWindow(undefined, undefined)).toBe(false)
  })
})

describe('Settings-window IPC handlers validate the sender (source guard)', () => {
  it('fromSettings is built on isTrustedEvent(event, settingsWin) (isSenderWindow + top-level frame)', () => {
    expect(main).toMatch(/import \{[^}]*\bisTrustedEvent\b[^}]*\} from '\.\/ipcSender'/)
    expect(main).toContain('const fromSettings = (event: SenderEvent): boolean => isTrustedEvent(event, settingsWin)')
  })

  for (const channel of ['history:clear', 'memory:status', 'proposals:list', 'proposals:confirm', 'proposals:reject']) {
    it(`${channel} checks fromSettings(e) before doing anything`, () => {
      const start = main.indexOf(`ipcMain.handle('${channel}'`)
      expect(start).toBeGreaterThan(-1)
      const next = main.indexOf('ipcMain.handle(', start + 10)
      const body = main.slice(start, next === -1 ? undefined : next)
      expect(body).toMatch(/\(e(, id: string)?\)/)
      const check = body.indexOf('fromSettings(e)')
      expect(check).toBeGreaterThan(-1)
      for (const effect of ['clearConversationHistory()', 'confirmProposal(', 'rejectProposal(', 'saveMemory(', 'setPendingProposals(', 'return pendingProposals']) {
        const at = body.indexOf(effect)
        if (at !== -1) expect(check).toBeLessThan(at)
      }
    })
  }

  it('no handler for these channels ignores its event argument', () => {
    expect(main).not.toMatch(/ipcMain\.handle\('(history:clear|proposals:(list|confirm|reject)|memory:status)', \(_e/)
    expect(main).not.toMatch(/ipcMain\.handle\('(history:clear|proposals:(list|confirm|reject)|memory:status)', \(\)/)
  })

  it('preload and settings UI are the only callers and handle a refused clear', () => {
    const settings = readFileSync(join(root, 'src/renderer/src/settings.ts'), 'utf8')
    expect(settings).toContain('result.ok')
    expect(settings).toContain('window.ordis.memoryStatus()')
    const html = readFileSync(join(root, 'src/renderer/settings.html'), 'utf8')
    expect(html).toContain('id="memory-status"')
  })
})
