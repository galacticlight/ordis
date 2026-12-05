import { writeFileAtomic } from './atomicWrite'
import { readOrQuarantine } from './quarantineCorrupt'
import { parseHistoryJson, serializeHistoryJson } from '../shared/memory/chatHistory'
import type { ChatMessage } from '../shared/types'

/** Chat text is private: owner-only from creation, like secrets.json. */
export const HISTORY_FILE_MODE = 0o600

/** Load history.json; a corrupt file is set aside as history.json.corrupt-<ts> and history starts empty. */
export function loadHistoryFile(file: string, now = Date.now()): ChatMessage[] {
  return readOrQuarantine(file, parseHistoryJson, [], now)
}

export function saveHistoryFile(file: string, history: readonly ChatMessage[]): void {
  writeFileAtomic(file, serializeHistoryJson(history), HISTORY_FILE_MODE)
}
