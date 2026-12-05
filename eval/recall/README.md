# Recall eval (G9) — format and harness skeleton

**Status: proposal.** The three items in `recall.seed.jsonl` are synthetic **seed examples of the format
only**; they are not an eval set. `recall.v1.jsonl` is the 50-item development set. `recall.heldout.v1.jsonl`
(below) is a separate evaluation split. No score from any of these files is a target; no target has been
confirmed.

## Item format (one JSON object per line)

| Field | Type | Meaning |
|---|---|---|
| `id` | string | Stable id, e.g. `r-001` (`seed-NNN` for format examples). |
| `status` | `"seed"` \| `"draft"` \| `"final"` | Only `final` items count toward a reported score. |
| `source` | string | `synthetic` or `sanitised-conversation:<ref>`. Never raw Operator data. |
| `category` | string | `fact`, `preference`, `history`, `temporal`, `negation`, `distractor`, `forgotten`; v1 adds `paraphrase`, `multi`, `abstain`, `disambiguation` (see below). |
| `memories` | `{id,text}[]` | Saved memory items available to retrieval. |
| `history` | `{role,content}[]` | Prior chat turns (`operator` / `ordis`), as restored from history.json. |
| `question` | string | What the Operator asks. |
| `expected_memory_ids` | string[] | Memory ids retrieval must surface in top-k (empty = answer lives in history, or a `forgotten` item that must NOT be recalled). |
| `answer_contains` | string[] | Case-insensitive substrings a correct answer must contain (end-to-end scoring). |

### Optional fields added for `recall.v1.jsonl` (backward compatible)

Files without these fields, including `recall.seed.jsonl`, load and run unchanged.

| Field | Type | Why the original format could not say it |
|---|---|---|
| `expect_abstain` | boolean | Empty `expected_memory_ids` meant "answer is in history" or "forgotten". A *not in memory* question needs its own flag so an end-to-end grader knows the correct reply is "I don't know". |
| `superseded_memory_ids` | string[] | Temporal items: the older, replaced memory. Harness row field `staleOk` is true when the expected id outranks every superseded id that surfaces. Memory is append-only notes; `facts` are overwritten by key (`rememberFact`, `src/shared/memory/operatorMemory.ts`), so updates that must be recalled live in notes, and **array order in `memories` is the time order** (later = newer). |
| `answer_excludes` | string[] | Case-insensitive substrings a correct answer must not contain (the stale value, or a lure). `answer_contains` alone cannot catch an answer that mentions both old and new. |

Multi-memory items need no change: `expected_memory_ids` already holds 2+ ids and `hit` requires all of them.

## `recall.v1.jsonl` (50 items) and `recall.corpus.v1.json`

- All content is synthetic and fictional (a made-up Operator, ship, people and places); nothing is real personal data. `source` is `synthetic`, `status` is `final`.
- `recall.corpus.v1.json` is the 55-memory store (`[{id,text}]`). Ids follow the app's own scheme from `itemsFromMemory` (`like:N`, `dislike:N`, `note:N`, `fact:<key>`, `src/shared/memory/retrieval.ts`). **Every item carries the whole corpus in its `memories`, in corpus order**, so each question is retrieved from the same 55-memory store with its distractors and stale versions present. `validate.ts` checks each item's memory text matches the corpus.
- Categories (6 or 7 items each): `fact` direct lookup; `paraphrase` question shares **no** token with the expected memory after `tokenize()` (so keyword ranking should struggle; checked by script); `temporal` a later note replaces an earlier one; `multi` needs 2+ ids; `distractor` similar-but-wrong memories present; `abstain` answer not in memory; `preference` likes/dislikes; `disambiguation` same name or term for two entities (two Maras, two Tomases, two Atlases, two Docks 7, two Alexes).
- Items were written before any retrieval run and not edited afterwards to change a score.
- Abstain items are **not scored by retrieval** (`hit` is null): a retriever has no "nothing relevant" threshold today. `run.ts` reports how many abstain items returned no memory at all, for information only.

Run (from the repo root, offline): `npx vite-node eval/recall/run.ts [--set v1|heldout] [--recency] [k ...]` and
`npx vite-node eval/recall/compare.ts [--set v1|heldout] [--embed <modelRoot>]`. Default `--set` is `v1`.
Tests: `npx vitest run tests/recallSetV1.test.ts tests/recallHeldoutV1.test.ts`.


## `recall.heldout.v1.jsonl` (54 items) and `recall.corpus.heldout.v1.json`

**This split is for evaluation only. It must never be used for tuning retrieval, recency, embeddings, or picking thresholds.** The v1 set was already used for that (`docs/memory-v2.md`, sections 6.2–6.3).

- All items and memories are new synthetic fiction (a made-up Operator, vehicle, people and places). No v1 entities or wording were reused. `source` is `synthetic`, `status` is `final`. Ids are `h-001`…`h-054`.
- `recall.corpus.heldout.v1.json` is a **separate** 78-memory store. Same id scheme as v1 (`like:N`, `dislike:N`, `note:N`, `fact:<key>`). Every item carries the whole held-out corpus in `memories`, in corpus order (later notes are newer).
- Weighted toward `abstain` and `temporal`. Abstain items are near-misses: the topic is in the store, the asked value is not. Each temporal item has **two** earlier updates in `superseded_memory_ids` (three versions of the fact).
- Categories: `fact` 5, `paraphrase` 6, `temporal` 10, `multi` 5, `distractor` 5, `abstain` 12, `preference` 5, `disambiguation` 6 (counts from `jq -r .category eval/recall/recall.heldout.v1.jsonl | sort | uniq -c`).
- Items were written before any retrieval run on this split and must not be edited afterwards to change a score. Frozen at `38a8d94a4b88cd3ec1b97bac33c6a881053af64d` (short `38a8d94`) on `eval/recall-heldout-v1`. Do not edit the items to change a score.
- Same retrieval scoring as v1: abstain is not scored (`hit` is null); `run.ts` / `compare.ts` still report how many abstain items returned no memory, for information only.

## Two scores

1. **Retrieval hit@k (offline, no model):** `eval/recall/harness.ts` → `runRetrievalEval()`. An item
   with non-empty `expected_memory_ids` is a hit when all expected ids are in the top k. Runs with the
   network guard; any network call fails the run.
2. **End-to-end recall % (needs a model):** compose the prompt (history + retrieved memories), get the
   reply, check `answer_contains`. Belongs in the R6 harness (Evaluation Lead); not implemented here.

The gap doc proposes 85% end-to-end on 50 final items and zero network calls during retrieval
(`/workspace/ordis-research/JARVIS-GAP-2026-12-04.md:147`), but marks it as a placeholder (A4, line 163).
It is **not** a confirmed target; record a baseline first.
