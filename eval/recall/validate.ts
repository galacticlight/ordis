import { readFileSync } from 'node:fs'
import type { MemoryItem } from '../../src/shared/memory/retrieval'
import type { RecallItem } from './harness'

export const V1_CATEGORIES = [
  'fact',
  'paraphrase',
  'temporal',
  'multi',
  'distractor',
  'abstain',
  'preference',
  'disambiguation'
] as const

export function loadCorpus(file: string): MemoryItem[] {
  return JSON.parse(readFileSync(file, 'utf8')) as MemoryItem[]
}

/** Structural checks for a recall JSONL set. `count`, when passed, must match `items.length`. */
export function validateRecallSet(items: readonly RecallItem[], corpus: readonly MemoryItem[], count?: number): string[] {
  const problems: string[] = []
  const byId = new Map(corpus.map((m) => [m.id, m.text]))
  if (byId.size !== corpus.length) problems.push('corpus ids are not unique')
  if (items.length !== count) problems.push(`expected ${count} items, found ${items.length}`)
  const seen = new Set<string>()
  for (const it of items) {
    if (seen.has(it.id)) problems.push(`${it.id}: duplicate id`)
    seen.add(it.id)
    if (!(V1_CATEGORIES as readonly string[]).includes(it.category)) problems.push(`${it.id}: category ${it.category}`)
    const local = new Set<string>()
    for (const m of it.memories) {
      if (local.has(m.id)) problems.push(`${it.id}: duplicate memory id ${m.id}`)
      local.add(m.id)
      if (byId.get(m.id) !== m.text) problems.push(`${it.id}: memory ${m.id} missing from corpus or text differs`)
    }
    for (const id of [...it.expected_memory_ids, ...(it.superseded_memory_ids ?? [])]) {
      if (!byId.has(id)) problems.push(`${it.id}: ${id} not in corpus`)
      if (!local.has(id)) problems.push(`${it.id}: ${id} not in the item's own memories`)
    }
    const abstain = it.category === 'abstain'
    if (abstain !== (it.expect_abstain === true)) problems.push(`${it.id}: expect_abstain must match category abstain`)
    if (abstain && it.expected_memory_ids.length) problems.push(`${it.id}: abstain item has expected ids`)
    if (!abstain && !it.expected_memory_ids.length) problems.push(`${it.id}: non-abstain item has no expected ids`)
    if (it.category === 'multi' && it.expected_memory_ids.length < 2) problems.push(`${it.id}: multi needs 2+ ids`)
    if (it.category === 'temporal' && !it.superseded_memory_ids?.length) problems.push(`${it.id}: temporal needs superseded ids`)
    if (!abstain && !it.answer_contains.length) problems.push(`${it.id}: no answer_contains`)
  }
  return problems
}
