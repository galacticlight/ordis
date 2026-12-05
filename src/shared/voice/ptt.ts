import { MAX_UTTERANCE_SAMPLES, concatFloat32 } from './pcm'

export type PttState = 'idle' | 'capturing' | 'processing'

/**
 * Push-to-talk capture buffer. Audio is accepted only between begin() and end(),
 * held in memory only, and dropped on cancel. Over-long holds are truncated at the cap.
 */
export class PttSession {
  state: PttState = 'idle'
  private chunks: Float32Array[] = []
  private samples = 0
  truncated = false

  constructor(private readonly maxSamples = MAX_UTTERANCE_SAMPLES) {}

  begin(): boolean {
    if (this.state !== 'idle') return false
    this.state = 'capturing'
    this.chunks = []
    this.samples = 0
    this.truncated = false
    return true
  }

  push(chunk: Float32Array): void {
    if (this.state !== 'capturing') return
    const room = this.maxSamples - this.samples
    if (room <= 0) {
      this.truncated = true
      return
    }
    const take = chunk.length > room ? chunk.subarray(0, room) : chunk
    if (take.length < chunk.length) this.truncated = true
    this.chunks.push(take)
    this.samples += take.length
  }

  /** Stop capture and hand back the audio; state moves to processing until done(). */
  end(): Float32Array | null {
    if (this.state !== 'capturing') return null
    const pcm = concatFloat32(this.chunks)
    this.chunks = []
    this.samples = 0
    this.state = 'processing'
    return pcm
  }

  done(): void {
    this.state = 'idle'
  }

  cancel(): void {
    this.chunks = []
    this.samples = 0
    this.state = 'idle'
  }

  get capturedSamples(): number {
    return this.samples
  }
}
