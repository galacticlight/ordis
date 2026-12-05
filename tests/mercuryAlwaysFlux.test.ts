import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SpeechQueue, type PlayHandle, type SpeechPcm } from '../src/shared/voice/speechQueue'
import {
  VoiceEnvelope,
  VOICE_ENVELOPE_FRAME_MS,
  clearsScheduledVoice,
  pcm16leToFloat32,
  rmsFrames,
  sampleRms
} from '../src/renderer/src/avatar/voiceEnvelope'
import {
  MERCURY_FLUX,
  applyMercuryDrive,
  mercuryFluxUniforms,
  speechDrive,
  wanderAmount,
  wanderRest
} from '../src/renderer/src/avatar/mercuryMotion'
import {
  chooseRenderPath,
  probeRaymarchProgram,
  requestedRenderPath,
  resetRenderPathLogForTests,
  type ProbeRendererLike
} from '../src/renderer/src/avatar/mercuryRenderPath'
import { MERCURY_MAX_STEPS, createMercuryVolume, mercuryVolumeMaterial } from '../src/renderer/src/avatar/mercuryRaymarch'
import { defaultMercuryBalls, integrateMercuryBall, type Vec3 } from '../src/renderer/src/avatar/mercuryField'

const root = process.cwd()
const RATE = 24_000
/** Same mapping as OrdisAvatar.gainVoiceAmp (MOTION.speakAmpGain = 5); kept local so this test needs no WebGL. */
const gain = (rms: number): number => Math.min(1, Math.max(0, rms) * 5)

/** A Kokoro-like sentence: 0.5 s of voiced tone, then 0.5 s of silence. */
function sentencePcm(seconds = 1, voicedFrac = 0.5, peak = 0.3): SpeechPcm {
  const n = Math.round(RATE * seconds)
  const pcm = new Int16Array(n)
  const voiced = Math.round(n * voicedFrac)
  for (let i = 0; i < voiced; i += 1) pcm[i] = Math.round(Math.sin((2 * Math.PI * 180 * i) / RATE) * peak * 32767)
  return { sampleRate: RATE, pcm }
}

/** What main sends on `ordis:voice` (src/main/index.ts onPlay) after IPC: little-endian PCM16 bytes. */
function ipcBytes(clip: SpeechPcm): Uint8Array {
  const buf = Buffer.from(clip.pcm.buffer, clip.pcm.byteOffset, clip.pcm.byteLength)
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
}

describe('voice RMS envelope', () => {
  it('tracks ~33 ms windows over a clip instead of one whole-clip RMS', () => {
    const samples = pcm16leToFloat32(ipcBytes(sentencePcm()))
    const frames = rmsFrames(samples, RATE)
    expect(frames.length).toBe(Math.ceil(samples.length / Math.round((RATE * VOICE_ENVELOPE_FRAME_MS) / 1000)))
    const env = new VoiceEnvelope()
    env.push(samples, RATE, 1000)
    const voiced = env.sample(1250)
    const silent = env.sample(1750)
    expect(voiced.active).toBe(true)
    expect(voiced.rms).toBeGreaterThan(0.2)
    expect(silent.active).toBe(true)
    expect(silent.rms).toBeLessThan(0.001)
    // The pre-fix whole-clip RMS is diluted by the silent half.
    expect(sampleRms(samples)).toBeLessThan(voiced.rms)
    expect(env.sample(2100)).toEqual({ rms: 0, active: false })
  })


  it("status 'idle' does not clear a scheduled voice envelope (QA F-2)", () => {
    // QA mutated setStatus to also clear on 'idle' and all 15 tests still passed
    // (RESULTS-merge-gate-pr14.md, F-2). Main sends 'idle' after queueing speech, so that
    // mutation brings the original bug back. This test must fail if 'idle' clears the envelope.
    const samples = pcm16leToFloat32(ipcBytes(sentencePcm(1, 1)))
    const env = new VoiceEnvelope()
    env.push(samples, RATE, 0)
    const apply = (status: string): void => {
      if (clearsScheduledVoice(status)) env.clear()
    }
    expect(clearsScheduledVoice('idle')).toBe(false)
    expect(clearsScheduledVoice('speaking')).toBe(false)
    expect(clearsScheduledVoice('thinking')).toBe(true)
    expect(clearsScheduledVoice('listening')).toBe(true)
    apply('idle')
    apply('speaking')
    expect(env.sample(200).active).toBe(true)
    expect(env.sample(200).rms).toBeGreaterThan(0)
    apply('thinking')
    expect(env.sample(200)).toEqual({ rms: 0, active: false })
  })

  it('schedules a clip that arrives during playback after the current one, and clear() stops it', () => {
    const a = pcm16leToFloat32(ipcBytes(sentencePcm(1, 1)))
    const env = new VoiceEnvelope()
    env.push(a, RATE, 0)
    env.push(a, RATE, 400)
    expect(env.remainingMs(400)).toBeCloseTo(1600, 0)
    expect(env.sample(1500).active).toBe(true)
    env.clear()
    expect(env.sample(1500)).toEqual({ rms: 0, active: false })
    // After clear, a new clip starts at its own receipt time.
    env.push(a, RATE, 1600)
    expect(env.sample(1650).active).toBe(true)
  })
})

describe('regression: queued sentence playback drives the mercury speaking uniform', () => {
  it('SpeechQueue onPlay -> ordis:voice bytes -> envelope -> speechDrive -> uSpeak/uFlux, while status is idle', async () => {
    const plays: Array<() => void> = []
    const payloads: Array<{ sampleRate: number; pcm: Uint8Array; at: number }> = []
    let clock = 0
    const queue = new SpeechQueue({
      synth: () => Promise.resolve(sentencePcm()),
      play: (): PlayHandle => {
        let finish = (): void => undefined
        const done = new Promise<void>((resolve) => {
          finish = resolve
        })
        plays.push(finish)
        return { done, stop: () => finish() }
      },
      // Mirrors src/main/index.ts onPlay: one payload per played batch.
      onPlay: ({ pcm }) => payloads.push({ sampleRate: pcm.sampleRate, pcm: ipcBytes(pcm), at: clock })
    })
    queue.enqueue('First sentence.')
    await vi.waitFor(() => expect(payloads.length).toBeGreaterThanOrEqual(1))
    // Streamed reply: the next sentence is queued while the first one plays.
    queue.enqueue('Second sentence.')

    // Main has already sent status 'idle' (src/main/index.ts runChat) by the time audio plays.
    const status = 'idle'
    const env = new VoiceEnvelope()
    const mat = mercuryVolumeMaterial(createMercuryVolume())
    const drive = (nowMs: number) => {
      const v = env.sample(nowMs)
      return speechDrive(status, v.active, gain(v.rms), 0)
    }

    // Pre-fix behaviour: status-only gating ignores the voice entirely.
    const before = speechDrive(status, false, 0, 0)
    applyMercuryDrive(mat.uniforms, mercuryFluxUniforms(before), 0)
    expect(mat.uniforms.uSpeak!.value).toBe(0)

    const first = payloads[0]!
    env.push(pcm16leToFloat32(first.pcm), first.sampleRate, first.at)
    const d = drive(first.at + 200)
    expect(d.speaking).toBe(true)
    expect(d.amp).toBeGreaterThan(0.5)
    applyMercuryDrive(mat.uniforms, mercuryFluxUniforms(d), 1)
    expect(mat.uniforms.uSpeak!.value).toBeGreaterThan(0.5)
    expect(mat.uniforms.uFlux!.value as number).toBeGreaterThan(MERCURY_FLUX.idleAmp)

    // Next sentence: the queue plays it after the first finishes; its payload drives the core too.
    clock = 1000
    plays[0]!()
    await vi.waitFor(() => expect(payloads.length).toBeGreaterThanOrEqual(2))
    const second = payloads[1]!
    env.push(pcm16leToFloat32(second.pcm), second.sampleRate, second.at)
    expect(drive(1200).speaking).toBe(true)
    expect(drive(1200).amp).toBeGreaterThan(0.5)
    plays[1]?.()
    await queue.idle()
    // After the last clip, the drive settles back to idle flux.
    const settled = drive(5000)
    expect(settled.speaking).toBe(false)
    applyMercuryDrive(mat.uniforms, mercuryFluxUniforms(settled), 2)
    expect(mat.uniforms.uSpeak!.value).toBe(0)
    expect(mat.uniforms.uFlux!.value).toBe(MERCURY_FLUX.idleAmp)
  })

  it('the avatar and overlay are wired to that path', () => {
    const avatar = readFileSync(join(root, 'src/renderer/src/avatar/OrdisAvatar.ts'), 'utf8')
    expect(avatar).toContain('this.voice.sample(performance.now())')
    expect(avatar).toContain('speechDrive(this.status, voiceNow.active')
    expect(avatar).toContain('applyMercuryDrive(uniforms, flux, this.fluxTime)')
    expect(avatar).toContain('clearsScheduledVoice(status)')
    expect(avatar).toContain('this.voice.clear()')
    expect(avatar).not.toMatch(/raymarchRippleAmp\(life, held, this\.status === 'speaking'/)
    const setStatus = avatar.match(/setStatus\(status: CompanionStatus\): void \{[\s\S]*?\n {2}\}/)?.[0]
    expect(setStatus).toBeTruthy()
    expect(setStatus).toContain('clearsScheduledVoice(status)')
    expect(setStatus).toContain('this.voice.clear()')
    expect(setStatus).not.toMatch(/status === 'idle'/)

    const overlay = readFileSync(join(root, 'src/renderer/src/overlay.ts'), 'utf8')
    expect(overlay).toContain('scene.pushVoice(samples, sampleRate)')
    expect(overlay).toContain('scene.pushVoice(next.getChannelData(0), next.sampleRate)')
  })
})

describe('always-on liquid flux', () => {
  it('idle is never static: flux amplitude > 0 and the lobes keep moving', () => {
    const idle = { speaking: false, amp: 0 }
    expect(mercuryFluxUniforms(idle).flux).toBeGreaterThan(0)
    expect(mercuryFluxUniforms(idle).fluxRate).toBeGreaterThan(0)
    const balls = defaultMercuryBalls().map((b) => ({ pos: { ...b.rest }, vel: { x: 0, y: 0, z: 0 }, rest: b.rest }))
    const params = { viscosity: 5.6, restore: 1.6, noiseSpeed: 0.055 * 0.4, bounds: 0.18 }
    const snaps: Vec3[][] = []
    const dt = 1 / 30
    for (let f = 0; f <= 30 * 12; f += 1) {
      const t = f * dt
      balls.forEach((b, i) => integrateMercuryBall(b.pos, b.vel, wanderRest(b.rest, i, t, wanderAmount(idle)), t, dt, params))
      if (f % 30 === 0) snaps.push(balls.map((b) => ({ ...b.pos })))
    }
    // Every 1 s window, at least one lobe moved more than 1 mm of object space: never a still frame.
    for (let s = 2; s < snaps.length; s += 1) {
      const moved = Math.max(
        ...snaps[s]!.map((p, i) => Math.hypot(p.x - snaps[s - 1]![i]!.x, p.y - snaps[s - 1]![i]!.y, p.z - snaps[s - 1]![i]!.z))
      )
      expect(moved).toBeGreaterThan(0.001)
    }
    // Bounded: wander stays subtle (no spin, no runaway).
    for (const snap of snaps) for (const p of snap) expect(Math.hypot(p.x, p.y, p.z)).toBeLessThanOrEqual(0.18 + 1e-9)
  })

  it('speech deepens the flux on top of idle', () => {
    const speak = mercuryFluxUniforms({ speaking: true, amp: 0.8 })
    const idle = mercuryFluxUniforms({ speaking: false, amp: 0.8 })
    expect(speak.flux).toBeGreaterThan(idle.flux)
    expect(speak.fluxRate).toBeGreaterThan(idle.fluxRate)
    expect(idle.speak).toBe(0)
  })

  it('the raymarch shader displaces the field with the flux and caps march steps', () => {
    const mat = mercuryVolumeMaterial(createMercuryVolume())
    expect(mat.fragmentShader).toContain('if (d < 0.06) d -= fluxDisp(p);')
    expect(mat.fragmentShader).toContain(`for (int i = 0; i < ${MERCURY_MAX_STEPS}; i++)`)
    expect(mat.fragmentShader).toContain('t += max(d * 0.8, 0.0015);')
    expect(mat.uniforms.uFlux!.value).toBeGreaterThan(0)
    expect(mat.uniforms.uSpeak).toBeDefined()
    expect(MERCURY_MAX_STEPS).toBeLessThanOrEqual(72)
  })
})

describe('raymarch is the default; mesh only on runtime GL failure', () => {
  afterEach(() => resetRenderPathLogForTests())

  function mockRenderer(mode: 'ok' | 'link-fail' | 'diag-fail' | 'throw' | 'no-program'): ProbeRendererLike & { compiled: number } {
    const r = {
      compiled: 0,
      debug: { checkShaderErrors: false, onShaderError: null as ProbeRendererLike['debug']['onShaderError'] },
      compile: () => {
        r.compiled += 1
        if (mode === 'throw') throw new Error('context lost')
      },
      properties: {
        get: () => {
          if (mode === 'no-program') return {}
          return {
            currentProgram: {
              diagnostics: mode === 'diag-fail' ? { runnable: false, programLog: 'ERROR: 0:1' } : undefined,
              getUniforms: () => {
                // three calls debug.onShaderError from onFirstUse when LINK_STATUS is false.
                if (mode === 'link-fail') (r.debug.onShaderError as unknown as () => void)?.()
                return {}
              }
            }
          }
        }
      }
    }
    return r as unknown as ProbeRendererLike & { compiled: number }
  }

  it('defaults to raymarch; ?mercury=mesh forces mesh', () => {
    expect(requestedRenderPath('')).toBe('raymarch')
    expect(requestedRenderPath('?mercury=raymarch')).toBe('raymarch')
    expect(requestedRenderPath('?mercury=mesh')).toBe('mesh')
  })

  it('keeps raymarch when WebGL2 and the program are fine', () => {
    const r = mockRenderer('ok')
    const log = vi.fn()
    const out = chooseRenderPath('raymarch', true, () => probeRaymarchProgram(r, {}, {}, {}, {}), log)
    expect(out).toEqual({ path: 'raymarch', reason: null })
    expect(log).not.toHaveBeenCalled()
    expect(r.debug.checkShaderErrors).toBe(false) // restored
    expect(r.debug.onShaderError).toBeNull()
  })

  it.each(['link-fail', 'diag-fail', 'throw', 'no-program'] as const)('falls back to mesh when the shader %s', (mode) => {
    const r = mockRenderer(mode)
    const log = vi.fn()
    const out = chooseRenderPath('raymarch', true, () => probeRaymarchProgram(r, {}, {}, {}, {}), log)
    expect(out.path).toBe('mesh')
    expect(out.reason).toBeTruthy()
    expect(log).toHaveBeenCalledTimes(1)
    expect(log.mock.calls[0]![0]).toContain('falling back to the mesh sphere')
  })

  it('falls back without probing when WebGL2 is unavailable, and logs only once', () => {
    const r = mockRenderer('ok')
    const log = vi.fn()
    expect(chooseRenderPath('raymarch', false, () => probeRaymarchProgram(r, {}, {}, {}, {}), log).path).toBe('mesh')
    expect(chooseRenderPath('raymarch', false, () => probeRaymarchProgram(r, {}, {}, {}, {}), log).path).toBe('mesh')
    expect(r.compiled).toBe(0)
    expect(log).toHaveBeenCalledTimes(1)
    expect(log.mock.calls[0]![0]).toContain('WebGL2 is unavailable')
  })

  it('OrdisAvatar runs the probe at construction', () => {
    const avatar = readFileSync(join(root, 'src/renderer/src/avatar/OrdisAvatar.ts'), 'utf8')
    expect(avatar).toContain('chooseRenderPath(requested, isWebGL2Context(this.renderer.getContext())')
    expect(avatar).toContain('probeRaymarchProgram(')
  })
})
