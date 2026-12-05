# Ordis memory v2 (G9) — design and phase-1 spike

Owner: Memory & Retrieval Engineer (RE for G9). Branch `feat/memory-v2`, base `main` @ `b2bd97b`.
Status: phase 1. Slice 1 (persistent chat history) implemented; retrieval module and recall-eval
harness are a spike, **not wired into the prompt yet**. Line refs below are at `b2bd97b`.

## 1. Findings on main (b2bd97b)

| # | Finding | Source |
|---|---|---|
| F1 | Memory capture is regex only: four patterns (like / dislike / work / "note that…remember…"); first match wins. No model extraction, no confirmation step. | `src/shared/memory/operatorMemory.ts:3-39`, `:75-87` |
| F2 | Every memory item is pasted into the system prompt on every call (`formatMemoryBlock` → `buildSystemPrompt`); no size cap, no ranking. | `src/shared/personality/engine.ts:26-45`, `:52` |
| F3 | The model sees the last 16 turns; RAM keeps 40. | `engine.ts:56`; `src/main/index.ts:328,357,403` |
| F4 | Chat history was not persisted: `history` starts empty, `persist()` saved settings, memory and tasks only, so context was lost on relaunch. | `index.ts:29`, `:184-188`, `:494` |
| F5 | Atomic write exists: temp file + fsync + rename, mode applied at creation. | `src/main/atomicWrite.ts:7-32` |
| F6 | Corrupt-file quarantine exists: bad file renamed to `<name>.corrupt-<ts>` and load returns a fallback. Used for memory.json and tasks.json. | `src/main/quarantineCorrupt.ts:12,27`; `src/main/store.ts:119-138` |
| F7 | Transformers.js (`@huggingface/transformers`, `^3.5.1` in package.json; 3.8.1 installed from the lockfile, read from `node_modules/@huggingface/transformers/package.json`) is used only for Kokoro TTS, in the main process, with `allowRemoteModels = false` and a vendored/cache `localModelPath`. | `package.json` deps; `src/main/kokoro.ts:63-89` |
| F8 | The existing request pin covers the renderer `persist:ordis-habitat` session's `webRequest` only; it does not see Node-side network calls from the main process (where Transformers.js runs). | `index.ts:68-78`; `src/shared/security/habitatRequest.ts:47` |
| F9 | Measured on this box: with `allowRemoteModels=false` and no local model, `pipeline('feature-extraction', …)` throws "file was not found locally" and made zero fetch/http/net calls (spy probe, then `tests/retrieval.test.ts`). | `tests/retrieval.test.ts` (last `retrieval makes zero network calls` case) |
| F10 | README already claims memory "survive[s] relaunch" — true for memory.json, was not true for conversation. | `README.md:81` |

Note: the gap doc cites `engine.ts:23-40,43-65` for F2 (`JARVIS-GAP-2026-12-04.md:47`); at b2bd97b the functions are at 26-45 and 47-67.

## 2. Requirements challenged

1. **"Persist history" → persist the last 40 turns only (same cap as RAM), not an unbounded log.** An unbounded plaintext transcript is a privacy liability with no consumer yet; retrieval over old conversation needs summaries first. Revisit when summaries ship.
2. **JSONL append log → single JSON file via the existing atomic write.** 40 messages is a few KB; whole-file atomic rewrite reuses tested code (F5, F6) and avoids partial-line repair logic. JSONL only if/when an archive is approved.
3. **"Embedding retrieval" first → BM25 first, embeddings optional.** Current memory is a handful of short items (F1); BM25 needs no model files (no ~20+ MB bundle decision), is deterministic, and is the required fallback anyway. Embeddings ship only if the recall eval shows BM25 misses (paraphrase cases).
4. **"Network calls checked with `habitatRequest.ts` logging" (gap doc :147) cannot work for retrieval** (F8). Replaced by a unit-level network guard that spies fetch, http/https, net, tls and dns (`tests/helpers/networkGuard.ts`). A packaged-app check (e.g. run with network off) is still needed for release.
5. **"LLM-assisted extraction" → model *proposes*, Operator confirms, nothing is saved silently.** Keeps the current explicit-capture contract; also limits prompt-injection writes into long-term memory.
6. **Recall target 85% / 50 items is a placeholder (gap doc A4).** No score is claimed until the Evaluation Lead's final set exists. This phase defines the format and a retrieval-only hit@k harness.
7. **Forget controls:** existing "forget …" voice path covers memory.json. A "clear conversation history" control is required now that chat is on disk — proposed for phase 2 (small), flagged for Dev CEO.

## 3. Design

### 3.1 Persistent history (implemented, slice 1)
- File: `<userData>/history.json`, `{ "version": 1, "messages": ChatMessage[] }`, capped to `HISTORY_CAP = 40`.
- Write: `writeFileAtomic(file, json, 0o600)` on every `persist()` (each turn and `before-quit`).
- Read: `readOrQuarantine` at startup next to `loadMemory()`; invalid JSON or wrong shape → `history.json.corrupt-<ts>`, start empty. Malformed single entries are dropped, not quarantined.
- Code: `src/shared/memory/chatHistory.ts` (pure parse/serialize/cap), `src/main/historyStore.ts` (file I/O, testable without Electron), `src/main/store.ts` (`loadHistory`/`saveHistory`), `src/main/index.ts` (wiring).
- Prompt behaviour unchanged: still last 16 turns (F3), now including turns from before relaunch.

### 3.2 Model-proposed memories with confirmation (phase 2, design only)
- After a live reply, a second small prompt (or a tool call once R2 lands) returns at most N candidate items `{kind: like|dislike|fact|note, text, evidence_turn_id}`.
- Candidates are held in RAM as `pending`; Ordis asks in-character ("Shall I log that, Operator?") and the overlay shows Save / Discard. Only an explicit yes writes memory.json. No silent writes; regex capture stays as the explicit path.
- Dedupe against existing items (normalised text, then BM25 score threshold).

### 3.3 Retrieval (spike in `src/shared/memory/retrieval.ts`, not wired)
- Memory flattened to items (`itemsFromMemory`). `retrieve(query, items, {k, embedder})` → top-k with `method: 'embedding' | 'bm25'` and `fallbackReason`.
- Embedder is injected; `src/main/localEmbedder.ts` sets `env.allowRemoteModels = false` and a local `localModelPath` before creating the pipeline and again before each embed; returns `null` if model files are missing (fail closed).
- Model files: proposal `Xenova/all-MiniLM-L6-v2` (quantised ONNX), vendored into extraResources like Kokoro (`scripts/vendorVoiceExtras.cjs`) — **size and licence not verified yet; decision deferred until eval says embeddings are needed.**
- Wiring (phase 2): `composeMessages` gets `retrieved` items instead of `formatMemoryBlock(memory)` pasting everything; always include address/name; inject top-k (k≈5) under "Relevant memory". Keep paste-all when total items ≤ k (no regression for small memories).

### 3.4 Privacy invariants
- Memory and history never leave the device except as part of the prompt the Operator already sends to their configured model endpoint (unchanged behaviour). No telemetry added.
- Retrieval performs zero network I/O (unit-tested with the guard).
- history.json is 0600.

## 4. Recall eval
Format and retrieval-only harness: `eval/recall/README.md`, `eval/recall/harness.ts`, three **synthetic seed** lines in `eval/recall/recall.seed.jsonl`. The 50-item set is to be authored with the Assistant Evaluation Lead.

## 5. Assumptions
- A1. 40 turns is the right persisted cap (copied from the RAM cap; not user-validated).
- A2. Plaintext-at-rest (0600) is acceptable for history, as for memory.json today; encryption via `safeStorage` is possible but not proposed yet.
- A3. The network guard catches calls made through the patched module exports; a library holding a pre-captured reference, or native code opening sockets, would bypass it. The probe and the test import Transformers.js after the guard is installed.
- A4. Main-process wiring is verified by a source-guard test and code reading; the Electron app was not launched on the box (no display).

## 6. Recall measurements on `recall.v1.jsonl` (retrieval hit@k only; no figure is a target or a pass)

Set: `eval/recall/recall.v1.jsonl` (50 items, 44 with expected memories, 6 abstain) and
`recall.corpus.v1.json` (55 synthetic memories) from the Assistant Evaluation Lead, branch
`eval/recall-set-v1` @ `9d10fb6`, merged into this branch at `04dd013`. 85% end-to-end stays a placeholder
(gap doc A4); hit@k is a retrieval proxy, not end-to-end recall.

Machine for all runs: this box (Linux 6.12.113+ x86_64, 8 vCPU, Node v24.22.1), not the Mac Mini.
"hit" = all expected ids in top k; "stale" = expected id ranked above every surfaced superseded id
(temporal items); abstain rows report how often retrieval returned nothing.

### 6.1 BM25 baseline (pre-v2 ranking)
Command: `npx vite-node eval/recall/run.ts` at `04dd013` (before any ranking change). Output saved from
the run; matches the Evaluation Lead's reported numbers.

| category | k=3 | k=5 |
|---|---|---|
| fact | 6/6 | 6/6 |
| paraphrase | 0/7 | 0/7 |
| temporal | 5/6, stale 1/6 | 5/6, stale 1/6 |
| multi | 5/6 | 6/6 |
| distractor | 6/6 | 6/6 |
| abstain (empty) | 2/6 | 2/6 |
| preference | 6/6 | 6/6 |
| disambiguation | 7/7 | 7/7 |
| **all scored** | **35/44** | **36/44** |

### 6.2 (a) Newer-over-superseded preference
- Timestamp finding: OperatorMemory stores no per-item time, only a whole-object `updatedAt`
  (`src/shared/types.ts:28-36`, interface `OperatorMemory`). Notes/likes/dislikes are append-only arrays (`rememberNote` pushes,
  `src/shared/memory/operatorMemory.ts:65-73`; `applyProposal` pushes, `src/shared/memory/proposals.ts`),
  so array index is the recency signal. `MemoryItem.createdAt` (optional ordinal) is set from that index in
  `itemsFromMemory`; the eval uses list position (the README defines array order as time order). Facts are
  overwritten by key, so they never need supersession. Real per-item timestamps = schema change, proposed below.
- Rule (`preferNewer` / `rankMemories`, `src/shared/memory/retrieval.ts`): BM25 over 2k candidates; a newer
  item of the same kind that shares >= 2 rare tokens (df <= max(3, 10% of items)) with an older one and scores
  >= 0.75x of it moves directly ahead of it; then top k. Nothing is dropped.
- Iterations: 2. Iteration 1 (no rare-token filter) scored all 32/44 at k=3 (multi 3/6, preference 5/6)
  because "Operator likes …" template words linked unrelated likes; iteration 2 added the df filter.
- Command: `npx vite-node eval/recall/compare.ts` (adds `eval/recall/compare.ts`; data files untouched).

| category | bm25 k=3 | +recency k=3 | bm25 k=5 | +recency k=5 |
|---|---|---|---|---|
| temporal | 5/6, stale 1/6 | 5/6, stale **5/6** | 5/6, stale 1/6 | 5/6, stale **5/6** |
| multi | 5/6 | **4/6** | 6/6 | 6/6 |
| all other categories | unchanged | unchanged | unchanged | unchanged |
| **all scored** | 35/44 | **34/44** | 36/44 | 36/44 |

Per-item: stale fixed on r-014, r-015, r-017, r-019; r-018 is still a miss (the newer note shares no word
with the question; a paraphrase problem). Regression at k=3 only: r-020 ("two Maras") — "Sister Mara's
bakery" (newer) was moved ahead of a correct Mara note, i.e. same subject, different attribute, treated as an
update. Runtime injects k=5 (`MEMORY_INJECT_K`), where hits are unchanged, so recency is **on** in the prompt
path. Caveat: the rule was tuned on this same set (no held-out split), so these numbers flatter it.

### 6.3 (b) Local embedder (Transformers.js, eval-only model copy)
- Model: `Xenova/all-MiniLM-L6-v2` at revision `751bff37182d3f1213fa05d7196b954e230abad9`. Licence
  **Apache-2.0**: Hub API tag `license:apache-2.0` and README front matter `license: apache-2.0`
  (https://huggingface.co/api/models/Xenova/all-MiniLM-L6-v2, opened 2026-12-04); upstream
  `sentence-transformers/all-MiniLM-L6-v2` is also tagged `license:apache-2.0`
  (https://huggingface.co/api/models/sentence-transformers/all-MiniLM-L6-v2).
- Size (`stat -c %s`): `onnx/model.onnx` (fp32) 90,387,606 bytes; `onnx/model_quantized.onnx` (q8)
  22,972,370 bytes; tokenizer.json 711,661 bytes. Fetched once with curl for the eval into
  `/workspace/ordis-memv2-models` (box only, not committed, not bundled). Retrieval loads it with
  `allowRemoteModels = false` (`src/main/localEmbedder.ts`).
- **Finding: q8 is unreliable on the eval box.** Same text, same process, repeated calls: 64 of 105
  vectors differed, min cosine -0.10 (Node 24.22.1); 9 of 105, min cosine 0.12 under Node 20.20.2
  (`npx node@20`). Single-thread / no-graph-optimisation session options did not fix it across processes.
  fp32: 0 of 105 differed in two runs. So the embedder defaults to fp32; q8 on the M1 is **untested**.
- Zero network: `ORDIS_EMBED_MODEL_ROOT=/workspace/ordis-memv2-models npx vitest run tests/localEmbedderReal.test.ts`
  runs the real model under the network guard (0 calls). Skipped when the env var is unset (CI).
- Command: `npx vite-node eval/recall/compare.ts --embed /workspace/ordis-memv2-models`; run twice,
  outputs byte-identical (`diff`). Embed rows below; bm25 rows are in 6.1/6.2.

| category | embed k=3 | embed+recency k=3 | embed k=5 | embed+recency k=5 |
|---|---|---|---|---|
| fact | 6/6 | 6/6 | 6/6 | 6/6 |
| paraphrase | **7/7** | **7/7** | **7/7** | **7/7** |
| temporal | 6/6, stale 2/6 | 6/6, stale **5/6** | 6/6, stale 2/6 | 6/6, stale **5/6** |
| multi | 5/6 | 5/6 | 5/6 | 5/6 |
| distractor | 6/6 | 6/6 | 6/6 | 6/6 |
| abstain (empty) | 0/6 | 0/6 | 0/6 | 0/6 |
| preference | 6/6 | 6/6 | 6/6 | 6/6 |
| disambiguation | 7/7 | 7/7 | 7/7 | 7/7 |
| **all scored** | **43/44** | **43/44** | **43/44** | **43/44** |

- Remaining misses with embed+recency, k=5: r-020 (multi, "two Maras": the bakery and violin notes about the
  sister outrank one of the expected notes) and r-018 (temporal stale: old 10 km note still ranks above the
  half-marathon note).
- Abstain: cosine ranking always returns k items (0/6 empty), so "not in memory" questions get filler.
  Needs a similarity floor, tuned on a held-out split, not on this set.
- Cost: 172 ms per query on the box (50 queries; 1 + 55 single-text fp32 embeddings each, no caching),
  measured with `Date.now()` around `runRetrievalEval`. Item vectors can be cached at save time (then one
  embedding per turn); Mac timing unmeasured.
- The prompt path still uses BM25 + recency (embedder off by default, as asked). Turning it on needs:
  Dev CEO / Prince decision on bundling ~90 MB (fp32) or validating q8 on the M1, a vector cache, and an
  abstain floor.

## 7. Next-design improvements (from the measurements)
1. Hold out part of the set (or get a second set from the Evaluation Lead) before tuning anything further;
   recency and the embedder were both judged on the same 50 items.
2. Test q8 on the M1. If it is stable there, bundle 23 MB instead of 90 MB.
3. Add per-item `createdAt` to OperatorMemory (schema v2, with migration) so recency does not depend on
   array order, and so facts overwritten by key keep history.
4. Similarity floor for abstain; then end-to-end recall with a model (Evaluation Lead's R6 harness).

## 8. Phase 2 status (built on this branch)
- **Clear conversation history** (`73373ec`): Settings button (with confirm dialog) → `history:clear` IPC →
  `clearConversationHistory()` empties RAM and atomically writes an empty history.json. Chat phrases
  ("clear our conversation", "wipe the chat history", "forget this conversation") go through the existing
  habitat command layer (`handleHabitatTurn`, `src/shared/habitat/tasks.ts`), the same layer that handles
  mute/unmute. memory.json is untouched.
- **Top-5 injection** (`e58b51e`, recency added in `5de52b7`): `composeMessages` → `formatMemoryBlock(memory, latest)`;
  more than 5 items → top-5 keyword matches for the current turn; 5 or fewer → byte-identical pre-v2 prompt
  (pinned in `tests/memoryInjection.test.ts`). Covered by the network guard.
- **Proposals** (`5b1a924`): implicit statements on the live path ("I like jazz", "I work nights") no longer
  write memory.json; they become proposals in `<userData>/proposals.json` (atomic write, 0600, quarantine,
  cap 20). Confirm via chat ("log it", "log them all") or Settings **Log**; reject via "discard" or Settings
  **Discard**. Explicit commands ("remember that…", "note that…", "don't forget…") still save directly: the
  command is the confirmation. `proposalsFromModelOutput` defines the model-proposal contract; the
  extraction call itself is not wired.
