/**
 * Shared runtime plumbing for the persona replacement forms (AvatarPersonaForm, MossVerdinForm):
 * the form state names, the voice-drive envelope, the status mapping and small DOM helpers.
 * Pure TypeScript + voiceEnvelope.ts (no three import), so it is unit-testable in Node.
 */
import type { CompanionStatus } from '../../../../shared/types'
import { VoiceEnvelope, clearsScheduledVoice, sampleRms } from '../voiceEnvelope'
import { FORM_STATES, type FormState, type TierName } from './formGovernor'

export type { FormState, TierName }
export { FORM_STATES }

export function isFormState(value: unknown): value is FormState {
  return typeof value === 'string' && (FORM_STATES as readonly string[]).includes(value)
}

export interface PersonaFormOptions {
  /** Governor ceiling. Default 'low'. */
  tier?: TierName
  /** Lock the tier (governor never changes it). Default false: the governor may step down from 'tier'. */
  locked?: boolean
  /** Transparent, premultiplied output (overlay). Default true. */
  alpha?: boolean
  /** Initial state. Default 'idle'. */
  state?: FormState
  /** QA only: pin the clock at t seconds and snap state weights (deterministic stills). */
  freeze?: number | null
  /** Use the synthetic speech cadence while speaking without a voice drive. Default true. */
  syntheticSpeech?: boolean
  /** Keep the drawing buffer readable after compositing (preview screenshots). Default false. */
  preserveDrawingBuffer?: boolean
  /** Listen to window resize and refit. Default true (preview); the overlay host calls resize() itself. */
  autoResize?: boolean
  /** Canvas CSS size in px. Default: the canvas client size. */
  width?: number
  height?: number
}

/** The surface both replacement forms expose (and that the persona host routes calls to). */
export interface PersonaForm {
  setStatus(status: CompanionStatus): void
  setState(state: FormState): FormState
  getState(): FormState
  setVoiceAmp(rms: number): void
  pushVoice(samples: Float32Array, sampleRate: number): void
  resize(width: number, height: number): void
  pause(): void
  resume(): void
  dispose(): void
  /** True while the form has a live WebGL2 renderer. The persona host falls back to the cube when this is false. */
  isRendering?(): boolean
}

/**
 * Companion status -> form state for a replacement form.
 * Assumption (product call): 'thinking' is a held idle; tool execution ('act') is signalled separately
 * by the overlay from 'status' caption chunks.
 */
export function formStateForStatus(status: CompanionStatus): FormState {
  return status === 'speaking' ? 'speak' : 'idle'
}

/** RMS -> 0..1 drive. Speech RMS is typically well below 1, so it is scaled like the cube (gain 5). */
export const VOICE_DRIVE_GAIN = 5

export function voiceDriveFromRms(rms: number): number {
  return Math.min(1, Math.max(0, Number.isFinite(rms) ? rms : 0) * VOICE_DRIVE_GAIN)
}

/**
 * Voice drive for a form: pushVoice() schedules a playback-timed RMS envelope (voiceEnvelope.ts),
 * setVoiceAmp() holds an RMS for 300 ms (the prototypes' external-drive hold).
 */
export class FormVoiceDrive {
  private readonly envelope = new VoiceEnvelope()
  private amp = 0
  private ampUntil = Number.NEGATIVE_INFINITY

  constructor(private readonly now: () => number = () => performance.now()) {}

  setVoiceAmp(rms: number): void {
    this.amp = voiceDriveFromRms(rms)
    this.ampUntil = this.now() + 300
  }

  pushVoice(samples: Float32Array, sampleRate: number): void {
    if (!samples || samples.length === 0 || !(sampleRate >= 1)) return
    this.envelope.push(samples, sampleRate, this.now())
  }

  /** Whole-clip RMS convenience (not used by the overlay). */
  pushClipAmp(samples: Float32Array): void {
    this.setVoiceAmp(sampleRms(samples))
  }

  /** Current drive 0..1, or null when no external voice is active (caller falls back to synthetic). */
  current(): number | null {
    const t = this.now()
    if (t < this.ampUntil) return this.amp
    const s = this.envelope.sample(t)
    return s.active ? voiceDriveFromRms(s.rms) : null
  }

  onStatus(status: CompanionStatus): void {
    if (clearsScheduledVoice(status)) this.envelope.clear()
  }

  clear(): void {
    this.envelope.clear()
    this.ampUntil = Number.NEGATIVE_INFINITY
  }
}

export interface BatteryLike {
  charging: boolean
  level: number
  addEventListener(type: string, listener: () => void): void
  removeEventListener?(type: string, listener: () => void): void
}

export interface BatteryNavigator {
  getBattery?: () => Promise<BatteryLike>
}

/** Battery ceiling (Chromium only): on battery cap at low, at <= 15% cap at floor. */
export function batteryCeiling(b: { charging: boolean; level: number }): TierName | null {
  if (b.charging) return null
  return b.level <= 0.15 ? 'floor' : 'low'
}
