/**
 * G6 push-to-talk capture in the overlay. Inert unless main reports voice-in released and on.
 * Mic is opened only after main acknowledges ptt-start, and every track is stopped on release.
 * Hold Option/Alt alone (any other key while held cancels, so Option+letter typing is safe),
 * or press and hold the mic button.
 */
import { resampleLinear, VOICE_SAMPLE_RATE } from '../../shared/voice/pcm'

export interface PttCallbacks {
  onListening: (active: boolean) => void
}

type Capture = { stream: MediaStream; ctx: AudioContext; node: ScriptProcessorNode; source: MediaStreamAudioSourceNode }

export function createPushToTalk(button: HTMLButtonElement, cb: PttCallbacks): { setEnabled: (on: boolean) => void } {
  let enabled = false
  let holding = false
  let capture: Capture | null = null
  let starting: Promise<void> | null = null

  async function open(): Promise<void> {
    const ok = await window.ordis.pttStart()
    if (!ok || !holding) {
      if (ok) await window.ordis.pttCancel()
      return
    }
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      video: false
    })
    const ctx = new AudioContext({ sampleRate: VOICE_SAMPLE_RATE })
    const source = ctx.createMediaStreamSource(stream)
    // ScriptProcessorNode keeps the CSP (script-src 'self') untouched; AudioWorklet is a later swap.
    const node = ctx.createScriptProcessor(4096, 1, 1)
    node.onaudioprocess = (event) => {
      const input = event.inputBuffer.getChannelData(0)
      const pcm = ctx.sampleRate === VOICE_SAMPLE_RATE ? input.slice() : resampleLinear(input, ctx.sampleRate, VOICE_SAMPLE_RATE)
      window.ordis.pttChunk(pcm)
    }
    source.connect(node)
    node.connect(ctx.destination)
    capture = { stream, ctx, node, source }
    cb.onListening(true)
    if (!holding) await close(true)
  }

  async function close(send: boolean): Promise<void> {
    const c = capture
    capture = null
    if (c) {
      c.node.onaudioprocess = null
      c.source.disconnect()
      c.node.disconnect()
      for (const track of c.stream.getTracks()) track.stop()
      await c.ctx.close().catch(() => undefined)
    }
    cb.onListening(false)
    if (send && c) await window.ordis.pttEnd()
    else await window.ordis.pttCancel()
  }

  function down(): void {
    if (!enabled || holding) return
    holding = true
    starting = open().catch(async (error) => {
      console.error('Ordis push-to-talk could not open the microphone', error)
      holding = false
      await window.ordis.pttCancel()
    })
  }

  function up(send: boolean): void {
    if (!holding) return
    holding = false
    void (starting ?? Promise.resolve()).then(() => (capture ? close(send) : undefined))
  }

  window.addEventListener('keydown', (event) => {
    if (!enabled) return
    if (event.key === 'Alt' && !event.repeat) {
      down()
      return
    }
    if (holding) up(false)
  })
  window.addEventListener('keyup', (event) => {
    if (event.key === 'Alt') up(true)
  })
  window.addEventListener('blur', () => up(false))
  button.addEventListener('pointerdown', (event) => {
    event.preventDefault()
    down()
  })
  button.addEventListener('pointerup', () => up(true))
  button.addEventListener('pointerleave', () => up(false))

  return {
    setEnabled(on: boolean) {
      enabled = on
      button.hidden = !on
      if (!on) up(false)
    }
  }
}
