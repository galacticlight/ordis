import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { DEFAULT_SETTINGS } from '@shared/types'
import { effectiveVoiceIn, micPermissionAllowed, VOICE_IN_RELEASED } from '@shared/voice/policy'

const read = (p: string): string => readFileSync(join(process.cwd(), p), 'utf8')

describe('G6 release gate (mic stays off until the Operator decides)', () => {
  it('ships unreleased with voice-in off by default', () => {
    expect(VOICE_IN_RELEASED).toBe(false)
    expect(DEFAULT_SETTINGS.voiceInEnabled).toBe(false)
  })

  it('cannot turn voice-in on while unreleased', () => {
    expect(effectiveVoiceIn(true)).toBe(false)
    expect(effectiveVoiceIn('true')).toBe(false)
    expect(effectiveVoiceIn(false, true)).toBe(false)
    expect(effectiveVoiceIn(true, true)).toBe(true)
    expect(effectiveVoiceIn('true', true)).toBe(false)
  })

  it('denies every mic permission while unreleased', () => {
    for (const pttActive of [true, false]) {
      expect(
        micPermissionAllowed({ permission: 'media', mediaTypes: ['audio'], fromOverlay: true, voiceInEnabled: true, pttActive })
      ).toBe(false)
    }
  })

  it('when released, allows audio-only media from the overlay during a hold only', () => {
    const base = { permission: 'media', mediaTypes: ['audio'], fromOverlay: true, voiceInEnabled: true, pttActive: true, released: true }
    expect(micPermissionAllowed(base)).toBe(true)
    expect(micPermissionAllowed({ ...base, pttActive: false })).toBe(false)
    expect(micPermissionAllowed({ ...base, fromOverlay: false })).toBe(false)
    expect(micPermissionAllowed({ ...base, voiceInEnabled: false })).toBe(false)
    expect(micPermissionAllowed({ ...base, mediaTypes: ['audio', 'video'] })).toBe(false)
    expect(micPermissionAllowed({ ...base, mediaTypes: ['video'] })).toBe(false)
    expect(micPermissionAllowed({ ...base, mediaTypes: [] })).toBe(false)
    expect(micPermissionAllowed({ ...base, permission: 'notifications' })).toBe(false)
    expect(micPermissionAllowed({ ...base, permission: 'display-capture' })).toBe(false)
  })

  // Present from the wiring commit onward; skipped on the earlier core-only commit.
  it.skipIf(!read('src/main/store.ts').includes('effectiveVoiceIn(base.voiceInEnabled)'))(
    'routes every voiceInEnabled write and the permission handler through the gate',
    () => {
    const store = read('src/main/store.ts')
    const main = read('src/main/index.ts')
    expect(store).toContain('base.voiceInEnabled = effectiveVoiceIn(base.voiceInEnabled)')
    expect(store).toContain('voiceInEnabled: effectiveVoiceIn(next.voiceInEnabled)')
    expect(store).toContain('voiceInEnabled: effectiveVoiceIn(settings.voiceInEnabled)')
    expect(main).toMatch(/next\.voiceInEnabled = effectiveVoiceIn\(/)
    expect(main).toContain('micPermissionAllowed({')
    expect(main).not.toMatch(/voiceInEnabled\s*=\s*true/)
  })

  it('keeps the README no-mic promise (changing it is the Operator decision)', () => {
    expect(read('README.md')).toContain('No mic, no Web Speech')
  })
})
