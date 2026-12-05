import { VAD_FRAME_SAMPLES } from './vad'
import { msToSamples, VOICE_SAMPLE_RATE } from './pcm'

/**
 * Streaming end-of-utterance for wake-word turns (no key release): fed one Silero probability per
 * 512-sample frame, it ends after speech followed by endSilenceMs of silence. Hysteresis like
 * silero get_speech_timestamps (enter >= threshold, silence < negThreshold). Pure, no I/O.
 */
export interface EndpointOptions {
  threshold: number
  negThreshold: number
  /** Speech must last this long before a silence can end the turn. */
  minSpeechMs: number
  endSilenceMs: number
  /** No speech at all within this window: give up (the Operator said only the wake word). */
  noSpeechTimeoutMs: number
  maxUtteranceMs: number
}

export const DEFAULT_ENDPOINT: EndpointOptions = {
  threshold: 0.5,
  negThreshold: 0.35,
  minSpeechMs: 200,
  endSilenceMs: 700,
  noSpeechTimeoutMs: 5000,
  maxUtteranceMs: 15000
}

export type EndpointVerdict = 'continue' | 'end' | 'no-speech' | 'max-length'

export class EndpointDetector {
  private frames = 0
  private speechFrames = 0
  private triggered = false
  private silenceFrames = 0
  readonly opts: EndpointOptions
  private readonly frameMs = (VAD_FRAME_SAMPLES / VOICE_SAMPLE_RATE) * 1000

  constructor(opts: Partial<EndpointOptions> = {}) {
    this.opts = { ...DEFAULT_ENDPOINT, ...opts }
  }

  push(prob: number): EndpointVerdict {
    this.frames += 1
    const elapsed = this.frames * this.frameMs
    if (prob >= this.opts.threshold) {
      this.triggered = true
      this.speechFrames += 1
      this.silenceFrames = 0
    } else if (this.triggered && prob < this.opts.negThreshold) {
      this.silenceFrames += 1
    }
    const spoke = this.speechFrames * this.frameMs >= this.opts.minSpeechMs
    if (spoke && this.silenceFrames * this.frameMs >= this.opts.endSilenceMs) return 'end'
    if (elapsed >= this.opts.maxUtteranceMs) return spoke ? 'max-length' : 'no-speech'
    if (!spoke && elapsed >= this.opts.noSpeechTimeoutMs) return 'no-speech'
    return 'continue'
  }

  get heardSpeech(): boolean {
    return this.speechFrames * this.frameMs >= this.opts.minSpeechMs
  }

  /** Samples consumed so far (for tests and logs). */
  get samples(): number {
    return this.frames * msToSamples(this.frameMs)
  }
}
