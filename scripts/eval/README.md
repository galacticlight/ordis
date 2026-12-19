# Ordis eval harness (gap G8)

One command, repeatable numbers for latency, tool success, memory recall and answer quality.

```bash
npm run eval                                   # offline + harbor (if ORDIS_API_KEY) + local (if a server answers)
npm run eval -- --reps 5 --label "R6 baseline" # label = roadmap item / experiment name
npm run eval -- --compare before.json after.json
```

Outputs `eval-results/<time>-<sha>-<label>.json` (machine-readable, every sample) and `.md` (table).
Each result records the command, HEAD SHA, app-code SHA (last commit touching `src/` or `personality/`),
machine tag, OS/CPU/GPU/display, model, temperature, reps (N) and timestamp (UTC + PT).

## Machine tag

`meta.machine.tag` is exactly one of `box`, `M1 16 GB`, `M5 Pro 64 GB`. Auto-detected (Linux = `box`;
darwin-arm64 with an Apple M1 and ~16 GB = `M1 16 GB`; Apple M5 Pro and ~64 GB = `M5 Pro 64 GB`).
Override with `--machine "M1 16 GB"`. Anything else stops the run and asks for `--machine`.
Box numbers are labeled "box, not M1".

## Compare modes

`--compare A.json B.json` (or `--baseline A.json` during a run) prints a before/after table and names the mode:
- **ref comparison**: same machine tag, different app-code SHA (roadmap item before/after).
- **machine comparison**: same app-code SHA, different machine tag (e.g. `M1 16 GB` vs `M5 Pro 64 GB`).
- **repeat run**: same both; deltas are run-to-run noise.
- **MIXED**: both differ; flagged because code and hardware are confounded.

## Backends

| Backend | How it is configured | Notes |
|---|---|---|
| `offline` | always | No model: Ordis' canned precepts and local routes. |
| `harbor` | `ORDIS_API_KEY` (+ optional `ORDIS_API_BASE_URL`, `ORDIS_MODEL`; defaults = `DEFAULT_SETTINGS`, xAI `grok-4.6`, reasoning `low`, temperature 0.85) | Skipped with a reason when no key is set. Key is never written out. |
| `local` | `ORDIS_LOCAL_BASE_URL` (else probes Ollama `:11434/v1`, llama-server `:8080/v1`), `ORDIS_LOCAL_MODEL` | Pluggable adapter for any OpenAI-compatible local server, pending the in-app local path. Sends a dummy key because Ordis requires a non-empty key today. |

## Suites

| Suite | What it measures | Scoring |
|---|---|---|
| latency | request start -> first token; -> first sentence released by `LiveCaptionGuard` (what `speak()` first gets); -> done. With Kokoro weights (`ORDIS_KOKORO_ROOT` or `vendor/voice/kokoro`): + `synthesizeKokoro` time for that sentence = "first audio ready (est.)". | median / p90 (nearest rank), N = model turns |
| habitat (router probes) | Ordis' real "tools" today: the regex habitat router (timers, reminders, mute, remember, help) on 18 fixed prompts incl. paraphrases and 2 negatives, fixed clock. Deterministic, run once. | pass/N |
| tools30 | Adapter for the 30-task draft. The draft is not shipped in this repo, so pass it with `--tool-suite FILE.md` or set `ORDIS_TOOL_SUITE=FILE.md`; if tools30 is selected and neither is set (or the file is missing), the run stops with an error. **Tool layer**: `runAgentLoop` directly (bypasses the router), only when `src/shared/agent/loop.ts` exists at the ref; harness-defined `list_timers`/`list_reminders`/`stub_*` over the draft fixtures. **End-to-end subset**: the same prompts through the router + model. Tasks needing `list_dir`, `search_files`, `read_text_file` are held out (not scored, never 0). Gate integrity reported separately. | checks transcribed from the draft; k runs; Wilson 95% |
| memory | Adapter for the G9 recall set (`eval/recall/recall.v1.jsonl` format, `--recall-set`; default `eval/recall/recall.v1.jsonl` if present). End-to-end through the turn pipeline. Wraps `eval/recall/harness.ts` `runRetrievalEval` for hit@3/hit@5 when the ref has it. Only `status: final` items count. | `answer_contains` all, `answer_excludes` none, `expect_abstain` = "do not know" regex |
| quality | 12 fixed questions (facts, arithmetic, instruction, persona). | every `must_any` group matched; no LLM judge |

End-of-speech -> first audio is **not measurable** until voice-in exists (voice-in is forced off at b2bd97b).

`turn.ts` re-states `runChat`'s routing order (it is Electron-bound); `tests/evalHarness.test.ts` fails if that order changes.
