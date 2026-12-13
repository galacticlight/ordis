import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  CEPHALON_VOICE,
  applySlipGlitch,
  cephalonEffectActive,
  cephalonGraphParams,
  clampCephalonIntensity,
  isSafetySpeech,
  parseCephalonVoiceEnabled,
  slipGlitchSpan
} from '@shared/audio/cephalonVoice'
import { DEFAULT_SETTINGS } from '@shared/types'
import { toPublicSettings } from '../src/main/store'

const root = process.cwd()
const SLIP =
  'Tedious, is it not, Operator? Ordis would enjoy SCRAPPING THIS ...uh, tidying it, but sadly this... clutter still serves you and your projects. A necessary evil.'

describe('cephalon voice settings defaults', () => {
  it('is on at intensity 0.5, and clamps intensity to 0..1', () => {
    expect(DEFAULT_SETTINGS.cephalonVoiceEnabled).toBe(true)
    expect(DEFAULT_SETTINGS.cephalonVoiceIntensity).toBe(CEPHALON_VOICE.defaultIntensity)
    expect(DEFAULT_SETTINGS.cephalonVoiceIntensity).toBe(0.5)
    expect(parseCephalonVoiceEnabled(undefined)).toBe(true)
    expect(parseCephalonVoiceEnabled(false)).toBe(false)
    expect(clampCephalonIntensity(undefined)).toBe(0.5)
    expect(clampCephalonIntensity(-2)).toBe(0)
    expect(clampCephalonIntensity(2)).toBe(1)
    expect(clampCephalonIntensity(0.25)).toBe(0.25)
    expect(cephalonEffectActive(true, 0.5)).toBe(true)
    expect(cephalonEffectActive(true, 0)).toBe(false)
    expect(cephalonEffectActive(false, 1)).toBe(false)
  })

  it('includes the effect in public settings', () => {
    const pub = toPublicSettings(DEFAULT_SETTINGS)
    expect(pub.cephalonVoiceEnabled).toBe(true)
    expect(pub.cephalonVoiceIntensity).toBe(0.5)
  })
})

describe('cephalon graph config', () => {
  it('keeps chorus delay in 2–8 ms at full intensity and scales depths with intensity', () => {
    const full = cephalonGraphParams(1)
    const lo = full.chorusDelaySec - full.chorusDepthSec
    const hi = full.chorusDelaySec + full.chorusDepthSec
    expect(full.chorusDelaySec).toBeCloseTo(0.005, 6)
    expect(lo).toBeCloseTo(0.002, 6)
    expect(hi).toBeCloseTo(0.008, 6)
    expect(full.chorusLfoHz).toBe(0.35)
    expect(full.vibratoHz).toBe(5.5)
    expect(full.vibratoCents).toBe(20)
    expect(full.tremoloHz).toBe(4.5)
    expect(full.tremoloDepth).toBeCloseTo(0.07, 6)
    expect(full.presenceHz).toBe(2100)
    expect(full.shelfHz).toBe(4000)
    expect(full.wet + full.dry).toBeCloseTo(1, 6)

    const half = cephalonGraphParams(0.5)
    expect(half.chorusDepthSec).toBeCloseTo(full.chorusDepthSec * 0.5, 6)
    expect(half.vibratoCents).toBeCloseTo(10, 6)
    expect(half.tremoloDepth).toBeCloseTo(0.035, 6)
    expect(half.wet).toBeCloseTo(full.wet * 0.5, 6)

    const zero = cephalonGraphParams(0)
    expect(zero.chorusDepthSec).toBe(0)
    expect(zero.vibratoCents).toBe(0)
    expect(zero.tremoloDepth).toBe(0)
    expect(zero.wet).toBe(0)
    expect(zero.dry).toBe(1)
  })
})

describe('slip flutter', () => {
  it('spans only a theatrical caps slip and stays under 300 ms', () => {
    const sr = 24000
    const count = sr * 4
    const span = slipGlitchSpan(SLIP, sr, count)
    expect(span).not.toBeNull()
    expect(span!.length).toBeLessThanOrEqual(Math.floor((CEPHALON_VOICE.slipGlitchMaxMs / 1000) * sr))
    expect(span!.start + span!.length).toBeLessThanOrEqual(count)
  })

  it('never marks safety-relevant speech', () => {
    const sr = 24000
    const count = sr
    const safety = [
      'If Ordis holds a matching habitat note, it will be released, Operator. Name one, and that memory is cleared.',
      'It is done, Operator. Ordis will chime in 5 minutes.',
      'A reminder to stretch is set at 3:00 PM, Operator.',
      "Ordis can't answer that offline. Add a Harbor key or start a local model.",
      'Cancelled, Operator. Ordis has released that timer.',
      'Muted, Operator. Steward TTS stays quiet until you unmute.'
    ]
    for (const line of safety) {
      expect(isSafetySpeech(line)).toBe(true)
      expect(slipGlitchSpan(line, sr, count)).toBeNull()
    }
    const slippedSafety =
      'A reminder is set, Operator. Ordis would enjoy SCRAPPING THIS ...uh, starting the timer.'
    expect(isSafetySpeech(slippedSafety)).toBe(true)
    expect(slipGlitchSpan(slippedSafety, sr, count)).toBeNull()
    expect(slipGlitchSpan('Welcome back, Operator. Integrity is holding. Wonderful.', sr, count)).toBeNull()
  })

  it('rewrites only the slip span and leaves length and safety clips unchanged', () => {
    const sr = 24000
    const sine = new Int16Array(sr)
    for (let i = 0; i < sine.length; i++) sine[i] = Math.round(Math.sin((2 * Math.PI * 440 * i) / sr) * 16000)
    const untouched = applySlipGlitch(sine, sr, 'It is done, Operator. Ordis will chime in 5 minutes.', 0.5)
    expect(untouched).toBe(sine)

    const slipped = applySlipGlitch(sine, sr, SLIP, 0.5)
    expect(slipped).not.toBe(sine)
    expect(slipped.length).toBe(sine.length)
    const span = slipGlitchSpan(SLIP, sr, sine.length)!
    if (span.start > 0) expect(Array.from(slipped.slice(0, span.start))).toEqual(Array.from(sine.slice(0, span.start)))
    const after = span.start + span.length
    if (after < sine.length) expect(Array.from(slipped.slice(after))).toEqual(Array.from(sine.slice(after)))
    expect(Array.from(slipped.slice(span.start, after))).not.toEqual(Array.from(sine.slice(span.start, after)))
    for (const s of slipped) expect(Number.isFinite(s)).toBe(true)
  })
})

describe('cephalon wiring', () => {
  it('keeps the effect out of the cube-seal files and on the playback path', () => {
    const overlay = readFileSync(join(root, 'src/renderer/src/overlay.ts'), 'utf8')
    const main = readFileSync(join(root, 'src/main/index.ts'), 'utf8')
    const html = readFileSync(join(root, 'src/renderer/settings.html'), 'utf8')
    const settings = readFileSync(join(root, 'src/renderer/src/settings.ts'), 'utf8')
    const avatar = readFileSync(join(root, 'src/renderer/src/avatar/OrdisAvatar.ts'), 'utf8')
    const css = readFileSync(join(root, 'src/renderer/src/overlay.css'), 'utf8')
    expect(overlay).toContain('graphFor(ac).attach(src)')
    expect(overlay).toContain('scene.pushVoice(next.getChannelData(0), next.sampleRate)')
    expect(overlay).toContain('scene.pushVoice(samples, sampleRate)')
    expect(overlay).toContain('onVoiceStop')
    const routing = readFileSync(join(root, 'src/main/speechRouting.ts'), 'utf8')
    expect(main).toContain('startRendererTimedPlayback')
    expect(main).toContain('startOsPlayback')
    expect(main).toContain('applyVoiceEffect(')
    expect(routing).toContain('applySlipGlitch')
    expect(routing).toContain("'ordis:voice-stop'")
    expect(html).toMatch(/id="cephalonVoiceEnabled"[^>]*checked/)
    expect(html).toMatch(/id="cephalonVoiceIntensity"[^>]*value="50"/)
    expect(settings).toContain('cephalonVoiceEnabled: cephalonVoiceEnabled.checked')
    expect(avatar).not.toContain('cephalonGraph')
    expect(css).not.toContain('cephalon')
  })
})
