/**
 * Persistent WebAudio graph for the Cephalon voice effect.
 * Built once per AudioContext so sentence-to-sentence playback has no graph-setup gap.
 * The avatar envelope is tapped by the caller on the dry buffer at src.start().
 */
import { cephalonGraphParams, type CephalonGraphParams } from '../../shared/audio/cephalonVoice'

export class CephalonGraph {
  readonly input: GainNode
  readonly vibrato: GainNode
  private readonly dry: GainNode
  private readonly wet: GainNode
  private readonly delay: DelayNode
  private readonly presence: BiquadFilterNode
  private readonly shelf: BiquadFilterNode
  private readonly tremolo: GainNode
  private readonly chorusLfo: OscillatorNode
  private readonly chorusDepth: GainNode
  private readonly tremoloLfo: OscillatorNode
  private readonly tremoloDepth: GainNode
  private readonly vibratoLfo: OscillatorNode
  private started = false

  constructor(ctx: AudioContext) {
    this.input = ctx.createGain()
    this.dry = ctx.createGain()
    this.wet = ctx.createGain()
    this.delay = ctx.createDelay(0.02)
    this.presence = ctx.createBiquadFilter()
    this.shelf = ctx.createBiquadFilter()
    this.tremolo = ctx.createGain()
    this.chorusLfo = ctx.createOscillator()
    this.chorusDepth = ctx.createGain()
    this.tremoloLfo = ctx.createOscillator()
    this.tremoloDepth = ctx.createGain()
    this.vibratoLfo = ctx.createOscillator()
    this.vibrato = ctx.createGain()

    this.presence.type = 'peaking'
    this.shelf.type = 'highshelf'
    this.chorusLfo.type = 'sine'
    this.tremoloLfo.type = 'sine'
    this.vibratoLfo.type = 'sine'

    this.input.connect(this.dry)
    this.dry.connect(this.tremolo)
    this.input.connect(this.delay)
    this.delay.connect(this.presence)
    this.presence.connect(this.shelf)
    this.shelf.connect(this.wet)
    this.wet.connect(this.tremolo)
    this.tremolo.connect(ctx.destination)

    this.chorusLfo.connect(this.chorusDepth)
    this.chorusDepth.connect(this.delay.delayTime)
    this.tremoloLfo.connect(this.tremoloDepth)
    this.tremoloDepth.connect(this.tremolo.gain)
    this.vibratoLfo.connect(this.vibrato)

    this.apply(cephalonGraphParams(0))
  }

  start(): void {
    if (this.started) return
    this.chorusLfo.start()
    this.tremoloLfo.start()
    this.vibratoLfo.start()
    this.started = true
  }

  apply(params: CephalonGraphParams): void {
    this.delay.delayTime.value = params.chorusDelaySec
    this.chorusLfo.frequency.value = params.chorusLfoHz
    this.chorusDepth.gain.value = params.chorusDepthSec
    this.presence.frequency.value = params.presenceHz
    this.presence.Q.value = params.presenceQ
    this.presence.gain.value = params.presenceGainDb
    this.shelf.frequency.value = params.shelfHz
    this.shelf.gain.value = params.shelfGainDb
    this.dry.gain.value = params.dry
    this.wet.gain.value = params.wet
    this.tremolo.gain.value = 1 - params.tremoloDepth
    this.tremoloLfo.frequency.value = params.tremoloHz
    this.tremoloDepth.gain.value = params.tremoloDepth
    this.vibratoLfo.frequency.value = params.vibratoHz
    this.vibrato.gain.value = params.vibratoCents
  }

  /** Connect a one-shot buffer source: dry+wet through the graph, vibrato onto this source's detune. */
  attach(src: AudioBufferSourceNode): void {
    this.start()
    src.connect(this.input)
    this.vibrato.connect(src.detune)
    src.addEventListener('ended', () => {
      try {
        this.vibrato.disconnect(src.detune)
      } catch {
        // already disconnected
      }
    })
  }
}
