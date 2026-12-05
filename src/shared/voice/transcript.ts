/**
 * Clean whisper.cpp text output. Non-speech tags ("[BLANK_AUDIO]", "(music)", "*laughs*")
 * are dropped; an empty result means "no speech" and must not reach the chat path.
 */
export function normalizeTranscript(raw: string): string {
  return raw
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/\([^)]*\)/g, ' ')
    .replace(/\*[^*]*\*/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

export function isUsableTranscript(text: string): boolean {
  return /[\p{L}\p{N}]/u.test(text)
}
