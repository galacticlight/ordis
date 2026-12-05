/**
 * Cephalon voice-effect config and a short, slip-only flutter.
 *
 * The warble itself is a WebAudio node graph in the renderer (cephalonGraph.ts).
 * This module is pure: parameter scaling, settings clamps, and an optional
 * sub-300 ms flutter applied only to a theatrical ALL-CAPS "...uh," span.
 * Safety-relevant speech is never fluttered. No I/O, no Web Audio, no network.
 */
import { hasTheatricalSlip, theatricalSlipPattern } from '../personality/traps'
import { float32ToInt16, int16ToFloat32 } from './wav'

/** Fixed graph and flutter values. Intensity (0..1) scales the depths and mixes. */
export const CEPHALON_VOICE = {
  defaultEnabled: true,
  defaultIntensity: 0.5,
  /** Chorus midpoint. Depth at intensity 1 is ±3 ms, so the delay stays in 2–8 ms. */
  chorusDelaySec: 0.005,
  chorusDepthSec: 0.003,
  chorusLfoHz: 0.35,
  vibratoHz: 5.5,
  vibratoCents: 20,
  tremoloHz: 4.5,
  tremoloDepth: 0.07,
  presenceHz: 2100,
  presenceQ: 0.9,
  presenceGainDb: 2.5,
  shelfHz: 4000,
  shelfGainDb: 1.5,
  /** Wet share of the chorus path at intensity 1. Dry is the complement. */
  wetAtFull: 0.45,
  slipGlitchMaxMs: 300,
  /** Hold-sample period for the mild flutter (not a full-buffer loop). */
  slipHoldEvery: 5,
  slipQuantSteps: 32,
  slipWetMin: 0.35,
  slipWetSpan: 0.4,
  slipGrainMs: 12
} as const

export function clampCephalonIntensity(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return CEPHALON_VOICE.defaultIntensity
  if (value < 0) return 0
  if (value > 1) return 1
  return value
}

export function parseCephalonVoiceEnabled(value: unknown): boolean {
  return typeof value === 'boolean' ? value : CEPHALON_VOICE.defaultEnabled
}

export function cephalonEffectActive(enabled: unknown, intensity: unknown): boolean {
  return parseCephalonVoiceEnabled(enabled) && clampCephalonIntensity(intensity) > 0
}

export interface CephalonGraphParams {
  intensity: number
  chorusDelaySec: number
  chorusDepthSec: number
  chorusLfoHz: number
  vibratoHz: number
  vibratoCents: number
  tremoloHz: number
  tremoloDepth: number
  presenceHz: number
  presenceQ: number
  presenceGainDb: number
  shelfHz: number
  shelfGainDb: number
  wet: number
  dry: number
}

export function cephalonGraphParams(intensity: unknown): CephalonGraphParams {
  const i = clampCephalonIntensity(intensity)
  const wet = CEPHALON_VOICE.wetAtFull * i
  return {
    intensity: i,
    chorusDelaySec: CEPHALON_VOICE.chorusDelaySec,
    chorusDepthSec: CEPHALON_VOICE.chorusDepthSec * i,
    chorusLfoHz: CEPHALON_VOICE.chorusLfoHz,
    vibratoHz: CEPHALON_VOICE.vibratoHz,
    vibratoCents: CEPHALON_VOICE.vibratoCents * i,
    tremoloHz: CEPHALON_VOICE.tremoloHz,
    tremoloDepth: CEPHALON_VOICE.tremoloDepth * i,
    presenceHz: CEPHALON_VOICE.presenceHz,
    presenceQ: CEPHALON_VOICE.presenceQ,
    presenceGainDb: CEPHALON_VOICE.presenceGainDb * i,
    shelfHz: CEPHALON_VOICE.shelfHz,
    shelfGainDb: CEPHALON_VOICE.shelfGainDb * i,
    wet,
    dry: 1 - wet
  }
}

/**
 * Habitat confirmations, timers, reminders, errors, and offline honesty must never
 * receive the slip flutter, even if a model slipped a caps outburst into one.
 */
export function isSafetySpeech(text: string): boolean {
  return (
    /\b(forget(?:ting)?|delete|deleted|timer|reminder|cancelled|postponed|rescheduled|snooze)\b/i.test(text) ||
    /\b(can't answer that|cannot answer that|live link failed|there is no pending)\b/i.test(text) ||
    /\b(muted, operator|voice restored|shall ordis cancel|keep it|kept, operator)\b/i.test(text) ||
    /Ordis will chime/i.test(text) ||
    /matching habitat note/i.test(text)
  )
}

export interface SlipGlitchSpan {
  start: number
  length: number
}

export function slipGlitchSpan(text: string, sampleRate: number, sampleCount: number): SlipGlitchSpan | null {
  if (!hasTheatricalSlip(text) || isSafetySpeech(text) || sampleRate < 1 || sampleCount <= 0) {
    return null
  }
  const match = theatricalSlipPattern().exec(text)
  if (!match) return null
  const start = Math.floor((match.index / Math.max(1, text.length)) * sampleCount)
  const raw = Math.floor((match[0].length / Math.max(1, text.length)) * sampleCount)
  const maxLen = Math.max(1, Math.floor((CEPHALON_VOICE.slipGlitchMaxMs / 1000) * sampleRate))
  const length = Math.max(1, Math.min(maxLen, raw, sampleCount - start))
  if (start < 0 || start >= sampleCount) return null
  return { start, length }
}

/** Apply the short flutter in place of a copy. Returns the original buffer when the span is skipped. */
export function applySlipGlitch(pcm: Int16Array, sampleRate: number, text: string, intensity: unknown): Int16Array {
  const amount = clampCephalonIntensity(intensity)
  const span = slipGlitchSpan(text, sampleRate, pcm.length)
  if (!span || amount <= 0) return pcm
  const floats = int16ToFloat32(pcm)
  const grain = Math.min(span.length, Math.floor((sampleRate * CEPHALON_VOICE.slipGrainMs) / 1000))
  if (grain > 8 && span.length >= grain * 2) {
    for (let k = 0; k < grain; k++) {
      floats[span.start + grain + k] = floats[span.start + k]!
    }
  }
  const hold = CEPHALON_VOICE.slipHoldEvery
  const steps = CEPHALON_VOICE.slipQuantSteps
  const wet = CEPHALON_VOICE.slipWetMin + CEPHALON_VOICE.slipWetSpan * amount
  let held = 0
  for (let k = 0; k < span.length; k++) {
    const idx = span.start + k
    const dry = floats[idx]!
    if (k % hold === 0) held = dry
    const crushed = Math.round(held * steps) / steps
    const mixed = dry * (1 - wet) + crushed * wet
    floats[idx] = Math.max(-1, Math.min(1, Number.isFinite(mixed) ? mixed : 0))
  }
  return float32ToInt16(floats)
}
