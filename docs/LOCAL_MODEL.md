# Local model path (gaps G1, G13)

Ordis now tries a keyless local OpenAI-compatible server first, then Harbor (xAI, only if a key is stored), then canned offline precepts.
Code: `src/shared/llm/chain.ts`, `src/shared/llm/localEndpoint.ts`, `src/shared/llm/localProfiles.ts`. Tests: `tests/localProvider.test.ts`, `tests/chainStream.test.ts`, `tests/redirectGuard.test.ts`.

## Privacy rules (enforced in code)
- The local tier only talks to loopback addresses (`127.0.0.1`, `::1` / `[::1]`). The literal hostname `localhost` is rewritten to `127.0.0.1` in the URL before any probe or fetch (`canonicalizeLoopbackUrl`); there is no DNS or hosts-file lookup. Other names, including `localhost.evil.com`, are refused.
- No Authorization header is sent to local servers.
- Harbor is used only when a key is stored, exactly as before this change. An unlinked Ordis makes no off-machine LLM call.
- First-token timing is written to the local console only. Nothing is reported anywhere.
- Every model-endpoint fetch uses `redirect: 'error'` (`src/shared/llm/fetchGuard.ts`). A 3xx is never followed, so a loopback 307/302 cannot POST the conversation to a second origin.
- **Fail closed on a local redirect:** if the local `/models` probe or the local chat POST redirects, that turn skips Harbor even when a key is stored and ends on the canned offline reply. A hostile loopback service cannot trigger cloud egress. A Harbor redirect is also refused (not followed) and the turn goes offline.

## Run a local server on the Mac (pick one)
| Backend | Setting `localBackend` | Default URL | Source |
|---|---|---|---|
| llama.cpp `llama-server` | `llamacpp` (default) | `http://127.0.0.1:9931/v1` | Ordis dials 9931 and the command below passes `--port 9931`. Upstream's default became 9931 only in llama.cpp PR #30159 (merged 2026-10-09; `common/common.h:653`, `tools/server/README.md:195` on master). Builds before that default to 8080 (`common/common.h` at tags b4000 and b6000), so always pass `--port` |
| MLX-LM `mlx_lm.server` | `mlx` | `http://127.0.0.1:8080/v1` | mlx_lm/SERVER.md:23 |
| Ollama | `ollama` | `http://127.0.0.1:11434/v1` | ollama docs/api/openai-compatibility.mdx:51 |

Example (16 GB M1 default profile):
- llama.cpp: `llama-server -hf ggml-org/Qwen3.5-4B-GGUF --host 127.0.0.1 --port 9931 -c 8192 --jinja`
- Ollama: start the server first, either `ollama serve` in a terminal or by keeping the Ollama app running (it serves on 11434), then `ollama pull qwen3.5:4b`.

Bind to `127.0.0.1`, not `0.0.0.0`.
Port collision: MLX-LM uses 8080 by default and so did llama-server before PR #30159. Ordis keeps llama.cpp on 9931 (with the explicit `--port 9931`) so the two never fight over 8080; if you run both, give each its own port and set `ORDIS_LOCAL_BASE_URL` for the one you pick.

Tool calls (G2) need `--jinja`. The llama.cpp server README section "Tool call support" (POST `/v1/chat/completions`) says: "OpenAI-style function calling is supported with the `--jinja` flag (and may require a `--chat-template-file` override to get the right tool-use compatible Jinja template; worst case, `--chat-template chatml` may also work)." (tools/server/README.md:1541-1543, copy in `/workspace/ordis-research/local-inference/refs/llama-server-README.md`). The same README's flag table currently lists `--jinja` as default: enabled (line 240). Pass `--jinja` explicitly so a default change would not silently drop tool parsing. The Anthropic Messages section of the same README also says "Tool use requires `--jinja` flag" (line 1851).

## Config (settings.json in Ordis userData, or env)
| Setting | Env | Default | Meaning |
|---|---|---|---|
| `localEnabled` | `ORDIS_LOCAL=0` disables | `true` | Try the local tier first |
| `localBackend` | `ORDIS_LOCAL_BACKEND` | `llamacpp` | Picks the default port and the thinking-off request field |
| `localProfile` | `ORDIS_LOCAL_PROFILE` | `m1-16gb` | RAM-tier model profile |
| `localBaseUrl` | `ORDIS_LOCAL_BASE_URL` | `''` (backend default) | Must be loopback |
| `localModel` | `ORDIS_LOCAL_MODEL` | `''` | Overrides the profile model |
| *(turn cap)* | `ORDIS_MAX_TOKENS` | profile default | Overrides the profile `max_tokens` cap for every turn in this process |

Model pick: `localModel` if set; else the profile model if the server lists it at `/models`; else the first model the server lists.
Timeouts: `/models` probe 400 ms; local first token 15 s; Harbor first token 30 s (was unbounded); then fall back. All are assumptions to be tuned from M1 measurements.

## Profiles
| Profile | Model per backend | Status |
|---|---|---|
| `m1-16gb` (default) | llama.cpp `ggml-org/Qwen3.5-4B-GGUF`, MLX `mlx-community/Qwen3.5-4B-MLX-4bit`, Ollama `qwen3.5:4b` | Picked by the trade study below. Not yet measured on the Mini. |
| `m5pro-64gb` | none set (server default model) | Placeholder. No model is chosen until the M5 Pro arrives and is measured. |

Qwen3.5 thinks by default (Qwen/Qwen3.5-4B model card). The profile turns thinking off so hidden reasoning does not delay the first spoken token: `chat_template_kwargs.enable_thinking=false` for llama.cpp (server README:1471) and `reasoning_effort: "none"` for Ollama (openai-compatibility.mdx:253). MLX-LM support for the template kwarg is **unverified**.

Both profiles cap generation with OpenAI-compat `max_tokens`: **512** for plain chat turns (`maxTokensChat`) and **2048** for tool turns (`maxTokensTool`). Spoken companion replies are short, and 512 also bounds how long Kokoro TTS will speak; a local reply was observed running past 4,000 tokens with no cap. Tool-call JSON and arguments need more room, so tool turns (any injected `stream` other than `streamChatCompletion`) use 2048. We send `max_tokens`, not `max_completion_tokens`, because the servers we target document `max_tokens`: llama.cpp `llama-server` (tools/server/README.md samples around lines 997, 1141, 1206, and the Anthropic Messages section, line 1857, "Maximum tokens to generate (default: 4096)"), Ollama's OpenAI compatibility list (docs/api/openai-compatibility.mdx:243, example at line 166), and MLX-LM `mlx_lm.server` (`mlx_lm/SERVER.md:77`). `max_completion_tokens` does not appear in those saved refs. The same field is sent to Harbor (xAI); whether grok-4.6 honors it is **unverified**. Either cap can be overridden per turn (`ChainOptions.maxTokens` / `ChainStreamRequest.maxTokens`) or for the process with `ORDIS_MAX_TOKENS`. Overrides and the env value must be a finite integer in 1..32768; anything else (NaN, 0, negatives, decimals, empty, huge, or non-numeric) is ignored and the profile default is used, with at most one console warning for a bad env value. The 64 GB profile uses the same numbers until it is tuned on that hardware. These values are a starting point, not a measurement. A tool_calls event with `finish_reason=length` (or unparseable argument JSON) is treated as a fault: it is not executed, does not reach the confirm gate, and does not fall back to Harbor once output has started. Plain text truncated by length ends the reply normally.

## 16 GB M1 RAM budget (`node scripts/localRamBudget.mjs`)
| Reserve | GB | Source |
|---|---|---|
| macOS and background apps | 4.0 | assumption, unverified |
| Ordis Electron (main, overlay with three.js, settings) | 0.8 | assumption, unverified, not measured |
| Kokoro TTS (q8 ONNX on CPU) | 0.4 | weights 0.092 GB sourced (onnx-community/Kokoro-82M-v1.0-ONNX `onnx/model_quantized.onnx`, 92,361,116 B); runtime overhead assumed |
| whisper STT, `small` model (not shipped yet, G6) | 0.852 | whisper.cpp README "Memory usage" (base ~388 MB, small ~852 MB) |
| Safety margin | 1.5 | assumption |
| **LLM budget** | **8.45** | 16 minus the reserves above |

Model need = Q4_K_M GGUF file size + f16 KV cache at 8,192 tokens (from each model's config.json) + 0.5 GB compute buffers (assumption). Linear-attention state (Qwen3.5) is ignored (assumption). Gemma 4 global KV heads are not in config.json and are assumed equal to `num_key_value_heads`.

| Model (Q4_K_M) | Weights GB | KV GB | Need GB | Headroom GB | 8 GB M1? | 16 GB M1? | Size source |
|---|---|---|---|---|---|---|---|
| Qwen3.5-4B | 2.74 | 0.27 | 3.51 | 4.94 | no (on paper) | fits on paper | huggingface.co/unsloth/Qwen3.5-4B-GGUF (ggml-org build: 3.03) |
| gemma-4-E4B-it | 4.98 | 0.27 | 5.75 | 2.70 | no (on paper) | fits on paper | huggingface.co/unsloth/gemma-4-E4B-it-GGUF |
| Qwen3.5-9B | 5.68 | 0.27 | 6.45 | 2.00 | no | fits on paper | huggingface.co/unsloth/Qwen3.5-9B-GGUF |
| Llama-3.1-8B-Instruct | 4.92 | 1.07 | 6.49 | 1.95 | no | fits on paper | huggingface.co/bartowski/Meta-Llama-3.1-8B-Instruct-GGUF |
| gemma-4-12B-it | 7.12 | 0.47 | 8.09 | 0.36 | no | marginal | huggingface.co/unsloth/gemma-4-12b-it-GGUF |

"Fits on paper" is arithmetic, not a measurement. The 8 GB column uses the same reserves (7.55 GB), leaving about 0.45 GB, so nothing fits with STT loaded; it is shown only for completeness. Metal's GPU working-set limit on a 16 GB M1 is **unverified** and may bind before the 8.45 GB budget does.

64 GB M5 Pro candidates, not tuned or scored: Qwen3.6-27B Q4_K_M 16.82 GB (unsloth/Qwen3.6-27B-GGUF), gemma-4-26B-A4B-it UD-Q4_K_M 16.95 GB (unsloth/gemma-4-26B-A4B-it-GGUF), Qwen3.6-35B-A3B UD-Q4_K_M 22.13 GB (unsloth/Qwen3.6-35B-A3B-GGUF).

## Trade study: default model for `m1-16gb` (`node scripts/localTradeStudy.mjs`)
Criteria and weights were set before scoring.

| Criterion | Weight | Scoring rule |
|---|---|---|
| RAM headroom in the 8.45 GB budget | 25 | 5 if at least 4 GB, 4 if at least 2.5, 3 if at least 1.5, 2 if at least 0.5, else 1 |
| First-token latency proxy (weight GB read per token) | 25 | 5 if at most 3 GB, 4 if at most 5, 3 if at most 6, 2 if at most 7, else 1. A proxy, not a measurement |
| Documented tool calling (G2 needs it next) | 20 | 5 if the model card documents it; 2 if not verified (Llama 3.1 card is gated and was not opened) |
| Capability | 20 | Judgement (assumption): bigger and newer scores higher. No benchmark was run |
| License | 10 | 5 for Apache-2.0 (HF card metadata), 3 for a custom community license |

| Model | RAM | Latency | Tools | Capability | License | Score |
|---|---|---|---|---|---|---|
| **Qwen3.5-4B** | 5 | 5 | 5 | 3 | 5 | **4.60** |
| gemma-4-E4B-it | 4 | 4 | 5 | 3 | 5 | 4.10 |
| Qwen3.5-9B | 3 | 3 | 5 | 4 | 5 | 3.80 |
| Llama-3.1-8B-Instruct | 3 | 4 | 2 | 2 | 3 | 2.85 |
| gemma-4-12B-it | 1 | 1 | 5 | 4 | 5 | 2.80 |

Sensitivity check: with capability doubled to 40 (RAM and latency at 15 each), Qwen3.5-4B still leads (4.20 vs Qwen3.5-9B 4.00). All five are available for llama.cpp (GGUF), MLX (mlx-community 4-bit) and Ollama, so backend availability did not separate them and was left out.

Conclusion: default `m1-16gb` to Qwen3.5-4B. Alternate to try by config: gemma-4-E4B-it (`ORDIS_LOCAL_MODEL`). Re-score once M1 first-token p50 numbers exist.

## First-token benchmark (run on the Mac Mini)
`npm run bench:first-token -- --backend ollama --models qwen3.5:4b,gemma4:e4b --runs 20 --out bench-m1.json`

Per model: 1 warmup run (model load) excluded, then 20 timed runs from request send to the first non-empty `delta.content`. Reports p50, p90 and p95 (nearest rank), plus failures, host platform, CPU and RAM. Off Apple silicon the output is labeled ILLUSTRATIVE and is not a finding. The script refuses non-loopback URLs. No M1 numbers exist yet.
