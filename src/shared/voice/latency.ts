/** End-of-speech to first TTS audio tracking and summary statistics. */

export interface TurnLatency {
  endOfSpeechAt: number
  releaseAt: number
  sttDoneAt: number
  firstAudioAt?: number
}

/** Holds the one in-flight voice turn; the first audio after it closes the measurement. */
export class LatencyTracker {
  private pending: TurnLatency | null = null

  start(turn: TurnLatency): void {
    this.pending = { ...turn }
  }

  /** Returns the completed turn on the first audio mark, null otherwise. */
  markFirstAudio(at: number): (TurnLatency & { firstAudioAt: number; eosToAudioMs: number }) | null {
    const turn = this.pending
    if (!turn) return null
    this.pending = null
    return { ...turn, firstAudioAt: at, eosToAudioMs: at - turn.endOfSpeechAt }
  }

  clear(): void {
    this.pending = null
  }

  get active(): boolean {
    return this.pending !== null
  }
}

export interface Summary {
  n: number
  min: number
  median: number
  p90: number
  max: number
  mean: number
}

/** Nearest-rank percentile over the sorted values. */
export function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return Number.NaN
  const rank = Math.ceil((p / 100) * sorted.length)
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1]!
}

export function summarize(values: readonly number[]): Summary {
  const sorted = [...values].filter((v) => Number.isFinite(v)).sort((a, b) => a - b)
  const n = sorted.length
  const mean = n === 0 ? Number.NaN : sorted.reduce((a, b) => a + b, 0) / n
  return {
    n,
    min: n ? sorted[0]! : Number.NaN,
    median: percentile(sorted, 50),
    p90: percentile(sorted, 90),
    max: n ? sorted[n - 1]! : Number.NaN,
    mean
  }
}
