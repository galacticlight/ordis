/**
 * Renderer-side playback state for the Cephalon (WebAudio) path. DOM-free so stop() is unit-testable.
 * ordis:voice-stop clears everything queued and halts the clip that is playing right now.
 */
export interface StoppableSource {
  onended: ((ev: Event) => unknown) | null
  stop(): void
}

export class RendererPlayback<B, S extends StoppableSource> {
  readonly queue: B[] = []
  current: S | null = null
  playing = false

  stop(): void {
    this.queue.length = 0
    const src = this.current
    this.current = null
    this.playing = false
    if (src) {
      src.onended = null
      try {
        src.stop()
      } catch {
        // already stopped
      }
    }
  }
}
