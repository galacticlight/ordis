# Character profiles (opt-in persona skins)

Settings → **Character profiles** switches Ordis between three persona skins. It is **off by default**; while off,
Ordis behaves exactly as before (the persona, the overlay look, the voice tint, and the settings output are
byte-identical; see `tests/characterProfiles.test.ts` and `tests/characterProfileSettings.test.ts`).

| Profile | Persona file | Voice tint (existing Cephalon graph params) | Palette |
| --- | --- | --- | --- |
| Ordis | `personality/ordis.v1.yaml` | unchanged | today's ivory / gold / cyan |
| Ship Cephalon | `personality/ship-cephalon.v1.yaml` | slower chorus sweep, steadier vibrato, brighter presence | bridge steel / comms blue |
| Avatar | `personality/avatar.v1.yaml` | slow sweep and tremolo, lower presence band | radiant gold / azure-violet |

A profile is a skin, not a model change. It changes:

- **Personality**: system prompt, few-shots, greetings, idle lines, fallbacks, seals, task acknowledgements, and
  the replies of six identity-neutral intents (who, hello, thanks, status, rest, goodbye). The address (Operator),
  the north star, the offline notice, the lore, every intent pattern, and every safety or functional intent reply
  (forget, timers, reminders, mute, help, ...) always come from `ordis.v1.yaml` (`mergeProfilePack` in
  `src/shared/personality/pack.ts`). The same runtime guards apply in every profile: `traps.ts`,
  `safetySpeech.ts`, the live caption guard, and the slip flutter rules in `cephalonVoice.ts`.
- **Cube avatar**: recoloured from outside the sealed files by `src/renderer/src/profileTheme.ts` (materials found
  by name on the avatar's public `seal` / `scene`, plus the two colour constants in the ripple and mercury
  shaders). `OrdisAvatar.ts` and `overlay.css` are not edited.
- **Overlay window** (captions, composer, buttons, Harbor cue): the CSS custom properties that `overlay.css`
  already reads from `:root` are overridden inline; switching back to Ordis removes them.
- **Voice tint**: `characterVoiceParams` (`src/shared/personality/profiles.ts`) adjusts existing
  `CephalonGraphParams` fields only. Intensity, wet/dry, and the 2–8 ms chorus range are unchanged.
  No new audio dependencies, no network, no new tools.

Persona lines are original and refer to the Operator's own world (desk, projects, machines), not game nouns.

## Try it on the Mac (darwin-arm64)

```bash
npm ci
npm run typecheck && npm run lint && npx vitest run
npm run dev                      # overlay from source; open Settings → Character profiles
# or a packaged unpacked app:
npm run package:darwin-arm64     # electron-vite build + voice extras + electron-builder --mac dir --arm64
open -n release/mac-arm64/Ordis.app
```
