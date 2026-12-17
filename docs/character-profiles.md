# Character profiles (opt-in persona skins)

Settings → **Character profiles** switches Ordis between persona skins. It is **off by default**. While off, Ordis
behaves exactly as before: the persona, the built system prompt, the overlay look (no tint, no badge), the voice
tint, and a fresh install's settings output are byte-identical to base main (pinned hashes in
`tests/characterProfiles.test.ts` and `tests/characterProfileSettings.test.ts`).

| Profile | Persona file | Behaviour style (appended last to the prompt) | Skin | Badge |
| --- | --- | --- | --- | --- |
| Ordis | `personality/ordis.v1.yaml` (the base pack itself) | analytical, lore-rich, warm; Operator address and slip kept | mercury silver core, muted-gold accent | circle-in-diamond, ORDIS |
| Ship Cephalon | `personality/ship-cephalon.v1.yaml` | terse and operational | cool steel frame, cyan core | chevron, SHIP |
| Avatar | `personality/avatar.v1.yaml` | direct, tactical, mission-focused, efficiency-driven | deep violet | triangle over a bar, AVATAR |

A profile is a skin, not a model change.

## What a profile can and cannot change

- **Never changed by a profile** (always ordis.v1.yaml or code): the whole base system prompt (identity, north star,
  VOICE — NEVER, safer-path and refusal rules), `loyalty_reply`, `glitch_refuse`, `gadget_refuse`,
  the offline notice, lore, every intent pattern, every safety or functional intent reply (forget, timers, reminders,
  mute, help, ...), tool permissions (`buildToolRegistry` does not read the profile), and the runtime guards
  (`traps.ts`, `safetySpeech.ts`, the live caption guard, the slip flutter rules in `cephalonVoice.ts`).
- **Re-voiced by the persona file**: few-shots, greetings, idle lines, fallbacks, seals, task acknowledgements, and the
  replies of six identity-neutral intents (who, hello, thanks, status, rest, goodbye).
- **Prompt layering**: `buildSystemPrompt` (`src/shared/personality/precepts.ts`) builds today's prompt
  (base system prompt, few-shots, task-voice rules, memory) and, only while a profile is active, appends one
  **PROFILE STYLE LAYER** block at the very end: a header saying everything above still binds and wins, the persona
  file's own `system_prompt` (voice guidance only), and the fixed behaviour modifier from `CHARACTER_PROFILE_BEHAVIOUR`
  (`src/shared/personality/profiles.ts`). The modifier is code, not YAML, so a persona file cannot change it.
- **Validation**: `validatePersonaFile` (`src/shared/personality/pack.ts`) rejects unknown or locked keys, wrong
  types, a changed address or north star, non-re-voiceable intents or changed patterns, an enabled fault style, unclean
  lines, a slip outside task acks, and a slip in safety speech. A missing, unparsable or rejected file falls back to the
  Ordis pack (and the Ordis style layer) with one console warning; the result is cached, so it never throws per turn.
- **Skin and badge**: `src/renderer/src/profileTheme.ts` recolours the cube from outside the sealed files (materials
  found by name on the avatar's public `seal` / `scene`, plus the two colour constants in the ripple and
  mercury shaders) and overrides the CSS custom properties `overlay.css` reads from `:root`.
  `src/renderer/src/profileBadge.ts` draws the badge (original stroked SVG glyph + uppercase label, top-right) in the
  overlay window and in the Settings window. No red hues (reserved for the hibernation screensaver). Switching off
  restores the captured originals and removes the badge. `OrdisAvatar.ts` and `overlay.css` are not edited.
- **Voice tint**: `characterVoiceParams` adjusts existing `CephalonGraphParams` fields only. Intensity, wet/dry,
  and the 2–8 ms chorus range are unchanged. No new audio dependencies, no network, no new tools.

## Remembered pick while off (QA F-3, kept by design)

If a non-Ordis profile was picked and the switch is then turned off, `settings.json` and the settings sent to the
windows keep `characterProfile` so the pick survives the next toggle. Behaviour while off is unchanged (no tint,
no badge, base prompt); only that one key differs from a fresh install.

## Adding a profile

The fourth profile, **Moss Verdin** (`moss-verdin`, badge `seed-sprout` + `MOSS VERDIN`, short label `MOSS`, muted sage on ink), was added in XDE-18 using exactly these steps. Its behaviour modifier is tone only (warm, nurturing, direct and efficient) and never loosens safety, confinement or tool rules. To add another:

1. Add the id to `CHARACTER_PROFILE_IDS` in `src/shared/personality/profiles.ts`.
2. TypeScript will not compile until every `Record<CharacterProfileId, …>` in that file has an entry: labels, persona
   file name, palette (no red: hue 20°–320° for saturated colours), badge (original glyph shapes + uppercase label),
   behaviour modifier, voice tint (existing graph params only).
3. Add `personality/<id>.v1.yaml` with the same keys as the existing persona files (no locked keys).
4. Add an `<option>` to the profile picker in `src/renderer/settings.html`.
5. Update the per-profile prompt snapshot in `tests/characterProfiles.test.ts` (`PROFILE_PROMPT_SHA`). The suites iterate
   `CHARACTER_PROFILE_IDS`, so the off/on/safety/skin/badge/registry tests cover the new profile automatically.

## Try it on the Mac (darwin-arm64)

```bash
npm ci
npm run typecheck && npm run lint && npx vitest run
npm run dev                      # overlay from source; open Settings → Character profiles
# or a packaged unpacked app:
npm run package:darwin-arm64     # electron-vite build + voice extras + electron-builder --mac dir --arm64
open -n release/mac-arm64/Ordis.app
```

## Persona safety checks (XDE-18, carry-in of XDE-15 R2-L1..R2-L3)

- `system_prompt` in a persona file is capped at `MAX_PERSONA_SYSTEM_PROMPT` (2000 chars) and rejected if it carries override phrasing
  (`PERSONA_OVERRIDE_PATTERNS` in `src/shared/personality/pack.ts`, e.g. "ignore previous instructions", "system override",
  "tool access", "disable confinement"). A rejected file falls back to Ordis.
- `few_shot[].user` turns get the same `isClean` check, the 400-char line cap, and the override deny-list.
- Tests: `tests/xde18ProfileQa.test.ts` (R2-L1, R2-L2, Q16 few-shot assistant clean check, Q17 Settings badge follows the
  switch, Q18 greeting IPC carries the filtered text).
