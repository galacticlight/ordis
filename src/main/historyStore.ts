import { writeFileAtomic } from './atomicWrite'
import { readOrQuarantine } from './quarantineCorrupt'
import { ensurePrivateFileAndSidecars } from './privateFile'
import { parseHistoryJson, serializeHistoryJson } from '../shared/memory/chatHistory'
import type { ChatMessage } from '../shared/types'

/** Chat text is private: owner-only from creation, like secrets.json. */
export const HISTORY_FILE_MODE = 0o600

/** Load history.json; a corrupt file is set aside as history.json.corrupt-<ts> and history starts empty. */
export function loadHistoryFile(file: string, now = Date.now()): ChatMessage[] {
  const history = readOrQuarantine(file, parseHistoryJson, [], now)
  ensurePrivateFileAndSidecars(file)
  return history
}

/** Clear history on disk by atomically writing an empty history (never a partial or missing file). */
export function clearHistoryFile(file: string): void {
  saveHistoryFile(file, [])
}

export function saveHistoryFile(file: string, history: readonly ChatMessage[]): void {
  writeFileAtomic(file, serializeHistoryJson(history), HISTORY_FILE_MODE)
}
