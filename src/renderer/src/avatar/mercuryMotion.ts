/**
 * Always-on liquid flux and speech drive for the mercury core.
 *
 * Idle: a slow, subtle but always-moving surface flux plus a quasi-periodic wander of the
 * blob lobes (not a spin: each lobe drifts on incommensurate sines around its rest point).
 * Speaking: the same flux runs faster and deeper with the live voice amp, and the RMS-driven
 * event-horizon ripples (OrdisAvatar) ride on top, then settle back to the idle flux.
 *
 * Pure helpers; no GL. Imported by OrdisAvatar, so this module must not import it.
 */
import type { Vec3 } from './mercuryField'

export const MERCURY_FLUX = {
  /** Surface displacement amplitude at idle (object units; the core radius is ~0.16). */
  idleAmp: 0.0045,
  /** Extra displacement per unit voice amp while speaking. */
  speakAmpBoost: 0.0075,
  /** Flux phase rate (1/s) at idle and the extra rate per unit voice amp. */
  idleSpeed: 0.55,
  speakSpeedBoost: 0.9,
  /** Lobe wander radius (object units) at idle and extra per unit voice amp. */
  wanderIdle: 0.016,
  wanderSpeakBoost: 0.012,
  /** Incommensurate wander periods (s) so the motion never loops visibly. */
  wanderPeriods: [11.3, 7.9, 17.1] as const
} as const

export type SpeechDrive = { speaking: boolean; amp: number }

/**
 * Speech is detected from the voice actually playing, not only from the companion status:
 * main sets status 'idle' right after queueing speech (src/main/index.ts), so status alone
 * is 'idle' for most of the audible reply.
 */
export function speechDrive(status: string, voiceActive: boolean, liveAmp: number, heldAmp: number): SpeechDrive {
  const speaking = status === 'speaking' || voiceActive
  const amp = Math.min(1, Math.max(0, Math.max(liveAmp, heldAmp)))
  return { speaking, amp: speaking || amp > 0 ? amp : 0 }
}

export type FluxUniforms = { flux: number; fluxRate: number; speak: number }

export function mercuryFluxUniforms(drive: SpeechDrive): FluxUniforms {
  const a = drive.speaking ? drive.amp : 0
  return {
    flux: MERCURY_FLUX.idleAmp + MERCURY_FLUX.speakAmpBoost * a,
    fluxRate: MERCURY_FLUX.idleSpeed + MERCURY_FLUX.speakSpeedBoost * a,
    speak: a
  }
}

/** Wandered rest point for lobe `index` at time t. Never static, bounded by `amount`. */
export function wanderRest(rest: Vec3, index: number, t: number, amount: number): Vec3 {
  const [pa, pb, pc] = MERCURY_FLUX.wanderPeriods
  const k = index * 1.618
  const tau = Math.PI * 2
  const scale = index === 0 ? 0.45 : 1
  return {
    x: rest.x + Math.sin((t * tau) / pa + k) * amount * scale,
    y: rest.y + Math.sin((t * tau) / pb + k * 1.7 + 0.9) * amount * scale * 0.8,
    z: rest.z + Math.sin((t * tau) / pc + k * 2.3 + 2.1) * amount * scale
  }
}

export function wanderAmount(drive: SpeechDrive): number {
  return MERCURY_FLUX.wanderIdle + MERCURY_FLUX.wanderSpeakBoost * (drive.speaking ? drive.amp : 0)
}

type UniformMap = Record<string, { value: unknown } | undefined>

/** Write the flux and speech uniforms the raymarch shader reads (uFlux, uFluxTime, uSpeak). */
export function applyMercuryDrive(uniforms: UniformMap, flux: FluxUniforms, fluxTime: number): void {
  if (uniforms.uFlux) uniforms.uFlux.value = flux.flux
  if (uniforms.uFluxTime) uniforms.uFluxTime.value = fluxTime
  if (uniforms.uSpeak) uniforms.uSpeak.value = flux.speak
}
