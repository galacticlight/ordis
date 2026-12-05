/** Named recall splits and their files. `heldout` is evaluation-only — never use it to tune. */
export const RECALL_SETS = {
  v1: {
    label: 'v1',
    items: 'recall.v1.jsonl',
    corpus: 'recall.corpus.v1.json'
  },
  heldout: {
    label: 'heldout',
    items: 'recall.heldout.v1.jsonl',
    corpus: 'recall.corpus.heldout.v1.json'
  }
} as const

export type RecallSetName = keyof typeof RECALL_SETS

export function parseRecallArgs(argv: readonly string[]): { set: RecallSetName; rest: string[] } {
  const rest: string[] = []
  let set: RecallSetName = 'v1'
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--set') {
      const name = argv[i + 1]
      if (!name || !(name in RECALL_SETS)) {
        throw new Error(`--set needs one of: ${Object.keys(RECALL_SETS).join(', ')}`)
      }
      set = name as RecallSetName
      i += 1
      continue
    }
    rest.push(argv[i])
  }
  return { set, rest }
}
