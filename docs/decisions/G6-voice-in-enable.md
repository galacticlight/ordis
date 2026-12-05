# DECISION NEEDED (Prince): release push-to-talk voice-in and change the README "no mic" promise

Status: **OPEN. Not decided.** Nothing in this branch turns the microphone on.
Owner of the decision: Prince Thai (Operator). Prepared by: G6 Voice Pipeline Engineer, 2026-12-04.

## What is true today (this branch, unreleased)

- README promises: "**In:** still dark. No mic, no Web Speech, no browser `speechSynthesis` stub." (`README.md`, Voice path). Unchanged.
- `VOICE_IN_RELEASED = false` (`src/shared/voice/policy.ts`). With it false: `voiceInEnabled` cannot be stored or reported true; the overlay session denies every mic permission; push-to-talk IPC refuses to start; the PTT button and the Settings toggle are hidden. Tests: `tests/voicePolicy.test.ts`.

## The decision

Do you want Ordis to be able to listen through the microphone while you hold push-to-talk?

- **Yes** -> apply `docs/decisions/G6-voice-in-enable.patch` (`git apply`), which makes exactly these changes:
  1. `VOICE_IN_RELEASED = true` (`src/shared/voice/policy.ts`).
  2. README "Voice path / In" line replaced with the new promise (below).
  3. `electron-builder.yml`: adds `NSMicrophoneUsageDescription` so macOS can show the mic prompt.
  4. Settings hint copy updated; `tests/voicePolicy.test.ts` updated to the released state.
  Even after this, **the mic stays off by default**: you still tick "Push-to-talk" in Settings, then macOS asks for mic permission on the first hold.
- **No / not yet** -> merge as is (dormant code) or do not merge. No user-visible change.

Proposed README text (only if Yes):

> **In:** optional and off by default. Push-to-talk (hold Option, or hold the mic button) records only while held. Silero VAD trims the audio and whisper.cpp transcribes it on this machine; the voice path sends no audio or transcript anywhere. The transcript then goes to the same chat path as typed text, which reaches Harbor (xAI) only if you stored a key. No Web Speech, no wake word.

## What you should know before deciding

- **Data flow:** audio never leaves the device and is not kept: in memory during the hold, a 0600 temp WAV for whisper-cli deleted right after (`src/main/voice/whisperCpp.ts`). The *transcript* is treated like typed text: if a Harbor key is stored, it goes to api.x.ai as chat, as typed text does today (`README.md` Harbor section).
- **Permissions:** one new macOS permission (Microphone). No Accessibility/Input Monitoring: push-to-talk only works while the overlay is focused/interactive (global hold-to-talk would need that extra permission; deferred).
- **Assets:** whisper-cli (Homebrew `whisper-cpp`), the selected ggml model (default `ggml-base.en.bin`, 142 MiB published / 148 MB box-measured file size) and `silero_vad.onnx` (~2.2 MB) must be on the Mac; they are not yet vendored into `Ordis.app` (open item).
- **Latency:** real end-of-speech to first-audio numbers need 20 utterances recorded on the M1 (`docs/voice-in.md`). Box numbers are non-representative.
