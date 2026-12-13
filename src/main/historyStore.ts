import { writeFileAtomic } from './atomicWrite'
import { readOrQuarantineChecked } from './quarantineCorrupt'
import { ensurePrivateFileAndSidecars } from './privateFile'
import { parseHistoryJson, serializeHistoryJson } from '../shared/memory/chatHistory'
import type { ChatMessage } from '../shared/types'

/** Chat text is private: owner-only from creation, like secrets.json. */
export const HISTORY_FILE_MODE = 0o600

let degraded = false

/**
 * True when history.json was corrupt and could neither be renamed nor copied aside. While true, history is
 * RAM-only and saveHistoryFile skips writes, so the corrupt file on disk is never overwritten.
 */
export function historyDegraded(): boolean {
  return degraded
}

/**
 * Load history.json; a corrupt file is set aside as history.json.corrupt-<ts> (or copied there if the
 * rename fails) and history starts empty. If it cannot be preserved at all, history is degraded.
 */
export function loadHistoryFile(file: string, now = Date.now()): ChatMessage[] {
  const { value: history, unpreserved } = readOrQuarantineChecked(file, parseHistoryJson, [], now)
  degraded = unpreserved
  ensurePrivateFileAndSidecars(file)
  return history
}

/** Clear history on disk by atomically writing an empty history (never a partial or missing file). */
export function clearHistoryFile(file: string): void {
  saveHistoryFile(file, [])
}

export function saveHistoryFile(file: string, history: readonly ChatMessage[]): void {
  if (degraded) return
  writeFileAtomic(file, serializeHistoryJson(history), HISTORY_FILE_MODE)
}
