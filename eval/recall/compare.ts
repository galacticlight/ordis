/**
 * Before/after retrieval comparison on recall.v1.jsonl (G9 fail-fast loop). Same set, same k values.
 * Run: npx vite-node eval/recall/compare.ts [--embed <modelRoot>]
 * Configs: bm25 (pre-v2 ranking), bm25+recency (newer-over-superseded), and, with --embed <root>, the
 * local fp32 embedder with and without the same recency rule, and with the default abstain floor
 * (EMBED_ABSTAIN_Z). --floors adds a BM25 top-1 floor row. recall.v1 is the TUNING set for these rules. No figure here is a target or a pass.
 */
import { join } from 'node:path'
import { loadRecallSet, runRetrievalEval, type RecallItem } from './harness'
import { V1_CATEGORIES } from './validate'

type Config = { name: string; opts: Parameters<typeof runRetrievalEval>[1] }

async function table(items: RecallItem[], configs: Config[], ks: number[]): Promise<void> {
  for (const k of ks) {
    console.log(`\nk=${k}`)
    console.log(['category'.padEnd(15), ...configs.map((c) => c.name.padStart(22))].join(' '))
    const results = []
    for (const c of configs) results.push(await runRetrievalEval(items, { k, ...c.opts }))
    for (const cat of [...V1_CATEGORIES, 'ALL']) {
      const cells = results.map((r) => {
        const rows = r.rows.filter((_, i) => cat === 'ALL' || items[i].category === cat)
        const scored = rows.filter((x) => x.hit !== null)
        const stale = rows.filter((x) => x.staleOk !== null && x.staleOk !== undefined)
        let cell = `hit ${scored.filter((x) => x.hit).length}/${scored.length}`
        if (stale.length) cell += ` stale ${stale.filter((x) => x.staleOk).length}/${stale.length}`
        if (cat === 'abstain') cell = `empty ${rows.filter((x) => x.topIds.length === 0).length}/${rows.length}`
        return cell.padStart(22)
      })
      console.log([cat.padEnd(15), ...cells].join(' '))
    }
  }
}

async function main(): Promise<void> {
  const items = loadRecallSet(join(__dirname, 'recall.v1.jsonl'))
  const configs: Config[] = [
    { name: 'bm25', opts: { recency: false } },
    { name: 'bm25+recency', opts: { recency: true } }
  ]
  if (process.argv.includes('--floors')) configs.push({ name: 'bm25+rec+floor2.8', opts: { recency: true, floor: { bm25Top1: 2.8 } } })
  const at = process.argv.indexOf('--embed')
  if (at > 0) {
    const { createLocalEmbedder } = await import('../../src/main/localEmbedder')
    const embedder = await createLocalEmbedder(process.argv[at + 1] ?? '')
    if (!embedder) throw new Error('embedder unavailable: model files not found locally')
    configs.push({ name: 'embed', opts: { embedder, recency: false, floor: { embedZ: null } } })
    configs.push({ name: 'embed+recency', opts: { embedder, recency: true, floor: { embedZ: null } } })
    configs.push({ name: 'embed+rec+floor', opts: { embedder, recency: true } })
  }
  console.log(`items=${items.length}`)
  await table(items, configs, [3, 5])
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
