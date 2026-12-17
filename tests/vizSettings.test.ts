import { createHash } from 'node:crypto'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

// XDE-17: vizEnabled is opt-in; settings output stays byte-identical to base while it is off.
// Electron is mocked as in characterProfileSettings.test.ts.
const userData = vi.hoisted(async () => {
  const fs = await import('node:fs')
  const os = await import('node:os')
  const path = await import('node:path')
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ordis-viz-settings-'))
})
vi.mock('electron', async () => {
  const dir = await userData
  return {
    app: { getPath: () => dir },
    safeStorage: {
      isEncryptionAvailable: () => true,
      encryptString: (s: string) => Buffer.from('enc:' + s),
      decryptString: (b: Buffer) => b.toString().replace(/^enc:/, '')
    }
  }
})

import { loadSettings, saveSettings, toPublicSettings } from '../src/main/store'
import { DEFAULT_SETTINGS } from '../src/shared/types'
import { applyVizSettings, parseVizEnabled, publicVizSettings, resolveVizPatch, VIZ_DEFAULT_ENABLED } from '../src/shared/viz/settings'

const sha = (s: string): string => createHash('sha256').update(s).digest('hex')
// Same pins as tests/characterProfileSettings.test.ts (base main d8b9a1e5, ORDIS_* env unset).
const BASE_PUBLIC = '471bd745c4ba8de2c2bbb8e943d575fb719e2bbfede32b107b4b347abbf00b28'
const BASE_SETTINGS_JSON = '765736933d84dda5256e7dffa0fe161b5412d4a3fd6264d5da54a233e96f619c'

describe('vizEnabled setting', async () => {
  const dir = await userData
  const settingsFile = join(dir, 'settings.json')
  const savedText = (): string => readFileSync(settingsFile, 'utf8').split(dir).join('<USERDATA>')
  beforeEach(() => {
    rmSync(settingsFile, { force: true })
    for (const key of Object.keys(process.env)) if (key.startsWith('ORDIS_')) delete process.env[key]
  })
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  it('defaults to off and adds no key to DEFAULT_SETTINGS', () => {
    expect(VIZ_DEFAULT_ENABLED).toBe(false)
    expect('vizEnabled' in DEFAULT_SETTINGS).toBe(false)
  })

  it('OFF (fresh install): public settings and settings.json stay byte-identical to base main', () => {
    const s = loadSettings()
    expect('vizEnabled' in s).toBe(false)
    expect(sha(JSON.stringify(toPublicSettings(s)))).toBe(BASE_PUBLIC)
    saveSettings(s)
    expect(sha(savedText())).toBe(BASE_SETTINGS_JSON)
  })

  it('OFF stored explicitly (false) or invalid normalises back to base output', () => {
    for (const v of [false, 'yes', 1, null]) {
      writeFileSync(settingsFile, JSON.stringify({ vizEnabled: v }))
      const s = loadSettings()
      expect('vizEnabled' in s).toBe(false)
      expect(sha(JSON.stringify(toPublicSettings(s)))).toBe(BASE_PUBLIC)
    }
  })

  it('ON round-trips through settings.json and reaches PublicSettings', () => {
    writeFileSync(settingsFile, JSON.stringify({ vizEnabled: true }))
    const s = loadSettings()
    expect(s.vizEnabled).toBe(true)
    expect(toPublicSettings(s).vizEnabled).toBe(true)
    saveSettings(s)
    const disk = JSON.parse(readFileSync(settingsFile, 'utf8')) as Record<string, unknown>
    expect(disk.vizEnabled).toBe(true)
  })

  it('pure helpers: only a boolean patch wins; only true is stored', () => {
    expect(parseVizEnabled(true)).toBe(true)
    expect(parseVizEnabled('true')).toBe(false)
    expect(resolveVizPatch({ vizEnabled: true }, {})).toBe(true)
    expect(resolveVizPatch({ vizEnabled: 'x' }, { vizEnabled: true })).toBe(true)
    expect(resolveVizPatch({}, {})).toBe(undefined)
    expect(applyVizSettings({ vizEnabled: false }, false)).toEqual({})
    expect(applyVizSettings({}, true)).toEqual({ vizEnabled: true })
    expect(publicVizSettings({})).toEqual({})
  })
})

describe('vizEnabled wiring (source)', () => {
  const read = (p: string): string => readFileSync(join(process.cwd(), p), 'utf8')

  it('Settings window ships the toggle unchecked and saves it', () => {
    expect(read('src/renderer/settings.html')).toMatch(/<input id="vizEnabled" type="checkbox" \/>/)
    const ts = read('src/renderer/src/settings.ts')
    expect(ts).toMatch(/vizEnabled\.checked = s\.vizEnabled === true/)
    expect(ts).toMatch(/vizEnabled: vizEnabled\.checked/)
  })

  it('main applies the setting at startup and on settings:save, and shuts the helper on quit', () => {
    const main = read('src/main/index.ts')
    expect(main).toMatch(/applyVizSettings\(next, resolveVizPatch\(patch, next\)\)/)
    expect(main).toMatch(/viz\?\.setEnabled\(parseVizEnabled\(settings\.vizEnabled\)\)/)
    expect(main).toMatch(/viz = createViz\(\)\n\s*viz\.setEnabled\(parseVizEnabled\(settings\.vizEnabled\)\)/)
    // QA XDE-17 F1: quit holds (preventDefault once) until the helper exited, capped; will-quit never double-shuts.
    expect(main).toMatch(/app\.on\('before-quit', \(event\) => \{/)
    expect(main).toMatch(/if \(viz\?\.running && vizQuitState !== 'done'\) \{\n\s*event\.preventDefault\(\)/)
    expect(main).toMatch(/Promise\.race\(\[viz\.shutdown\(VIZ_QUIT_GRACE_MS\)/)
    expect(main).toMatch(/vizQuitState = 'done'\n\s*app\.quit\(\)/)
    expect(main).toMatch(/app\.on\('will-quit', \(\) => \{\n\s*globalShortcut\.unregisterAll\(\)\n[^\n]*\n\s*if \(vizQuitState === 'idle'\) void viz\?\.shutdown\(\)/)
    expect(main).toMatch(/const VIZ_QUIT_CAP_MS = 2000\b/)
  })

  it('all five sources are tapped (chain, tokens, tool record, retrieval, file reference)', () => {
    const main = read('src/main/index.ts')
    expect(main).toContain('vizTap.chain(event)')
    expect(main.match(/vizTap\.token\(\)/g)?.length).toBe(2)
    expect(main).toContain('vizTap.tool(record)')
    expect(main).toMatch(/composeMessages\(memory, history\.slice\(0, -1\), trimmed, vizTap\.active \? \(r\) => vizTap\.retrieval\(r\) : undefined\)/)
    expect(main).toContain('setFileReferenceObserver((realPath, tool) => vizTap.fileRef(realPath, tool))')
    // The pinned file-tools wiring line (tests/fileTools.test.ts) is unchanged.
    expect(main).toContain('fileTools: createFileTools({ roots: settings.agentFileRoots })')
    // Token text never reaches the tap: token() takes no argument.
    expect(main).not.toMatch(/vizTap\.token\([^)]/)
  })
})
