import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { LOCAL_BACKEND_BASE_URLS } from '@shared/llm/localEndpoint'
import { setupNoticeText, shouldShowSetupNotice } from '@shared/setupNotice'
import { DEFAULT_SETTINGS } from '@shared/types'
import { isClean } from '@shared/personality/traps'

const base = { shown: false, hasApiKey: false, localEnabled: true, localReachable: false }

describe('first-run setup notice', () => {
  it('shows only when never shown, no Harbor key, and no reachable local server', () => {
    expect(shouldShowSetupNotice(base)).toBe(true)
    expect(shouldShowSetupNotice({ ...base, localEnabled: false })).toBe(true)
    expect(shouldShowSetupNotice({ ...base, shown: true })).toBe(false)
    expect(shouldShowSetupNotice({ ...base, hasApiKey: true })).toBe(false)
    expect(shouldShowSetupNotice({ ...base, localReachable: true })).toBe(false)
    // Local disabled means a reachable server is irrelevant: still no tier.
    expect(shouldShowSetupNotice({ ...base, localEnabled: false, localReachable: true })).toBe(true)
  })

  it('is two short lines, Harbor then Local, with the address the local tier dials', () => {
    const lines = setupNoticeText().split('\n')
    expect(lines).toHaveLength(2)
    expect(lines[0]).toMatch(/^Harbor: Settings \(Cmd\+,\)/)
    expect(lines[0]).toMatch(/xAI key/)
    expect(lines[1]).toMatch(/^Local: llama-server on 127\.0\.0\.1:9931\.$/)
    expect(LOCAL_BACKEND_BASE_URLS.llamacpp).toContain('127.0.0.1:9931')
    expect(setupNoticeText().length).toBeLessThanOrEqual(90)
    expect(isClean(setupNoticeText())).toBe(true)
  })

  it('is persisted: default false, kept by the settings loader as a boolean', () => {
    expect(DEFAULT_SETTINGS.setupNoticeShown).toBe(false)
    const store = readFileSync(join(process.cwd(), 'src/main/store.ts'), 'utf8')
    expect(store).toContain('base.setupNoticeShown = base.setupNoticeShown === true')
  })

  it('is wired as a caption only: no speech, marked shown only when the overlay is woken', () => {
    const main = readFileSync(join(process.cwd(), 'src/main/index.ts'), 'utf8')
    const fn = main.slice(main.indexOf('async function maybeShowSetupNotice'), main.indexOf('function setInteractive('))
    expect(fn).toContain("sendOverlay('ordis:chunk', { type: 'done', value: setupNoticeText() })")
    expect(fn).not.toMatch(/speak\(/)
    expect(main).toMatch(/overlay:ready[\s\S]*?void maybeShowSetupNotice\(\)/)
    expect(main).toMatch(/if \(next\) \{\n\s+markSetupNoticeSeen\(\)/)
  })
})
