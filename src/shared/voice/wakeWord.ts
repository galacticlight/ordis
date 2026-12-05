/**
 * G6 phase 2: on-device wake word, a TypeScript port of openWakeWord's streaming pipeline
 * (https://github.com/dscripka/openWakeWord, openwakeword/utils.py AudioFeatures and model.py Model).
 *
 * Per 80 ms frame (1280 samples at 16 kHz, int16 scale):
 *   melspectrogram(last 1280 + 480 samples) -> 8 x 32 frames, transformed x/10 + 2   (utils.py 180, 397)
 *   embedding(last 76 mel frames)          -> one 96-dim feature                    (utils.py 437-443)
 *   wake model(last 16 features)           -> score in [0, 1]                       (model.py 292-301)
 * The mel buffer starts as ones(76, 32) like utils.py 165. Differences from upstream, on purpose:
 * the feature buffer is NOT pre-filled with embeddings of random noise (utils.py 169), so no score is
 * produced until 16 real features exist (1.28 s after arming), and the first 5 scores are zeroed as in
 * model.py 330-333. Models are injected; this file does no I/O and no network. Audio lives in memory only.
 */
export const WAKE_FRAME_SAMPLES = 1280
export const MEL_CONTEXT_SAMPLES = 480
export const MEL_BINS = 32
export const MEL_FRAMES_PER_STEP = 8
export const EMBED_WINDOW_FRAMES = 76
export const EMBED_DIM = 96
export const WAKE_FEATURE_FRAMES = 16
export const WAKE_WARMUP_SCORES = 5

export interface WakeModels {
  /** int16-scale float samples -> mel frames flattened row-major (frames x 32), before the x/10+2 transform. */
  melspec: (samples: Float32Array) => Promise<Float32Array>
  /** 76 x 32 window (row-major) -> 96-dim embedding. */
  embed: (window: Float32Array) => Promise<Float32Array>
  /** 16 x 96 features (row-major) -> wake score in [0, 1]. */
  score: (features: Float32Array) => Promise<number>
}

/** Float [-1, 1] -> int16-scale floats, the input type openWakeWord requires (utils.py 194-199). */
export function toInt16Scale(chunk: Float32Array): Float32Array {
  const out = new Float32Array(chunk.length)
  for (let i = 0; i < chunk.length; i++) {
    const v = Number.isFinite(chunk[i]!) ? chunk[i]! : 0
    out[i] = Math.max(-32768, Math.min(32767, Math.round(v * 32767)))
  }
  return out
}

/** Fixed-size float ring buffer: keeps only the newest `capacity` samples. */
export class PcmRing {
  private readonly buf: Float32Array
  private start = 0
  private count = 0

  constructor(readonly capacity: number) {
    this.buf = new Float32Array(Math.max(1, capacity))
  }

  get length(): number {
    return this.count
  }

  push(chunk: Float32Array): void {
    for (let i = 0; i < chunk.length; i++) {
      const at = (this.start + this.count) % this.buf.length
      this.buf[at] = chunk[i]!
      if (this.count < this.buf.length) this.count += 1
      else this.start = (this.start + 1) % this.buf.length
    }
  }

  /** Newest n samples (or fewer if not yet filled), oldest first. */
  latest(n: number): Float32Array {
    const take = Math.min(n, this.count)
    const out = new Float32Array(take)
    const from = this.count - take
    for (let i = 0; i < take; i++) out[i] = this.buf[(this.start + from + i) % this.buf.length]!
    return out
  }

  clear(): void {
    this.start = 0
    this.count = 0
  }
}

/** Streaming openWakeWord features + score. push() must not be called concurrently (serialize). */
export class WakeWordStream {
  private readonly raw = new PcmRing(WAKE_FRAME_SAMPLES + MEL_CONTEXT_SAMPLES)
  private pending: Float32Array = new Float32Array(0)
  private mel: Float32Array[] = []
  private features: Float32Array[] = []
  private scores = 0

  constructor(private readonly models: WakeModels) {
    this.reset()
  }

  reset(): void {
    this.raw.clear()
    this.pending = new Float32Array(0)
    this.mel = Array.from({ length: EMBED_WINDOW_FRAMES }, () => new Float32Array(MEL_BINS).fill(1))
    this.features = []
    this.scores = 0
  }

  /** Feed float [-1, 1] audio at 16 kHz; returns one score per completed 80 ms frame. */
  async push(chunk: Float32Array): Promise<number[]> {
    const joined = new Float32Array(this.pending.length + chunk.length)
    joined.set(this.pending, 0)
    joined.set(toInt16Scale(chunk), this.pending.length)
    const out: number[] = []
    let offset = 0
    for (; offset + WAKE_FRAME_SAMPLES <= joined.length; offset += WAKE_FRAME_SAMPLES) {
      this.raw.push(joined.subarray(offset, offset + WAKE_FRAME_SAMPLES))
      out.push(await this.step())
    }
    this.pending = joined.slice(offset)
    return out
  }

  private async step(): Promise<number> {
    const spec = await this.models.melspec(this.raw.latest(WAKE_FRAME_SAMPLES + MEL_CONTEXT_SAMPLES))
    const frames = Math.floor(spec.length / MEL_BINS)
    for (let f = 0; f < frames; f++) {
      const row = new Float32Array(MEL_BINS)
      for (let b = 0; b < MEL_BINS; b++) row[b] = spec[f * MEL_BINS + b]! / 10 + 2
      this.mel.push(row)
    }
    if (this.mel.length > EMBED_WINDOW_FRAMES) this.mel = this.mel.slice(-EMBED_WINDOW_FRAMES)
    const window = new Float32Array(EMBED_WINDOW_FRAMES * MEL_BINS)
    this.mel.forEach((row, i) => window.set(row, i * MEL_BINS))
    this.features.push(Float32Array.from(await this.models.embed(window)))
    if (this.features.length > WAKE_FEATURE_FRAMES) this.features = this.features.slice(-WAKE_FEATURE_FRAMES)
    if (this.features.length < WAKE_FEATURE_FRAMES) return 0
    const feats = new Float32Array(WAKE_FEATURE_FRAMES * EMBED_DIM)
    this.features.forEach((row, i) => feats.set(row.subarray(0, EMBED_DIM), i * EMBED_DIM))
    const score = await this.models.score(feats)
    this.scores += 1
    if (this.scores <= WAKE_WARMUP_SCORES) return 0
    return Number.isFinite(score) ? score : 0
  }
}

export interface WakeTriggerOptions {
  /** openWakeWord's bundled models are trained for 0.5 (README "threshold"). */
  threshold: number
  /** Consecutive 80 ms frames at or above threshold (openWakeWord `patience`). */
  patience: number
  /** No second detection within this many ms of the last one. */
  refractoryMs: number
}

export const DEFAULT_WAKE_TRIGGER: WakeTriggerOptions = { threshold: 0.5, patience: 1, refractoryMs: 2000 }

/** Threshold + patience + refractory period over the score stream. */
export class WakeTrigger {
  private run = 0
  private lastFire = Number.NEGATIVE_INFINITY
  readonly opts: WakeTriggerOptions

  constructor(opts: Partial<WakeTriggerOptions> = {}) {
    this.opts = { ...DEFAULT_WAKE_TRIGGER, ...opts }
  }

  /** `atMs` is the stream time of this score (frame index * 80 in eval, wall clock in the app). */
  accept(score: number, atMs: number): boolean {
    if (score >= this.opts.threshold) this.run += 1
    else this.run = 0
    if (this.run < this.opts.patience) return false
    if (atMs - this.lastFire < this.opts.refractoryMs) return false
    this.lastFire = atMs
    this.run = 0
    return true
  }

  reset(): void {
    this.run = 0
    this.lastFire = Number.NEGATIVE_INFINITY
  }
}

export const WAKE_MODEL_IDS = ['hey_jarvis', 'ordis'] as const
export type WakeModelId = (typeof WAKE_MODEL_IDS)[number]
export const DEFAULT_WAKE_MODEL: WakeModelId = 'hey_jarvis'

export function parseWakeModel(value: unknown): WakeModelId {
  return (WAKE_MODEL_IDS as readonly unknown[]).includes(value) ? (value as WakeModelId) : DEFAULT_WAKE_MODEL
}

/** On-disk file names. hey_jarvis is the openWakeWord v0.5.1 release model; ordis is a custom model. */
export const WAKE_MODEL_FILES: Record<WakeModelId, string> = {
  hey_jarvis: 'hey_jarvis_v0.1.onnx',
  ordis: 'ordis.onnx'
}

export const WAKE_PHRASES: Record<WakeModelId, string> = { hey_jarvis: 'Hey Jarvis', ordis: 'Ordis' }

const WAKE_PREFIX: Record<WakeModelId, RegExp> = {
  hey_jarvis: /^\s*(?:(?:hey|hay|hi|a|okay|ok)[\s,]+)?(?:jarvis|jervis|travis|javis)\b[\s,.!?;:-]*/i,
  ordis: /^\s*(?:(?:hey|hay|hi|okay|ok)[\s,]+)?(?:ordis|ordiss|orders|ordice)\b[\s,.!?;:-]*/i
}

/** Remove the wake phrase whisper may have heard at the start of the command (pre-roll audio). */
export function stripWakePhrase(text: string, model: WakeModelId): string {
  const rest = text.replace(WAKE_PREFIX[model], '').trim()
  if (!rest) return ''
  return rest.charAt(0).toUpperCase() + rest.slice(1)
}
