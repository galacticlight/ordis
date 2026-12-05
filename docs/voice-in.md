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
  -> whisper-cli (whisper.cpp, ggml-base.en, Metal default on Apple Silicon) via a 0600 temp WAV, deleted in finally
  -> transcript -> runChat() (same path as typed text) -> speak() -> Kokoro / espeak-ng -> afplay
```

Files: `src/shared/voice/*` (pure logic), `src/main/voice/*` (Silero, whisper.cpp, orchestration),
`src/renderer/src/pushToTalk.ts` (capture), wiring in `src/main/index.ts` and `src/preload/index.ts`.

## Assets (never downloaded at runtime)

Looked up in order: env override, `<resources>/voice-in/`, `<userData>/voice-in/`, `vendor/voice/voice-in/` (dev).

| Asset | Env override | Get it (dev / M1) |
|---|---|---|
| `whisper-cli` | `ORDIS_WHISPER_CLI` | `brew install whisper-cpp` (also checked at `/opt/homebrew/bin/whisper-cli`) |
| `ggml-base.en.bin` | `ORDIS_WHISPER_MODEL` | `https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.en.bin` |
| `silero_vad.onnx` | `ORDIS_SILERO_VAD` | `https://github.com/snakers4/silero-vad/raw/master/src/silero_vad/data/silero_vad.onnx` |

If any asset is missing, push-to-talk fails closed with an in-character caption.

## Latency harness

Measures **end of speech -> first TTS audio** (PCM ready for the OS player) over a fixture set.

```bash
# Real numbers (Mac Mini M1): record 20 utterances as PTT would (start on key down, stop on key up),
# 16-bit mono WAV, and write manifest.json with source "m1-recorded":
#   { "format": "ordis-voice-latency-fixtures/1", "source": "m1-recorded", "device": "Mac Mini M1, <mic>",
#     "utterances": [ { "id": "u01", "file": "u01.wav", "text": "Set a timer for five minutes." }, ... ] }
npm run voice:latency -- --fixtures <dir> --out <dir>/results

# Non-representative smoke run without a mic (Kokoro-generated utterances):
npm run voice:synthetic-fixtures -- --out /tmp/vf --dtype q8
npm run voice:latency -- --fixtures /tmp/vf
```

The report labels itself NON-REPRESENTATIVE unless `source` is `m1-recorded` and it runs on darwin-arm64.
The reply is the local path (canonical -> habitat -> offline precepts); Harbor is excluded (network).
`afplay` start-up after the PCM is ready is not included.
