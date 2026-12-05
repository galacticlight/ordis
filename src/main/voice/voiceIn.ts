import { effectiveVoiceIn } from '../../shared/voice/policy'
import { sanitizeChunk } from '../../shared/voice/pcm'
import { processUtterance, type SpeechToText, type UtteranceResult } from '../../shared/voice/pipeline'
import { PttSession } from '../../shared/voice/ptt'
import { LatencyTracker } from '../../shared/voice/latency'
import type { VadModel } from '../../shared/voice/vad'
import type { CompanionStatus } from '../../shared/types'

export interface VoiceInDeps {
  /** Raw voiceInEnabled setting; still passed through effectiveVoiceIn (release gate). */
  voiceInSetting: () => boolean
  loadVad: () => Promise<VadModel | null>
  loadStt: () => SpeechToText | null
  /** When this changes between holds, STT is re-resolved (missing model fails closed). */
  sttKey?: () => string
  onStatus: (status: CompanionStatus) => void
  onCaption: (text: string) => void
  /** Existing chat path (runChat). */
  onTranscript: (text: string) => Promise<void>
  now?: () => number
  log?: (line: string) => void
  released?: boolean
}

export interface VoiceIn {
  start: () => Promise<boolean>
  chunk: (value: unknown) => void
  end: () => Promise<UtteranceResult | null>
  cancel: () => void
  /** Call when TTS audio starts playing; closes the end-of-speech to first-audio measurement. */
  noteAudioStarted: () => void
  isCapturing: () => boolean
}

/**
 * Push-to-talk orchestration in main. Fails closed: if voice-in is not released and on,
 * or Silero/whisper assets are missing, start() returns false and no audio is accepted.
 * Transcripts are not logged; only timings are.
 */
export function createVoiceIn(deps: VoiceInDeps): VoiceIn {
  const now = deps.now ?? (() => Date.now())
  const log = deps.log ?? ((line: string) => console.log(line))
  const session = new PttSession()
  const tracker = new LatencyTracker()
  let vad: VadModel | null = null
  let stt: SpeechToText | null = null
  let loadedSttKey = ''

  const enabled = (): boolean => effectiveVoiceIn(deps.voiceInSetting(), deps.released)

  async function ensureEngines(): Promise<boolean> {
    if (!vad) vad = await deps.loadVad()
    const key = deps.sttKey?.() ?? ''
    if (!stt || key !== loadedSttKey) {
      stt = deps.loadStt()
      loadedSttKey = key
    }
    return Boolean(vad && stt)
  }

  return {
    async start() {
      if (!enabled()) return false
      if (session.state !== 'idle') return false
      if (!(await ensureEngines())) {
        deps.onCaption('Operator, my ears are not installed: the on-device listening models are missing.')
        return false
      }
      if (!enabled()) return false
      tracker.clear()
      session.begin()
      deps.onStatus('listening')
      return true
    },
    chunk(value) {
      if (session.state !== 'capturing' || !enabled()) return
      const pcm = sanitizeChunk(value)
      if (pcm) session.push(pcm)
    },
    async end() {
      const releaseAt = now()
      const pcm = session.end()
      if (!pcm) return null
      try {
        if (!enabled() || !vad || !stt) return null
        deps.onStatus('thinking')
        const result = await processUtterance(pcm, releaseAt, { vad, stt, now })
        if (result.kind === 'no-speech') {
          deps.onStatus('idle')
          log(`[voice-in] no speech (${result.reason}); ${pcm.length} samples dropped`)
          return result
        }
        const m = result.marks
        log(
          `[voice-in] trailing ${Math.round(m.releaseAt - m.endOfSpeechAt)} ms, vad ${Math.round(
            m.vadDoneAt - m.releaseAt
          )} ms, stt ${Math.round(m.sttDoneAt - m.vadDoneAt)} ms`
        )
        tracker.start({ endOfSpeechAt: m.endOfSpeechAt, releaseAt: m.releaseAt, sttDoneAt: m.sttDoneAt })
        await deps.onTranscript(result.text)
        return result
      } catch (error) {
        deps.onStatus('idle')
        deps.onCaption('Operator, I could not make out those words. My listening vocalizer faulted.')
        log(`[voice-in] fault: ${error instanceof Error ? error.message : String(error)}`)
        return null
      } finally {
        session.done()
      }
    },
    cancel() {
      session.cancel()
      deps.onStatus('idle')
    },
    noteAudioStarted() {
      const turn = tracker.markFirstAudio(now())
      if (!turn) return
      log(`[voice-in] end-of-speech to first TTS audio ${Math.round(turn.eosToAudioMs)} ms`)
    },
    isCapturing: () => session.state === 'capturing'
  }
}
