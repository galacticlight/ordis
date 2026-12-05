import { samplesToMs } from './pcm'
import { normalizeTranscript, isUsableTranscript } from './transcript'
import { DEFAULT_VAD_OPTIONS, detectSpeech, type SpeechSpan, type VadModel, type VadOptions } from './vad'

export type SpeechToText = (pcm16k: Float32Array) => Promise<string>

export interface UtteranceDeps {
  vad: VadModel
  stt: SpeechToText
  now: () => number
  vadOptions?: VadOptions
}

export interface UtteranceMarks {
  /** Wall clock when capture stopped (key released). */
  releaseAt: number
  /** Wall clock of end of speech: releaseAt minus the trailing non-speech audio after VAD speechEnd. */
  endOfSpeechAt: number
  vadDoneAt: number
  sttDoneAt?: number
}

export type UtteranceResult =
  | { kind: 'no-speech'; reason: 'vad' | 'empty-transcript'; marks: UtteranceMarks; span: SpeechSpan | null }
  | { kind: 'transcript'; text: string; marks: Required<UtteranceMarks>; span: SpeechSpan }

/**
 * One push-to-talk utterance: Silero-style VAD trim, then on-device STT.
 * Returns no-speech (never an empty chat turn) when VAD or Whisper finds nothing.
 */
export async function processUtterance(
  pcm: Float32Array,
  releaseAt: number,
  deps: UtteranceDeps
): Promise<UtteranceResult> {
  const { span } = await detectSpeech(deps.vad, pcm, deps.vadOptions ?? DEFAULT_VAD_OPTIONS)
  const vadDoneAt = deps.now()
  const trailingMs = span ? samplesToMs(pcm.length - span.speechEnd) : 0
  const endOfSpeechAt = releaseAt - trailingMs
  if (!span) {
    return { kind: 'no-speech', reason: 'vad', marks: { releaseAt, endOfSpeechAt: releaseAt, vadDoneAt }, span: null }
  }
  const trimmed = pcm.subarray(span.trimStart, span.trimEnd)
  const text = normalizeTranscript(await deps.stt(trimmed))
  const sttDoneAt = deps.now()
  const marks = { releaseAt, endOfSpeechAt, vadDoneAt, sttDoneAt }
  if (!isUsableTranscript(text)) return { kind: 'no-speech', reason: 'empty-transcript', marks, span }
  return { kind: 'transcript', text, marks, span }
}
