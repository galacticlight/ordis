/**
 * Offline BM25 retrieval run over recall.v1.jsonl. Prints validation problems, then hit@k per category.
 * Run: npx vite-node eval/recall/run.ts [k ...]   (default k = 3 5). No score here is a target.
 */
import { join } from 'node:path'
import { loadRecallSet, runRetrievalEval } from './harness'
import { loadCorpus, validateRecallSet, V1_CATEGORIES } from './validate'

async function main(): Promise<void> {
  const items = loadRecallSet(join(__dirname, 'recall.v1.jsonl'))
  const problems = validateRecallSet(items, loadCorpus(join(__dirname, 'recall.corpus.v1.json')))
  console.log(`items=${items.length} validation_problems=${problems.length}`)
  problems.forEach((p) => console.log(`  ${p}`))
  const ks = process.argv.slice(2).map(Number).filter(Boolean)
  for (const k of ks.length ? ks : [3, 5]) {
    const r = await runRetrievalEval(items, { k })
    console.log(`\nBM25 (no embedder), k=${k}: hit ${r.hits}/${r.scored} scored; ${items.length - r.scored} unscored (abstain)`)
    for (const cat of V1_CATEGORIES) {
      const rows = r.rows.filter((_, i) => items[i].category === cat)
      const scored = rows.filter((x) => x.hit !== null)
      const stale = rows.filter((x) => x.staleOk !== null && x.staleOk !== undefined)
      const extra = stale.length ? `; stale-outranked-ok ${stale.filter((x) => x.staleOk).length}/${stale.length}` : ''
      const empty = cat === 'abstain' ? `; returned nothing ${rows.filter((x) => x.topIds.length === 0).length}/${rows.length}` : ''
      console.log(`  ${cat.padEnd(15)} hit ${scored.filter((x) => x.hit).length}/${scored.length}${extra}${empty}`)
    }
  }
}
main().catch((e) => {
  console.error(e)
  process.exit(1)
})
