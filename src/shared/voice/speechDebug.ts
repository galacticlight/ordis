/**
 * Optional per-sentence TTS timings (G6). Off unless ORDIS_SPEECH_DEBUG is 1/true/yes.
 * Lines carry only an index and millisecond counts — never reply or sentence text —
 * so an M1 run can tell pipeline delay (synth, gap waiting for the next sentence)
 * apart from hardware contention (a small gap but an audible pause from afplay /
 * llama-server / Kokoro sharing the 16 GB machine).
 */
export const SPEECH_DEBUG_ENV = 'ORDIS_SPEECH_DEBUG'

export interface SentenceTiming {
  /** 1-based index within the current turn (reset after the queue goes idle or is cancelled). */
  index: number
  /** Wall time to synthesize this sentence. */
  synthMs: number
  /** PCM duration of this sentence. */
  audioMs: number
  /**
   * Time from the end of the previous play() to the start of this one.
   * 0 for the first sentence of a turn, and for sentences joined into the same
   * playback buffer (no player restart between them).
   */
  gapMs: number
}

export function speechDebugEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const v = env[SPEECH_DEBUG_ENV]?.trim().toLowerCase()
  return v === '1' || v === 'true' || v === 'yes'
}

/** One log line: index and timings only. Never include text. */
export function formatSpeechDebug(t: SentenceTiming): string {
  return `[speech] sentence=${t.index} synth_ms=${Math.round(t.synthMs)} audio_ms=${Math.round(t.audioMs)} gap_ms=${Math.round(t.gapMs)}`
}

export function logSpeechDebug(
  t: SentenceTiming,
  env: Record<string, string | undefined> = process.env,
  write: (line: string) => void = console.log
): void {
  if (!speechDebugEnabled(env)) return
  write(formatSpeechDebug(t))
}
