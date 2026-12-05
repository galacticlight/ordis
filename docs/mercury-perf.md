# Mercury core: render path and performance budget

## Render path
- The raymarched mercury volume (`src/renderer/src/avatar/mercuryRaymarch.ts`) is the default in dev and packaged builds.
- The mesh sphere is a runtime fallback only. `OrdisAvatar` checks for a WebGL2 context, then compiles and links the raymarch program at construction (`probeRaymarchProgram` in `mercuryRenderPath.ts`). If either check fails, it logs one `console.error` line ("Ordis mercury: … falling back to the mesh sphere") and uses the mesh sphere.
- Note: three r170's `WebGLRenderer` itself requires WebGL2. Without WebGL2 the renderer constructor fails before the probe runs, so the "WebGL2 unavailable" branch only guards wrapped or limited contexts. The case that matters in practice is a shader that fails to compile or link.
- Forcing a path: `ORDIS_MERCURY=mesh` or `--mercury=mesh` adds `?mercury=mesh`. `raymarch` is still accepted, so `npm run dev:mercury` and `Launch Ordis Mercury.command` keep working.

## Motion
- Idle: constant slow liquid flux. Surface displacement `uFlux` = 0.0045 object units (core radius ~0.16), with phase rate 0.55/s. Each lobe wanders up to 0.016 on incommensurate 11.3 / 7.9 / 17.1 s sines, so the core drifts without spinning. Constants are `MERCURY_FLUX` in `mercuryMotion.ts`.
- Speaking: the flux deepens to as much as 0.012 and speeds up to 1.45/s with the live voice amp. RMS-driven event-horizon ripples are added on top, then everything settles back to the idle flux.
- Speech is detected from the voice that is actually playing, through a playback-timed 33 ms RMS envelope (`voiceEnvelope.ts`), not only from the companion status.

## Budget (per frame)
| Item | Idle | Speaking (or voice playing) |
|---|---|---|
| March steps per pixel (hard cap `MERCURY_MAX_STEPS` = 72) | 36 | 56 |
| Field cost per step | 5 sphere SDFs + 4 smooth-mins; flux term only within 0.06 of the surface | same |
| Normal | 4 field evaluations at the hit only | same |
| Paint rate | every other rAF (~30 fps on 60 Hz) | every rAF |
| Pixel ratio | min(devicePixelRatio, 2) × renderScale (default 1, option 0.5–1) | same |
| Hidden window (`document.hidden`) | motion keeps time, no paint | no paint |

The march under-steps by 0.8 to stay conservative against the flux displacement, whose gradient is at most about 30 × uFlux.

## Measurements
- **M1 fps: UNMEASURED.** No figure in this file comes from Apple Silicon.
- Linux/CI headless only (SwiftShader software GL, so this is a CPU rasterizer and not representative of any GPU). Method: `node scripts/mercury-spike-capture.mjs` with 90 frames per path, canvas 420×520 CSS px at DPR 1, timing render + `readPixels(1×1)` per frame. Results are in the PR body and in `/workspace/ordis-demo/mercury-capture/bench.json` on the build box.
