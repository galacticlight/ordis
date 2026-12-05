# Recall eval (G9) — format and harness skeleton

**Status: proposal.** The full 50-question set is owned with the Assistant Evaluation Lead. The three
items in `recall.seed.jsonl` are synthetic **seed examples of the format only**; they are not the
eval set, and no accuracy figure has been measured from them.

## Item format (one JSON object per line)

| Field | Type | Meaning |
|---|---|---|
| `id` | string | Stable id, e.g. `r-001` (`seed-NNN` for format examples). |
| `status` | `"seed"` \| `"draft"` \| `"final"` | Only `final` items count toward a reported score. |
| `source` | string | `synthetic` or `sanitised-conversation:<ref>`. Never raw Operator data. |
| `category` | string | `fact`, `preference`, `history`, `temporal`, `negation`, `distractor`, `forgotten`. |
| `memories` | `{id,text}[]` | Saved memory items available to retrieval. |
| `history` | `{role,content}[]` | Prior chat turns (`operator` / `ordis`), as restored from history.json. |
| `question` | string | What the Operator asks. |
| `expected_memory_ids` | string[] | Memory ids retrieval must surface in top-k (empty = answer lives in history, or a `forgotten` item that must NOT be recalled). |
| `answer_contains` | string[] | Case-insensitive substrings a correct answer must contain (end-to-end scoring). |

## Two scores

1. **Retrieval hit@k (offline, no model):** `eval/recall/harness.ts` → `runRetrievalEval()`. An item
   with non-empty `expected_memory_ids` is a hit when all expected ids are in the top k. Runs with the
   network guard; any network call fails the run.
2. **End-to-end recall % (needs a model):** compose the prompt (history + retrieved memories), get the
   reply, check `answer_contains`. Belongs in the R6 harness (Evaluation Lead); not implemented here.

Proposed target from the gap doc: 85% end-to-end on 50 final items, zero network calls during
retrieval (`/workspace/ordis-research/JARVIS-GAP-2026-12-04.md:147`, marked there as a placeholder, A4).
