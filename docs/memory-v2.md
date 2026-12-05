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
- A2. Plaintext-at-rest (0600) is acceptable for history and memory.json; encryption via `safeStorage` is possible but not proposed yet.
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

**Dev CEO decision (PR #5):** keep recency on the shipped BM25 path. Rationale (held-out, section 11, Linux
x86 box, not M1): stale-correct 1/10 → 5/10 at the cost of one hit (32/42 → 31/42 at k=5; 28/42 → 27/42 at
k=3). The shipped prompt uses k=5.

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
  A similarity floor was tried (section 9.2) and removed after it failed on held-out; abstain will be
  handled end-to-end with the Evaluation Lead.
- Cost: 172 ms per query on the box (50 queries; 1 + 55 single-text fp32 embeddings each, no caching),
  measured with `Date.now()` around `runRetrievalEval`. Item vectors can be cached at save time (then one
  embedding per turn); Mac timing unmeasured.
- The prompt path still uses BM25 + recency (embedder off by default, as asked; recency kept, see 6.2).
  Turning the embedder on needs a Dev CEO / Operator decision on bundling ~90 MB (fp32) or validating q8
  on the M1, plus the vector cache.

## 7. Next-design improvements (from the measurements)
1. Hold out part of the set (or get a second set from the Evaluation Lead) before tuning anything further;
   recency and the embedder were both judged on the same 50 items.
2. Test q8 on the M1. If it is stable there, bundle 23 MB instead of 90 MB.
3. Add per-item `createdAt` to OperatorMemory (schema v2, with migration) so recency does not depend on
   array order, and so facts overwritten by key keep history.
4. Handle abstain end-to-end with the Evaluation Lead (a similarity floor was tried and removed; section 9.2).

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

## 9. Phase 3 (schema v2, abstain-floor experiment, vector cache)

### 9.1 Memory schema v2 (`cf7c083`)
- Pattern source: Nomo's additive v4 -> v5 migration, `/workspace/nomo-lift-data-dev/src/migrate.ts:25-48`
  (commit `cca7730`, a local checkout with no git remote; tests `tests/migration-v5.test.ts`). That code returns
  `already-current` at the current schema (`:34`), writes a pre-migration copy only if none exists (`:36-41`),
  writes nothing else when the copy fails (`:42-44`), then adds the new data (`:45-46`). The Ordis repo had no
  earlier migration code (`rg -n -i 'v4|v5|migrat'` over `*.ts`/`*.md` at `f0c48f9` found none).
- Ordis mirror: `src/main/memoryMigration.ts` `loadAndMigrateMemory`: missing / quarantined (corrupt, unchanged
  behaviour) / already-current / migrated / backup-failed / write-failed. Copy = exact v1 bytes to `memory.v1.bak.json`
  (atomic, 0600), never overwritten. On copy failure memory.json is untouched and the upgrade retries next start.
- v2 = v1 fields unchanged + `schemaVersion: 2` + `itemMeta` (`{createdAt, migrated?}` keyed by
  `like:<text>`, `dislike:<text>`, `note:<text>`, `fact:<key>=<value>`; `src/shared/types.ts`
  `OperatorMemory.itemMeta`). Migrated items get `createdAt = updatedAt - (n - 1 - i)` per list, so the
  recency order is exactly the old append order, flagged `migrated: true`. New items get the save time;
  removed items lose their metadata; a changed fact value gets a new time. No per-item `id`: nothing needs it
  yet (the vector cache keys by text hash).
- Old readers / downgrade: a v1 build (b2bd97b `parseMemoryJson`) reads a v2 file with every item intact and
  ignores the extras (tested). If it then saves, `schemaVersion` and `itemMeta` are dropped; the next v2
  start migrates again with estimated times and keeps the first copy. Real creation times are lost in that case.
- **Permissions (Dev CEO decision, PR #5):** memory.json is written 0600 (`PRIVATE_FILE_MODE`). An existing
  0644 memory.json or `memory.v1.bak.json` is chmod'd to 0600 on load and on migration; the same tightening
  applies to history.json, proposals.json, memory-vectors.json, and their `.corrupt-*` sidecars
  (`src/main/privateFile.ts`). tasks.json is also written 0600 now and tightened on load.
- **Degraded mode (Principal QA F1, `docs` addendum):** if the pre-migration copy or the final v2 write fails,
  `loadMemoryGuarded` (`src/main/memoryMigration.ts`) never throws: it returns the upgraded memory in RAM,
  logs one line, and sets `memoryDegraded`; `saveMemory` then skips writing memory.json for the session so a
  v1 file is never overwritten without a copy. Consequence (by design, flagged): memories added in a degraded
  session are not persisted; Settings shows a notice (`memory:status`). The next start retries the upgrade.
  The `load-failed` branch is a defensive catch with no unit test (quarantine errors are already swallowed).
- **Atomic write hardening (Principal QA N2):** temp name is random (`crypto.randomBytes(8)`), opened `wx`
  at 0600, and the requested mode is applied with `fchmod` just before the rename, so a temp is never
  world-readable and a stale temp is never reused. Default mode for other callers is still 0644.
- **IPC sender check (Principal QA N4):** `history:clear`, `proposals:list|confirm|reject` and `memory:status`
  trust only the Settings window's WebContents (`src/main/ipcSender.ts`, same rule as `fromOverlay` in PR #3).

### 9.2 Abstain floor — recorded negative result (removed from this PR)
The floor shipped in `41977fa` and was **removed from the code** after held-out evaluation (Dev CEO
decision, PR #5). Measurements below are kept as a recorded negative result. They were produced on a
Linux x86 box, not the M1. Abstain will be handled end-to-end with the Evaluation Lead; do not retune
this rule on held-out or put it back without a new held-out set.

TUNING-SET numbers (recall.v1, the set the rule was chosen on):
- Raw top-1 cosine does not separate: abstain top-1 {0.269, 0.313, 0.364, 0.647, 0.661, 0.713} vs answerable
  lowest {0.266, 0.317, 0.321, …}. The top-1 z-score (top cosine vs mean/sd over all items) does: abstain
  {2.42, 2.60, 3.78, 3.99, 4.96, 5.03} vs answerable lowest {2.72, 2.84, 3.07, …}. Floor frozen at
  z = 2.65 (between 2.60 and 2.72; margin 0.07 to the nearest answerable item, i.e. fragile).
- Found while testing: the largest possible top-1 z over n items is sqrt(n - 1), so for n <= 8 a 2.65 floor
  would always abstain. The floor only applies from 20 items up (`EMBED_ABSTAIN_MIN_ITEMS`).
- BM25 top-1 floor 2.8 tried: abstain empty 2/6 -> 4/6 but hits 36/44 -> 33/44 at k=5, so it stays off.
- Command (at the time; `--floors` and the floor column have since been removed from `compare.ts`):
  `npx vite-node eval/recall/compare.ts --floors --embed /workspace/ordis-memv2-models`.

| tuning set, k=5 | embed+recency | embed+recency+floor | bm25+recency | bm25+recency+floor 2.8 |
|---|---|---|---|---|
| abstain (empty) | 0/6 | 2/6 | 2/6 | 4/6 |
| all scored hits | 43/44 | 43/44 | 36/44 | 33/44 |
| other categories | — | unchanged | — | temporal 5->4, multi 6->4 |

The three remaining abstain misses are near-lures (Dr. Okafor's phone, Atlas's age, the Velden airline): a
related memory exists, so no similarity floor can tell them apart. That needs the end-to-end model check.

### 9.3 Item vector cache (`1d3dc34`)
- `src/main/vectorCache.ts`: `<userData>/memory-vectors.json` (atomic, 0600, quarantine). Entry key =
  sha256(model id, revision, dtype, text), so a model, revision or dtype change, or a text edit, misses. Entries
  for texts no longer in memory are pruned on each sync. `saveMemory` triggers a sync only if an embedder has
  been registered (`setMemoryEmbedder`); nothing registers one at runtime.
- Measured on the box (fp32, recall.v1 corpus, `Date.now()`): building the cache for 55 items took 237 ms;
  cache file 446,265 bytes; then 50 queries with the cached embedder took 248 ms (5.0 ms/query, hit 43/44 at
  k=5), against 172 ms/query uncached (section 6.3).

## 10. Trade study: shipping the embedder (method: criteria and weights first, then scores, then conclusion)

Question: how (if at all) should the local embedding model ship? Routine implementation choices are not
part of this; it compares named alternatives, so the harness trade-study rule applies.

### 10.1 Criteria and weights (fixed before scoring)
| Criterion | Weight | 5 = best |
|---|---|---|
| Runtime privacy / no network | 25 | memory never needs the network |
| Recall quality | 25 | best measured hit@k, paraphrase and stale handling |
| App size impact | 15 | adds nothing to the download |
| Evidence on target hardware (M1) | 15 | already shown to work on the Mac |
| Runtime cost | 10 | lowest latency and memory per turn |
| Effort and upkeep | 10 | least new code and moving parts |

Score = sum(weight x rating) / 100. Ratings are my judgement from the evidence cited (assumption), not
measurements.

### 10.2 Options and ratings
| Option | Privacy | Recall | Size | M1 evidence | Runtime | Effort | **Score** |
|---|---|---|---|---|---|---|---|
| A. Keep it off (BM25 + recency) | 5 | 2 | 5 | 5 | 5 | 5 | **4.25** |
| B. Bundle fp32 (90.4 MB) | 5 | 5 | 2 | 3 | 4 | 3 | **3.95** |
| C. Bundle q8 (23.0 MB, pending M1 validation) | 5 | 3 | 4 | 1 | 4 | 3 | **3.45** |
| D. Download on first run, opt-in only | 2 | 5 | 5 | 3 | 4 | 2 | **3.55** |

Computed with a short inline Python script (weights and ratings as in the tables; 4 options).

Rating evidence:
- Recall: A = 36/44 at k=5, paraphrase 0/7 (6.1). B = 43/44, paraphrase 7/7 (6.3). C = not measurable: q8
  vectors were unstable on the box (6.3), so rated mid. All tuning-set numbers; held-out in section 11.
- Size: byte counts from `stat` (6.3). The current packaged app size is **unknown** (not built on the box), so
  the relative cost of +90.4 MB is unverified.
- M1 evidence: A has no new model code. B: fp32 stable on x86 only. C: unstable on x86, untested on M1.
  D: same model as B.
- Runtime: 5.0 ms/query cached plus 172 ms/query uncached on the box (9.3); M1 and RAM unmeasured.
- Privacy D: a first-run download **conflicts with the "no network" memory rule**. Even opt-in, it adds an
  outbound request to huggingface.co and an integrity-check path. I found no justification that outweighs
  bundling, so D is flagged, not recommended.

### 10.3 Sensitivity
If recall's weight is 35 and size's is 5 (others unchanged), B scores 4.25 and A 3.95, so the order flips. The
decision hinges on how much paraphrase recall is worth against download size.

### 10.4 Findings vs recommendation
- Findings: the embedder fixes paraphrase misses on the tuning set (0/7 -> 7/7); fp32 is the only dtype that
  ran stably here; the size cost and M1 behaviour are unmeasured.
- Recommendation (to Dev CEO; a decision, not made here): **keep A (off) for this PR.** Revisit B once
  (1) the M1 checklist (section 12) passes, (2) held-out numbers confirm the gain, and (3) the packaged app size
  is known. Prefer C over B only if q8 is stable and matches fp32 recall on the M1. Do not pursue D.

## 12. M1 validation checklist (Mac Mini batch)

Record for each step: date, macOS version, RAM (Apple menu > About This Mac), commit, pass/fail, numbers.
Nothing below has been run on the Mac yet.

**A. q8 stability (decides option C)**
- [ ] Copy the model files (`Xenova/all-MiniLM-L6-v2` @ 751bff3: config, tokenizer, `onnx/model.onnx`,
      `onnx/model_quantized.onnx`) to a local folder. Network may be used for this copy only.
- [ ] Same-text repeat test for q8 and fp32: embed the 55 recall.v1 corpus texts plus 50 questions twice in one
      process and once in a second process; count vectors that differ and the minimum cosine. Pass = 0 differ.
      (Box result: q8 64/105 differed, min cosine -0.10; fp32 0/105.)
- [ ] If q8 passes: `npx vite-node eval/recall/compare.ts --embed <root>` with `EMBED_DTYPE` set to q8, run
      twice, outputs identical; compare against fp32 on recall.v1 (tuning) and held-out.

**B. Timings (`Date.now()` or `performance.now()`)**
- [ ] Embedder load time (first `createLocalEmbedder`), fp32 and q8.
- [ ] Cache build for 55 items; cached query ms/query over 50 queries; uncached ms/query.
- [ ] Peak RSS of the main process with the embedder loaded vs without (Activity Monitor or `ps -o rss`).
- [ ] `npm test` and `npm run build` on the Mac (Node version recorded).

**C. Relaunch and migration (packaged app, `npm run package:darwin-arm64`)**
- [ ] With a v1 memory.json from main @ b2bd97b in user-data: launch, then check `memory.v1.bak.json` exists
      (0600, identical bytes) and memory.json has `schemaVersion: 2`; relaunch, both files unchanged.
- [ ] Chat 3 turns, quit, relaunch, ask about turn 1: the reply uses it (history.json restored).
- [ ] Network off (Wi-Fi off): memory, recall, proposals and clear-history all work with no Harbor key.

**D. Settings and proposals UI**
- [ ] Settings > "Clear conversation history": confirm dialog appears; Cancel keeps history.json; OK empties it
      (and the next relaunch has no prior context); memory.json unchanged.
- [ ] Say "clear our conversation": same effect, in-character reply.
- [ ] Say "I like jazz records": Ordis asks to log it; Settings > Proposed memories lists it; **Log** adds it
      to memory.json; repeat with **Discard** and with chat "log it" / "discard"; proposals.json survives a relaunch.
- [ ] "remember that I like tea" saves directly with no proposal (accepted decision).
- [ ] Layout: the proposals list and buttons fit the Settings sheet without overflow (screenshot).

## 11. Held-out evaluation (evaluation only; nothing tuned on it)

- Set: `eval/recall/recall.heldout.v1.jsonl` (54 items, 42 scored, 12 abstain) over
  `recall.corpus.heldout.v1.json` (78 memories), from the Assistant Evaluation Lead, branch
  `eval/recall-heldout-v1` (items frozen at `38a8d94`; branch head `fcf5231`), merged at `e901cd6`.
- Settings frozen before the run: last code change to `src/` was `1d3dc34`; recency (shared >= 2 rare tokens,
  df <= max(3, 10%), ratio 0.75) and floor (z 2.65, >= 20 items) were chosen on recall.v1 only.
- Command: `npx vite-node eval/recall/compare.ts --set heldout --embed /workspace/ordis-memv2-models` at
  `e901cd6`, box (Linux x86_64, Node 24.22.1). The first invocation was cut off by the tool after the k=3
  table; it was re-run unchanged, and the k=3 table matched the cut-off output exactly (`diff`). Totals match the
  Evaluation Lead's reported numbers (BM25 28/32, +recency 27/31, embed+recency 35/39, abstain 0/12).

| category | bm25 k3/k5 | bm25+recency k3/k5 | embed+recency k3/k5 | embed+recency+floor k3/k5 |
|---|---|---|---|---|
| fact | 5/5, 5/5 | 5/5, 5/5 | 4/5, 4/5 | 4/5, 4/5 |
| paraphrase | 0/6, 0/6 | 0/6, 0/6 | 5/6, 5/6 | 4/6, 4/6 |
| temporal hit (stale ok) | 8/10 (1), 9/10 (1) | 8/10 (5), 9/10 (5) | 8/10 (8), 9/10 (8) | 8/10 (8), 9/10 (8) |
| multi | 0/5, 3/5 | 0/5, 2/5 | 2/5, 5/5 | 2/5, 5/5 |
| distractor | 5/5, 5/5 | 5/5, 5/5 | 5/5, 5/5 | 5/5, 5/5 |
| abstain (empty) | 1/12 | 1/12 | 0/12 | 1/12 |
| preference | 4/5, 4/5 | 3/5, 4/5 | 5/5, 5/5 | 5/5, 5/5 |
| disambiguation | 6/6, 6/6 | 6/6, 6/6 | 6/6, 6/6 | 6/6, 6/6 |
| **all scored** | **28/42, 32/42** | **27/42, 31/42** | **35/42, 39/42** | **34/42, 38/42** |

(The plain `embed` column, without recency: 35/42 and 39/42, stale 2/10.)

Findings (held-out):
- The embedder's gain holds: +7 hits at both k over BM25 (paraphrase 0/6 -> 5/6, multi at k=5 3/5 -> 5/5).
- Recency holds for staleness (BM25 1/10 -> 5/10; embed 2/10 -> 8/10) but costs one BM25 hit at each k
  (preference at k=3, multi at k=5), the same same-subject-different-attribute failure seen on v1 (r-020).
  With the embedder it costs nothing.
- **The abstain floor did not generalise (recorded negative result; logic removed from this PR):**
  abstain 0/12 -> 1/12 and one paraphrase hit lost (39 -> 38 at k=5). The 0.07 z margin on v1 was too thin.
  Dev CEO decision: remove the floor; handle abstain end-to-end with the Evaluation Lead.
- Trade study (section 10) update: held-out confirms the recall gap behind B's recall rating. The
  recommendation is unchanged (A for this PR; revisit B after the M1 checklist and an app-size number).
