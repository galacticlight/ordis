import { writeFileAtomic } from './atomicWrite'
import { readOrQuarantine } from './quarantineCorrupt'
import { parseProposalsJson, serializeProposalsJson, type MemoryProposal } from '../shared/memory/proposals'

export const PROPOSALS_FILE_MODE = 0o600

export function loadProposalsFile(file: string, now = Date.now()): MemoryProposal[] {
  return readOrQuarantine(file, parseProposalsJson, [], now)
}

export function saveProposalsFile(file: string, pending: readonly MemoryProposal[]): void {
  writeFileAtomic(file, serializeProposalsJson(pending), PROPOSALS_FILE_MODE)
}
