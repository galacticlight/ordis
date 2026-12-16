# Ordis Companion

A real-time desktop AI companion. You are the **Operator**. Ordis is the loyal ship cephalon of this habitat: a cream-and-gold Sentinel steward with cyan crescent eyes, an unbroken cube glyph, and radio-wave speech ripples.

Inspired by Cephalon Ordis from [Warframe](https://wiki.warframe.com/w/Ordis). This is an original companion: no ripped game assets, audio, trademarks-as-logos, or copied UI art.

> I am Ordis, ship Cephalon. I serve the Operator. I make new memories.

## Stack

**Electron 33 + Vite 5 (`electron-vite`) + Three.js + TypeScript.**

Tauri 2 was the preferred hypothesis, but this Linux box has GTK without WebKitGTK (`libwebkit2gtk`), which is required to compile and run a Tauri webview. Electron ships Chromium, so the overlay, transparent window, and WebGL cube actually build here. Personality, memory, and the OpenAI-compatible client live in `src/shared` and do not depend on Electron, so a later Tauri shell can reuse them.

## Quick start

```bash
git clone https://github.com/galacticlight/ordis.git
cd ordis
npm install
npm test
cp .env.example .env   # optional; Settings in the app is the supported key store
npm start              # same as npm run dev
```

On macOS you can also double-click `Launch Ordis.command` for the overlay, `Launch Ordis App.command` for a packaged darwin-arm64 `Ordis.app` (builds it the first time), `Launch Ordis Mercury.command` for the raymarch overlay (raymarch is now the default everywhere; `ORDIS_MERCURY=mesh` or `--mercury=mesh` forces the mesh fallback, see `docs/mercury-perf.md`), or `Launch Mercury Preview.command` for the Vite side-by-side preview. From a terminal: `npm run dev:mercury` or `npm run spike`. `Launch Ordis Mercury.command` opens a packaged app only when that app understands `--mercury=raymarch`; an older `Ordis.app` is skipped and it runs `npm run dev:mercury` instead. `Launch Ordis App.command` opens an existing app and does not rebuild it.

The overlay appears at the bottom-right: frameless, transparent, always-on-top, idle click-through; hover the Sentinel to speak. Type to the Operator composer. Ordis is offline-first: without an API key, he still greets, speaks locally (main-process `afplay`/`aplay`/`paplay`), uses on-disk Operator memory, sets timers and reminders, and answers from YAML personality precepts.

### Production build

```bash
npm run build          # compile main, preload, renderer into ./out
npm run package        # optional: electron-builder --dir unpacked app
```

Headless CI runs `lint`, `typecheck`, `test`, and `build`. A full GUI needs a display (or `xvfb-run` on Linux).

### Harbor (optional wider mind)

1. Open **Settings**: the Settings button on the overlay, **Settings…** in the tray menu, or `Cmd+,` (`Ctrl+,` off macOS).
2. **Grok / Harbor (xAI)** is the preset: base URL `https://api.x.ai/v1`, model `grok-4.6`.
3. Paste your xAI API key if you want Harbor. It is written to the OS user-data file `secrets.json` via safeStorage. Overlay prefs still save without a key.
4. LLM fetch stays in Electron main. The renderer never talks to api.x.ai. Overlay chat uses `/v1/chat/completions` with `reasoning_effort: "low"`.

Optional env (dev only; Settings wins once saved):

```
ORDIS_API_BASE_URL=https://api.x.ai/v1
ORDIS_API_KEY=
ORDIS_MODEL=grok-4.6
```

See `.env.example`. Do not put real secrets in git.

## What v1 does

| Must-have | Where |
|---|---|
| Native desktop overlay, always-on-top, draggable, idle tuck | `src/main/index.ts`, chrome bar tuck control |
| Sentinel body + unbroken cube glyph + speech ripples | `src/renderer/src/avatar/OrdisAvatar.ts` |
| Streaming chat (live tokens; unharbored word-stream) | `src/shared/llm/openaiCompatible.ts`, main chat loop |
| Personality pack (YAML precepts, not a generic bot) | `src/shared/personality/*` |
| Local Operator memory | `src/shared/memory/operatorMemory.ts` |
| Unharbored timers, reminders, memory | `src/shared/habitat/tasks.ts`, `memory.json` / `tasks.json` |
| Status: idle / listening / thinking / speaking | overlay caption + eye pulse |
| Settings for keys; unharbored local precepts | Settings panel; `fallbacks.ts` |
| On-device radio vocalizer (voice out) | Packaged Kokoro q8 am_michael + radio filter; espeak-ng fallback |

### Voice path

- **Out:** on-device Kokoro `am_michael` (Apache-2.0 q8 ONNX, voices `am_michael` / `am_puck` only) plus the radio filter. Packaged builds vendor the q8 weights and espeak-ng via `scripts/vendorVoiceExtras.cjs` into extraResources, so Ordis.app speaks without Homebrew and without a first-run model download. `am_puck` is the owned alternate. espeak-ng stays as fallback. No Digital Extremes audio.
- **Playback:** synthesis stays in the main process. Audible output does not depend on renderer Autoplay (the overlay is often click-through, so a hover wake is not a user gesture and `AudioContext.resume()` can no-op). After the existing hover/click voice gate, main writes a short wav under userData and plays it with `afplay` on macOS or `paplay`/`aplay` on Linux. The overlay still resumes Web Audio on wake, hover, click, and keydown so the mercury core can pulse (`setVoiceAmp`, plus a playback-timed RMS envelope via `pushVoice`). Playback misses log with `console.error`.
- **In:** still dark. No mic, no Web Speech, no browser `speechSynthesis` stub. On-device STT can replace this later without touching the personality engine.
- Dev extras: run the vendor:voice script. Unpackaged Linux can use distro espeak-ng. The rest of the stack is Electron (Chromium), so the overlay does not need WebKitGTK.

### Unharbored habitat tasks

Timers, reminders, and Operator memory work with an empty API key. Harbor is optional.

- **Memory:** phrases like "remember that I like tea", "note that I work nights", and "don't forget the foundry is loud" persist into OperatorMemory on disk (`memory.json` in user-data) and survive relaunch. "What do you remember" / "what do you know about me" reads back in-character, not as a raw dump unless asked.
- **Timers and reminders:** "timer 5 minutes", "set a timer for 90 seconds", "remind me in 10 minutes to stretch", "at 3pm", "in 20 minutes", "every morning remind me to stretch", "every weekday at 9am remind me to…". Pending jobs store `dueAt` + prompt (and optional `recurrence`) in user-data `tasks.json` (main process, not the renderer), reload when the app starts, and cap at twenty. Clock times and morning/weekday cadence use America/Los_Angeles. Ask "what's on the foundry", "what timers", or "list reminders" to hear pending jobs — recurring ones include the next fire. After a recurring fire, Ordis keeps the rule and schedules the next occurrence. Cancel with "cancel the timer" / "never mind the reminder", or name one: "cancel the stretch reminder".
- Mute / unmute steward TTS from Settings or by saying “mute yourself” / “unmute” (never clears Harbor or memory).
- Ask “what can you do” for a short steward inventory (foundry, memory, mute, Harbor status) without Harbor.
- **Due reminder:** persist first; when due, wake the overlay (interactive, not click-through), focus the composer, and only then speak. Never afplay/aplay/WebAudio while idle click-through.
- **Idle:** stays quiet. No idle-chatter TTS.

## Architecture


```
src/
  main/           Electron main: overlay window, IPC, persistence, LLM stream, TTS
  preload/        contextBridge (no node in the renderer)
  renderer/       overlay UI + Three.js Sentinel and cube glyph
  shared/
    personality/  pack loader, precepts, idle, offline lines, engine, traps
    llm/          OpenAI-compatible SSE client
    memory/       Operator preferences
    habitat/      unharbored timers, reminders, memory turns
    audio/        WAV PCM helpers + radio filter
    types.ts
tests/            vitest — traps, loyalty, precepts, memory, SSE parser, radio DSP
```

- **UI thread:** rAF cube + DOM. No LLM work. Tokens arrive over IPC.
- **Idle:** cube skips every other frame, backgroundThrottling on, WebGL low-power.
- **Speech faults:** traps.ts detects capital-letter rage splices, gore, and buried-self speech. A brief ALL-CAPS outburst immediately repaired with "...uh," is a permitted occasional theatrical slip in the system prompt, never in forget, timer, reminder, error, or offline-honesty lines. A reply carries at most one slip, of at most four caps words, and traps.ts also rejects a slip that appears in those safety lines at runtime. Uncorrected rage still fails CI. Asking to perform a broken voice is refused in-character. Ordis has no random or on-demand fault injector. The one audio effect tied to a slip is `applySlipGlitch` (src/shared/audio/cephalonVoice.ts), a deterministic flutter of at most 300 ms on the slip's own words. It runs only when the Cephalon voice effect is on (Settings, on by default), never on safety lines, and it is not triggered by a request.
- **Character profiles:** opt-in persona skins (Ordis, Ship Cephalon, Avatar), off by default; off is byte-identical to the default Ordis. Skin plus a small badge, voice tint, persona voice and a behaviour-style layer appended after every rule; never the model, tools, refusal lines or safety guards. See `docs/character-profiles.md`.
- **Cephalon voice effect:** on by default (intensity 0.5). A persistent WebAudio graph (chorus 2–8 ms, slow LFO, gentle vibrato and tremolo, light presence/shelf) plays in the overlay when the effect is on; the native afplay path is used when it is off. A short flutter may color a caps slip only. The mercury envelope taps the dry buffer at playback start. Not ear-verified on an M1 from this change.

## Scripts

| Script | Purpose |
|---|---|
| `npm start` / `npm run dev` | Electron + Vite overlay |
| `npm run dev:mercury` | Electron overlay with `?mercury=raymarch` |
| `npm run spike` | Vite mercury preview at 127.0.0.1:5179 and open the browser |
| `npm test` | Unit tests |
| `npm run lint` | ESLint |
| `npm run typecheck` | tsc --noEmit |
| `npm run build` | Production compile to `out/` |
| `npm run package` | Unpacked desktop dir via electron-builder, after voice extras |

## License

MIT (c) 2026 Prince Thai
