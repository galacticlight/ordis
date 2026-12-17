/**
 * Low-power tiers + EMA frame-time governor (XDE-17, brief 05 §4 motion guidance; M1 16 GB baseline).
 * Starting values are assumptions (brief A9) to be tuned on the Mac.
 */
export type Quality = 'high' | 'mid' | 'low'
export const QUALITIES: readonly Quality[] = ['high', 'mid', 'low']

export interface QualitySpec {
  /** Device-pixel-ratio cap. */
  dpr: number
  /** Fraction of strands, seeds and threads drawn. */
  density: number
  /** Frame rate while events are animating. */
  activeFps: number
  /** Frame rate while calm (breathing only). */
  idleFps: number
}

export const QUALITY_SPECS: Readonly<Record<Quality, QualitySpec>> = {
  high: { dpr: 2, density: 1, activeFps: 30, idleFps: 10 },
  mid: { dpr: 1.5, density: 0.7, activeFps: 30, idleFps: 10 },
  low: { dpr: 1, density: 0.45, activeFps: 24, idleFps: 8 }
}

export interface GovernorOptions {
  alpha?: number
  /** Downgrade once the cost EMA stays above this fraction of the frame budget for downAfterMs. */
  downFraction?: number
  downAfterMs?: number
  /** Upgrade once it stays below this fraction for upAfterMs. */
  upFraction?: number
  upAfterMs?: number
  /** Lateness EMA (actual interval / target interval) that also counts as pressure. */
  lateLimit?: number
}

export class Governor {
  quality: Quality
  emaCost = 0
  emaLate = 1
  private overSince: number | null = null
  private underSince: number | null = null
  private readonly o: Required<GovernorOptions>
  private readonly locked: boolean

  constructor(start: Quality = 'high', options: GovernorOptions = {}, locked = false) {
    this.quality = start
    this.locked = locked
    this.o = { alpha: 0.1, downFraction: 0.6, downAfterMs: 1500, upFraction: 0.25, upAfterMs: 10000, lateLimit: 1.5, ...options }
  }

  /**
   * Feed one rendered frame: cost = ms spent in update + render, late = actual interval / target interval.
   * Returns the (possibly changed) quality.
   */
  sample(costMs: number, late: number, targetFps: number, now: number): Quality {
    this.emaCost += this.o.alpha * (costMs - this.emaCost)
    this.emaLate += this.o.alpha * (Math.min(late, 4) - this.emaLate)
    if (this.locked) return this.quality
    const budget = 1000 / targetFps
    const pressured = this.emaCost > budget * this.o.downFraction || this.emaLate > this.o.lateLimit
    const relaxed = this.emaCost < budget * this.o.upFraction && this.emaLate < 1.15
    const i = QUALITIES.indexOf(this.quality)
    if (pressured) {
      this.underSince = null
      this.overSince ??= now
      if (now - this.overSince >= this.o.downAfterMs && i < QUALITIES.length - 1) {
        this.quality = QUALITIES[i + 1]!
        this.overSince = null
      }
    } else if (relaxed) {
      this.overSince = null
      this.underSince ??= now
      if (now - this.underSince >= this.o.upAfterMs && i > 0) {
        this.quality = QUALITIES[i - 1]!
        this.underSince = null
      }
    } else {
      this.overSince = null
      this.underSince = null
    }
    return this.quality
  }
}
