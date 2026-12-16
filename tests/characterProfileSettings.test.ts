import { createHash } from 'node:crypto'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

// Character profiles (XDE-15): settings output stays byte-identical while the setting is off.
// Electron is mocked as in settingsFileMode.test.ts: userData is a temp folder; safeStorage is a reversible fake.
const userData = vi.hoisted(async () => {
  const fs = await import('node:fs')
  const os = await import('node:os')
  const path = await import('node:path')
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ordis-profiles-'))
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

const sha = (s: string): string => createHash('sha256').update(s).digest('hex')

/**
 * Pinned by running the same steps on base main d8b9a1e5 (before XDE-15), ORDIS_* env unset:
 * sha256 of JSON.stringify(toPublicSettings(loadSettings())) and of settings.json after saveSettings(loadSettings()),
 * with the temp userData path replaced by <USERDATA>.
 */
const BASE_PUBLIC = '471bd745c4ba8de2c2bbb8e943d575fb719e2bbfede32b107b4b347abbf00b28'
const BASE_SETTINGS_JSON = '765736933d84dda5256e7dffa0fe161b5412d4a3fd6264d5da54a233e96f619c'
const BASE_PUBLIC_KEYS = [
  'apiBaseUrl', 'model', 'temperature', 'localEnabled', 'localBackend', 'localProfile', 'localBaseUrl', 'localModel',
  'alwaysOnTop', 'clickThroughIdle', 'captionsEnabled', 'chatterFrequency', 'voiceOutEnabled', 'cephalonVoiceEnabled',
  'cephalonVoiceIntensity', 'voiceInEnabled', 'voiceInWhisperModel', 'voiceInReleased', 'hasApiKey', 'agentToolsEnabled',
  'agentFileRoots'
]

describe('character profile settings', async () => {
  const dir = await userData
  const settingsFile = join(dir, 'settings.json')
  const savedText = (): string => readFileSync(settingsFile, 'utf8').split(dir).join('<USERDATA>')
  beforeEach(() => {
    rmSync(settingsFile, { force: true })
    for (const key of Object.keys(process.env)) if (key.startsWith('ORDIS_')) delete process.env[key]
  })
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  it('OFF (fresh install): public settings and settings.json are byte-identical to base main', () => {
    const s = loadSettings()
    expect(Object.keys(toPublicSettings(s))).toEqual(BASE_PUBLIC_KEYS)
    expect(sha(JSON.stringify(toPublicSettings(s)))).toBe(BASE_PUBLIC)
    saveSettings(s)
    expect(sha(savedText())).toBe(BASE_SETTINGS_JSON)
  })

  it('OFF with the default profile stored explicitly normalises back to the base output', () => {
    writeFileSync(settingsFile, JSON.stringify({ characterProfilesEnabled: false, characterProfile: 'ordis' }))
    const s = loadSettings()
    expect('characterProfilesEnabled' in s).toBe(false)
    expect('characterProfile' in s).toBe(false)
    expect(sha(JSON.stringify(toPublicSettings(s)))).toBe(BASE_PUBLIC)
    saveSettings(s)
    expect(sha(savedText())).toBe(BASE_SETTINGS_JSON)
  })

  it('ON with a profile round-trips through settings.json and reaches PublicSettings', () => {
    writeFileSync(settingsFile, JSON.stringify({ characterProfilesEnabled: true, characterProfile: 'avatar' }))
    const s = loadSettings()
    expect(s.characterProfilesEnabled).toBe(true)
    expect(s.characterProfile).toBe('avatar')
    const pub = toPublicSettings(s)
    expect(pub.characterProfilesEnabled).toBe(true)
    expect(pub.characterProfile).toBe('avatar')
    saveSettings(s)
    const disk = JSON.parse(readFileSync(settingsFile, 'utf8')) as Record<string, unknown>
    expect(disk.characterProfilesEnabled).toBe(true)
    expect(disk.characterProfile).toBe('avatar')
  })

  it('invalid stored values fall back to off / ordis', () => {
    writeFileSync(settingsFile, JSON.stringify({ characterProfilesEnabled: 'yes', characterProfile: 'not-a-skin' }))
    const s = loadSettings()
    expect(sha(JSON.stringify(toPublicSettings(s)))).toBe(BASE_PUBLIC)
  })
})

describe('character profile wiring (source)', () => {
  const read = (p: string): string => readFileSync(join(process.cwd(), p), 'utf8')

  it('main applies the effective profile at startup and on settings:save', () => {
    const main = read('src/main/index.ts')
    expect(main).toMatch(/settings = loadSettings\(\)\n[^\n]*\n\s*setActiveCharacterProfile\(effectiveCharacterProfile\(/)
    expect(main).toMatch(/applyCharacterProfileSettings\(\s*next,/)
    expect((main.match(/setActiveCharacterProfile\(effectiveCharacterProfile\(settings\.characterProfilesEnabled, settings\.characterProfile\)\)/g) ?? []).length).toBe(2)
  })

  it('the overlay themes the avatar and tints the voice from the effective profile', () => {
    const overlay = read('src/renderer/src/overlay.ts')
    expect(overlay).toContain('new ProfileTheme(scene, document.documentElement.style)')
    expect(overlay).toContain('profileTheme.apply(effectiveCharacterProfile(settings.characterProfilesEnabled, settings.characterProfile))')
    expect(overlay).not.toMatch(/cephalonGraph\.apply\(cephalonGraphParams\(/)
  })

  it('the Settings window ships the switch off, with the profile picker disabled until it is on', () => {
    const html = read('src/renderer/settings.html')
    expect(html).toMatch(/<input id="characterProfilesEnabled" type="checkbox" \/>/)
    expect(html).toMatch(/<select id="characterProfile" disabled>/)
    for (const id of ['ordis', 'ship-cephalon', 'avatar']) expect(html).toContain('value="' + id + '"')
  })
})
