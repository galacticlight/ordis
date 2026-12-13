import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { RendererPlayback } from '../src/renderer/src/rendererPlayback'

interface FakeSource {
  onended: ((ev: Event) => unknown) | null
  stop: () => void
}

describe('F-6: renderer stop (ordis:voice-stop) really stops playback', () => {
  it('clears the queue, stops the playing source, detaches onended and resets the flags', () => {
    const pb = new RendererPlayback<string, FakeSource>()
    const stop = vi.fn()
    const src: FakeSource = { onended: () => undefined, stop }
    pb.queue.push('a', 'b')
    pb.current = src
    pb.playing = true
    pb.stop()
    expect(pb.queue).toEqual([])
    expect(pb.current).toBeNull()
    expect(pb.playing).toBe(false)
    expect(src.onended).toBeNull()
    expect(stop).toHaveBeenCalledTimes(1)
  })

  it('survives a source that already stopped', () => {
    const pb = new RendererPlayback<string, FakeSource>()
    pb.current = {
      onended: null,
      stop: () => {
        throw new Error('InvalidStateError')
      }
    }
    expect(() => pb.stop()).not.toThrow()
    expect(pb.current).toBeNull()
  })

  it('is safe when nothing is playing', () => {
    const pb = new RendererPlayback<string, FakeSource>()
    expect(() => pb.stop()).not.toThrow()
    expect(pb.playing).toBe(false)
  })

  it('overlay.ts routes ordis:voice-stop to it', () => {
    const overlay = readFileSync(join(process.cwd(), 'src/renderer/src/overlay.ts'), 'utf8')
    expect(overlay).toMatch(/onVoiceStop\(\(\) => \{\s*stopRendererPlayback\(\)/)
    expect(overlay).toMatch(/function stopRendererPlayback\(\): void \{\s*playback\.stop\(\)/)
  })
})
