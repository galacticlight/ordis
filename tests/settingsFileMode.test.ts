import { chmodSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

// 3. settings.json permissions (REPORT.md 1.7: "settings.json is written with the default mode 0644").
// Electron is mocked: userData is a temp folder; safeStorage is "available" with a reversible fake.
const userData = vi.hoisted(async () => {
  const fs = await import('node:fs')
  const os = await import('node:os')
  const path = await import('node:path')
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ordis-settings-'))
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

import { loadSettings, saveSettings, SETTINGS_FILE_MODE } from '../src/main/store'
import { DEFAULT_SETTINGS } from '@shared/types'

const mode = (f: string): number => statSync(f).mode & 0o777

describe('prereq 3: settings.json is owner-only (0600), like secrets.json', async () => {
  const dir = await userData
  const settingsFile = join(dir, 'settings.json')
  beforeEach(() => {
    rmSync(settingsFile, { force: true })
    delete process.env.ORDIS_API_BASE_URL
  })
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  it('saveSettings writes settings.json and secrets.json with mode 0600', () => {
    saveSettings({ ...DEFAULT_SETTINGS, apiKey: 'sk-test' })
    expect(SETTINGS_FILE_MODE).toBe(0o600)
    expect(mode(settingsFile)).toBe(0o600)
    expect(mode(join(dir, 'secrets.json'))).toBe(0o600)
    expect(readFileSync(settingsFile, 'utf8')).not.toContain('sk-test')
  })

  it('an existing 0644 settings.json is tightened to 0600 on load', () => {
    writeFileSync(settingsFile, JSON.stringify({ model: 'grok-4.6' }))
    chmodSync(settingsFile, 0o644)
    loadSettings()
    expect(mode(settingsFile)).toBe(0o600)
  })

  it('re-saving over a 0666 file ends at 0600 (atomic temp + fchmod + rename)', () => {
    writeFileSync(settingsFile, '{}')
    chmodSync(settingsFile, 0o666)
    saveSettings({ ...DEFAULT_SETTINGS })
    expect(mode(settingsFile)).toBe(0o600)
  })

  it('prereq 4 at load: a tampered apiBaseUrl in settings.json (or env) falls back to the default', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    writeFileSync(settingsFile, JSON.stringify({ apiBaseUrl: 'http://evil.example/v1' }))
    expect(loadSettings().apiBaseUrl).toBe(DEFAULT_SETTINGS.apiBaseUrl)
    writeFileSync(settingsFile, JSON.stringify({ apiBaseUrl: 'https://api.openai.com/v1' }))
    expect(loadSettings().apiBaseUrl).toBe('https://api.openai.com/v1')
    rmSync(settingsFile, { force: true })
    process.env.ORDIS_API_BASE_URL = 'file:///etc/passwd'
    expect(loadSettings().apiBaseUrl).toBe(DEFAULT_SETTINGS.apiBaseUrl)
    expect(warn).toHaveBeenCalled()
    for (const call of warn.mock.calls) expect(String(call[0])).not.toMatch(/evil\.example|etc\/passwd/)
    warn.mockRestore()
  })
})
