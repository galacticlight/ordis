# Voice-in (G6 phase 1): push-to-talk

Status: **built, not released.** `VOICE_IN_RELEASED = false` in `src/shared/voice/policy.ts`, so the
app behaves exactly as before: no mic permission, no capture, no push-to-talk UI. Releasing it is the
Operator's decision: see `docs/decisions/G6-voice-in-enable.md`.

## Path (all on-device)

```
overlay (hold Option / mic button)
  -> main ack (voice:ptt-start; mic permission granted only during the hold, audio-only, overlay only)
  -> getUserMedia, AudioContext at 16 kHz, Float32 chunks over IPC (voice:ptt-chunk)
  -> key up (voice:ptt-end) = capture stops, tracks stopped
  -> Silero VAD v5 ONNX (onnxruntime-node): trim leading/trailing silence, reject no-speech
  -> whisper-cli (whisper.cpp, model from Settings / voiceInWhisperModel, Metal default on Apple Silicon) via a 0600 temp WAV, deleted in finally
  -> transcript -> runChat() (same path as typed text) -> speak() -> Kokoro / espeak-ng -> afplay
```

Files: `src/shared/voice/*` (pure logic), `src/main/voice/*` (Silero, whisper.cpp, orchestration),
`src/renderer/src/pushToTalk.ts` (capture), wiring in `src/main/index.ts` and `src/preload/index.ts`.

## Whisper model setting

`voiceInWhisperModel` (`tiny.en` | `base.en` | `small.en` | `medium.en` | `large-v3-turbo`), default **`base.en`**.

The default is the smallest English model that kept command word-error acceptable. Memory is the constraint: the Mac Mini M1 has 16 GB unified memory shared with a local LLM (Dev CEO, relayed from Prince, 10:09 PM PT 12/4). A Mac Mini M5 Pro 64 GB is expected in about two weeks; `large-v3-turbo` is the larger option for that machine.

**Box comparison** (same 20 synthetic Kokoro `am_puck` fixtures at `/workspace/g6-voice-tools/fixtures-synthetic`, Silero VAD, whisper-cli built on the box, **box-measured, non-M1, non-representative**; real M1 numbers are unmeasured):

| Model | Source | ok | WER median / p90 / max / mean | STT median (ms) | Command failures |
|---|---|---|---|---|---|
| tiny.en | `results-tiny/latency.json`, 10:26–10:29 PM PT 12/4, load average 7.7–20 | 20/20 | 0 / 0.333 / 2 / 0.162 | 3127 (box was busy; not comparable) | "Mute yourself." → "Meet yourself."; "Unmute." → "on mute." |
| base.en | `results-run2/latency.json`, 10:19–10:20 PM PT 12/4, load average 5.5–7.9 | 20/20 | 0 / 0.143 / 0.333 / 0.037 | 458 | none on mute/unmute (both heard correctly). Max WER is "Ordis" → "Ardies". |

Number-form differences ("ten"→"10", "ninety"→"90") are counted in WER but are acceptable for habitat commands. tiny.en is still offered for a tighter memory budget; it is not the default because those two mute commands would not have reached the habitat handler.

Published sizes from whisper.cpp (checkout used to build `whisper-cli` on the box, commit `197887742188b0ca0368e350b6815e57a80e1375`):

| Setting | File | Disk (models/README.md "Available models") | Mem (README.md "Memory usage") |
|---|---|---|---|
| tiny.en | ggml-tiny.en.bin | 75 MiB | ~273 MB (row: tiny) |
| base.en | ggml-base.en.bin | 142 MiB | ~388 MB (row: base) |
| small.en | ggml-small.en.bin | 466 MiB | ~852 MB (row: small) |
| medium.en | ggml-medium.en.bin | 1.5 GiB | ~2.1 GB (row: medium) |
| large-v3-turbo | ggml-large-v3-turbo.bin | 1.5 GiB | not published in that table (large is ~3.9 GB / 2.9 GiB disk) |

The Memory usage table lists size classes (`tiny`, `base`, …), not the `.en` or turbo filenames. `.en` disk sizes match the multilingual twins, so the matching size-class memory figure is used. `large-v3-turbo` memory is unverified.

Invalid or unknown values fall back to `base.en`. Changing the setting mid-session re-resolves the model file on the next hold. A missing file fails closed; nothing is downloaded at runtime.

## Assets (never downloaded at runtime)

Looked up in order: env override (if the path exists), `<resources>/voice-in/`, `<userData>/voice-in/`, `vendor/voice/voice-in/` (dev).

| Asset | Env override | Get it (dev / M1) |
|---|---|---|
| `whisper-cli` | `ORDIS_WHISPER_CLI` | `brew install whisper-cpp` (also checked at `/opt/homebrew/bin/whisper-cli`) |
| `ggml-<id>.bin` (see table) | `ORDIS_WHISPER_MODEL` (absolute path, if the file exists) | `https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-<id>.bin` |
| `silero_vad.onnx` | `ORDIS_SILERO_VAD` | `https://github.com/snakers4/silero-vad/raw/master/src/silero_vad/data/silero_vad.onnx` |

If any asset is missing, push-to-talk fails closed with an in-character caption.

## Latency harness

Measures **end of speech -> first TTS audio** (PCM ready for the OS player) over a fixture set.

```bash
# Real numbers (Mac Mini M1): record 20 utterances as PTT would (start on key down, stop on key up),
# 16-bit mono WAV, and write manifest.json with source "m1-recorded":
#   { "format": "ordis-voice-latency-fixtures/1", "source": "m1-recorded", "device": "Mac Mini M1, <mic>",
#     "utterances": [ { "id": "u01", "file": "u01.wav", "text": "Set a timer for five minutes." }, ... ] }
npm run voice:latency -- --fixtures <dir> --out <dir>/results --whisper-model base.en

# Non-representative smoke run without a mic (Kokoro-generated utterances):
npm run voice:synthetic-fixtures -- --out /tmp/vf --dtype q8
npm run voice:latency -- --fixtures /tmp/vf
```

The report labels itself NON-REPRESENTATIVE unless `source` is `m1-recorded` and it runs on darwin-arm64.
The reply is the local path (canonical -> habitat -> offline precepts); Harbor is excluded (network).
`afplay` start-up after the PCM is ready is not included.
