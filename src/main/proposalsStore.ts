import { writeFileAtomic } from './atomicWrite'
import { readOrQuarantineChecked } from './quarantineCorrupt'
import { ensurePrivateFileAndSidecars } from './privateFile'
import { parseProposalsJson, serializeProposalsJson, type MemoryProposal } from '../shared/memory/proposals'

export const PROPOSALS_FILE_MODE = 0o600

let degraded = false

/**
 * True when proposals.json was corrupt and could neither be renamed nor copied aside. While true,
 * proposals are RAM-only and saveProposalsFile skips writes, so the corrupt file is never overwritten.
 */
export function proposalsDegraded(): boolean {
  return degraded
}

export function loadProposalsFile(file: string, now = Date.now()): MemoryProposal[] {
  const { value: pending, unpreserved } = readOrQuarantineChecked(file, parseProposalsJson, [], now)
  degraded = unpreserved
  ensurePrivateFileAndSidecars(file)
  return pending
}

export function saveProposalsFile(file: string, pending: readonly MemoryProposal[]): void {
  if (degraded) return
  writeFileAtomic(file, serializeProposalsJson(pending), PROPOSALS_FILE_MODE)
}
