# Spike: raymarched mercury (`spike/raymarched-mercury`)

Proof-of-concept only. Default path remains the mesh sphere. Nothing here is merged to `main`.

**Status (as of `997df03`):** the sections below are the spike's working history. Where they disagree with the Steering Harness v1 record at the end of this file (`## Steering Harness v1 compliance record`), that record wins. Sections marked *Historical* are kept for traceability, not as current claims.

## Audit of the current mesh path

The intended look is liquid mercury: coalescence, surface tension, viscous sluggish motion, and speech as waves on that surface.

What `OrdisAvatar.ts` actually does on `main` (through `70f878f`, motion from `ccf02cb`):

- Mercury is a `SphereGeometry(0.16)` with `MeshPhysicalMaterial` (metalness 1, roughness 0.05, cyan emissive). It is a perfect ball bearing.
- “Fluid” motion is layered sines on the whole seal (`idleBreathOffset`, `idlePrecession`), a uniform scale wobble (`idleMicroCaustic`), and emissive/glow/light pulsing (`softCorePulse`).
- Speech “ripples” are three camera-facing additive planes with expanding gaussian rings. They do not displace the mercury surface.
- There is no metaball field, no curl/simplex advection, no velocity/viscosity, and no implicit surface.

**Audit finding (code, `OrdisAvatar.ts:317`, per the bullets above):** the mesh path approximates the intended look through metaphor (shimmer + overlay rings); it has no implicit surface. *Historical, [unverified in repo]:* this section previously said the Operator’s read was that the mesh cube “does not feel like fluid”; that is a subjective review the Operator gave in conversation, not a repo or QA artifact.

## What this spike adds (Historical, design at `3cdb3cb`; see F3 for what the shader does now)

A second render path that replaces only the inner mercury sphere (and its overlay rings / core-glow) with a raymarched implicit field. The optical-glass cube, gold filigree, arabesque, and halo stay.

The field is a summed stack of:

1. **Wyvill metaball kernels** — five overlapping charges so neighboring lobes coalesce instead of intersecting.
2. **Curl-noise advection** on the CPU, with an overdamped spring back to rest (`MOTION.mercuryViscosity` 5.6 vs `mercuryRestore` 1.6) so motion is sluggish, not bouncy.
3. **Value-noise perturbation** of the field (stand-in for simplex advection on the GPU).
4. **Speech ripples** as radial, normal-displaced envelopes using the same life/amp/speed and ASR fade as the overlay rings.

Shading is a mercury-style specular term plus a cheap studio environment (the mesh path still has the real `RoomEnvironment` IBL, so it wins on chrome).

`MOTION` remains the parameter table. New keys: `mercuryViscosity`, `mercuryRestore`, `mercuryNoiseSpeed`, `mercuryBounds`, `mercuryThreshold`, `mercuryRippleDisplace`, `mercurySteps`, `mercuryIdleSteps`. Existing breath, precession, pulse, speak-gap, and idle-skip behavior is unchanged.

Toggle:

- Default: `mesh`
- Overlay query: `?mercury=raymarch`
- Preview: `npx vite --config spike/vite.config.ts` then `http://127.0.0.1:5179/` (`?mode=speak` for speech)

Voice input, personality, memory, habitat tasks, and the TTS pipeline were not touched.

## Benchmarks (Historical, measured at `44ecbc3`; superseded, see F4/F5)

Captured 2026-11-06 5:08 PM PT on the Linux box, HeadlessChrome, WebGL via **ANGLE SwiftShader (Subzero)** — software rasterizer, not the Operator’s Mac GPU. Each sample is 72 frames of `tickMotion` + `render` + `readPixels` (1×1) to flush the GPU. Raw data: `spike/captures/bench.json`.

| Status   | Mesh median | Raymarch median | Ratio | Mesh p95 | Raymarch p95 |
|----------|-------------|-----------------|-------|----------|--------------|
| idle     | 56.7 ms     | 132.9 ms        | 2.34× | 63.5 ms  | 158.1 ms     |
| speaking | 56.1 ms     | 149.2 ms        | 2.66× | 59.8 ms  | 171.7 ms     |

Absolute milliseconds on Apple Silicon are [unverified]; no Mac measurement exists. The relative cost below (about two and a half times the sphere on a software backend) is **superseded**: QA re-measured ~1.1× at `44ec405` after the SDF rewrite (`RESULTS-44ec405.md`), and nothing valid has been measured since (F5). Idle still uses the existing every-other-frame skip in the live loop (the bench measures every submitted frame).

## Visual notes (Historical, stills at `44ecbc3`; superseded by `RESULTS-e9085d0.md`, see F6/F7)

Stills: `spike/captures/idle.png`, `spike/captures/speak.png`.

- Cube identity holds: glass, gold cage, and rings frame both cores.
- Mesh mercury stays a perfect sphere. Speaking lifts its cyan emissive; overlay rings are easy to miss in a still.
- Raymarch mercury reads as a coalesced metal droplet with surface-tension lobes (author’s reading of a still; QA rated coalescence “partial” and drift “pending” at `44ec405`, `RESULTS-44ec405.md`; Operator review [unverified]).
- Raymarch shading is still flatter than the mesh IBL. Speech ripples exist as field displacements; they are subtler in a photograph than the old overlay rings.

## Recommendation (Historical, at `44ecbc3`; superseded by `### Recommendations` in the compliance record)

**Do not merge yet.** *(Still in force; see R5.)* The earlier wording that this is “the right *kind* of solution” was a conclusion without a trade study; it is replaced by the trade study below.

Before considering a merge:

1. Sample the real `RoomEnvironment` (or a PMREM cubemap) in the raymarch shader so the metal matches the mesh chrome.
2. Time the overlay on the Operator’s Mac — SwiftShader ratios are a ceiling, not a ship number.
3. Decide how merged the idle droplet should be (tighter rests = one bead; current rests show coalescing lobes).
4. If Mac frame time is not comfortable, drop `mercurySteps` further while speaking/idle, or keep this as a Settings toggle rather than the default.

A cheaper hybrid (keep the sphere, add vertex displacement) would not give metaball coalescence, so it is a fallback rather than a substitute. *(Reasoning only; no hybrid was built or measured here, so it is [unverified] and is not scored in the trade study.)*

## Follow-up after QA 44ecbc3

`bc4b824` keeps dying raymarch ripple amplitudes after speech ends. The next pass replaces the Wyvill density residual with quadratic smooth-union sphere SDFs, sphere-traces with that conservative distance, and evaluates value-noise plus speech ripple only at hits for shading (not inside `fieldSdf`).

## Follow-up: chrome lighting

Raymarch shading now samples the same RoomEnvironment PMREM as the mesh path (`textureCubeUV`) and a sharp GGX lobe (roughness 0.05, `envMapIntensity` 1.35) so the volume can read as mercury next to the mesh IBL. Ripple uniforms and the conservative `fieldSdf` are unchanged. The fragment shader declares `modelMatrix` itself (Three.js only injects that uniform in the vertex prefix); without it the volume failed to compile and the cube rendered empty. A small metal fill keeps the body visible if IBL is missing.

## Launch on a Mac

`npm start` opens the usual mesh overlay. `npm run dev:mercury` (or `ORDIS_MERCURY=raymarch npm start`, or `Ordis.app --args --mercury=raymarch`) appends `?mercury=raymarch`. `npm run spike` starts the Vite preview at http://127.0.0.1:5179/ and opens the browser.

Double-click `Launch Ordis.command` for the mesh overlay, `Launch Ordis App.command` for a packaged darwin-arm64 `Ordis.app`, `Launch Ordis Mercury.command` for one-step raymarch, or `Launch Mercury Preview.command` for the Vite preview. `Launch Ordis Mercury.command` opens the packaged app only if it contains `resolveMercuryFlag`; otherwise it falls back to `npm run dev:mercury`. `Launch Ordis App.command` will not rebuild an existing app.

## Steering Harness v1 compliance record

Added after Operator command `t43u` (Steering Harness v1: cite sources or flag unverified, weighted trade studies with sensitivity, infer only within the material, separate findings from recommendations, NASA SE Handbook v2 process layer, lean workflow). Audited at `997df03`. No renderer, shell, personality, memory, habitat, TTS or voice code was changed.

Notation: `[unverified]` = no source in this repo or the QA record. `QA:<file>` = `/workspace/ordis-qa/mercury-spike/<file>` (QA record on the build box, not in this repo). `A#` = assumption, listed below.

### Process frame

The handbook is NASA/SP-2016-6105 Rev2 (<https://www.nasa.gov/wp-content/uploads/2018/09/nasa_systems_engineering_handbook_0.pdf>). Its preface describes six chapters, including “systems engineering processes to get from a concept to a design” and “from a design to a final product”, and says it is guidance, not a directive. That the Harness’s “version 2” means this Rev2 is **A6**. No section numbers are cited because none were opened for this pass. Applied lean: requirements first, one trade study, one verification status per requirement, no new tooling.

### Findings

| ID | Finding | Source |
|----|---------|--------|
| F1 | Default render path is mesh; `origin/main` is `70f878f`; the spike is not merged. | `OrdisAvatar.ts:398-400`; `git ls-remote origin` this pass |
| F2 | Mesh mercury is a plain `SphereGeometry(0.16)`; no implicit surface. | `OrdisAvatar.ts:317` |
| F3 | The shader marches a smooth-union of sphere SDFs (`smin`), with value noise and ripples applied at hits only. Wyvill kernels exist only in `mercuryField.ts:14-40` and tests, not in the shader. `uThreshold` is declared (`mercuryRaymarch.ts:26`), set (`OrdisAvatar.ts:660`) and never read by the shader. The “What this spike adds” list (Wyvill, noise in the field, threshold) describes the `3cdb3cb` design, not the current one. | `mercuryRaymarch.ts:80-100,158`; `mercuryField.ts`; `RESULTS-44ec405.md` (scope) |
| F4 | The benchmark table above (2.34×/2.66×) predates the SDF rewrite. QA measured ~1.1× overhead at `44ec405` on SwiftShader (72-frame smoke, software GL). | `spike/captures/bench.json` (`capturedAt` 2026-11-07T01:08Z = 5:08 PM PT Nov 6); `QA:RESULTS-44ec405.md` |
| F5 | No valid frame-time measurement exists at the current renderer (`e9085d0`+). The only bench for it has 2 frames per mode and QA made no timing claim. `997df03` changed only the launcher script and its test. No Mac measurement exists at any SHA. | `QA:independent-e9085d0/bench.json`; `QA:RESULTS-e9085d0.md`; `QA:RESULTS-997df03.md` |
| F6 | At `23c817d` the raymarch body was absent (QA FAIL). At `e9085d0` it is visible. The fix declares `uniform mat4 modelMatrix` in the fragment shader (`mercuryRaymarch.ts:33`). The causal link (undeclared uniform → compile failure → empty cube) comes from the author’s diagnosis; QA recorded the cause as undiagnosed and verified only the before/after stills. | `QA:RESULTS-23c817d.md`; `QA:RESULTS-e9085d0.md`; commit `e9085d0` |
| F7 | Lighting at `e9085d0`: QA PASS WITH NITS from stills. Body visible, rear rings occluded (stills, not an instrumented depth check), paler than mesh chrome. | `QA:RESULTS-e9085d0.md` |
| F8 | Launcher at `997df03`: QA PASS, 4/4 mocked checks (first build, stale app, current app, existing plain app). Real Finder/Electron launch on macOS was not tested. | `QA:RESULTS-997df03.md`; `scripts/macos-launch.sh`; `tests/launchScripts.test.ts` |
| F9 | M-1 (ripples cut at speech end) fixed at `bc4b824`; QA PASS by analytic repro with stub uniforms, not by rendered frames. | `QA:RESULTS-bc4b824.md`; `OrdisAvatar.ts:175,650` |
| F10 | Security bars are present: `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true` on both windows; `safeStorage` in the store. QA found them unchanged at `997df03`. | `src/main/index.ts:257-259,289-291`; `src/main/store.ts:1,40,45`; `QA:RESULTS-997df03.md` |
| F11 | Doc noncompliance found in this file before this pass: (a) conclusions without a weighted trade study; (b) stale claims (F3, F4); (c) unsourced claims (Apple Silicon timings, “first time the core looks like fluid”, the hybrid-fallback claim, the Operator’s read); (d) findings and recommendations interleaved; (e) no requirements list; (f) assumptions unlabeled. All fixed in place or below. | `SPIKE.md` before this commit |
| F12 | `README.md` makes no performance or visual-quality claim about the spike; its launcher text matches `scripts/macos-launch.sh` and F8. No change needed. | `README.md:26`; `scripts/macos-launch.sh:30-37,87-98` |
| F13 | Structure verdict: none of the six Harness rules constrains the renderer, shell or launcher structure; every gap found is in documentation. No redesign is warranted. | F11, F12 |

### Requirements and verification status

Requirement sources are the repo and QA record only. R5 and R6 were relayed to the author by the Operator’s chain in conversation; they are not repo documents.

| ID | Requirement | Source | Verification status |
|----|-------------|--------|---------------------|
| R1 | Cube identity: glass cube, gold filigree, rings and halo stay. | `SPIKE.md` “What this spike adds” (cube, filigree, halo stay); `QA:PROTOCOL.md` visual checklist | Still inspection only: `QA:RESULTS-e9085d0.md`. Temporal and Operator review [unverified]. |
| R2 | Mercury-like fluid body: coalescence, surface tension, viscous motion. | `SPIKE.md` “Audit” (“intended look is liquid mercury”) | Implemented in code (F3). QA coalescence “partial”, drift “pending” at `44ec405`. Operator review [unverified]. |
| R3 | Speech appears as waves on the mercury surface, damped after speech. | `SPIKE.md` “Audit” (speech as waves on the surface); `QA:PROTOCOL.md` ripple checklist | M-1 analytic PASS (F9). Rendered continuity and onset latency [unverified]. |
| R4 | Idle/speaking cost fits the frame budget (draft: p95 under 16.67 ms at 60 Hz). | `QA:PROTOCOL.md` “Draft gates” (QA draft, not Operator-approved) | Not verifiable: no Mac data, no valid tip measurement (F5). |
| R5 | Do not merge the spike until the Operator reviews it. | Relayed instruction; `SPIKE.md` intro (“Nothing here is merged to `main`”) | Met: F1. |
| R6 | Keep Electron security bars and `safeStorage`. | Relayed instruction | Met: F10. |

R5 and R6 are pass/fail gates, not weighted criteria: both alternatives pass them, so weighting them would not separate the options. R1–R4 are the weighted criteria.

### Trade study: mesh sphere vs raymarched volume

Alternatives: **M** = mesh path (default, `70f878f` behavior); **V** = raymarched volume (`997df03`). The hybrid in the old text is not scored (no evidence).

Criteria come from R1–R4. Weights are **A1**: no Operator weights exist in the material, so they were set here with R2 highest because the `SPIKE.md` “Audit” section states the mercury look as the goal, and R4 lowest because its gate is a QA draft.

Scoring scale (evidence level, 0–3):

| Score | Meaning |
|-------|---------|
| 0 | Evidence contradicts the requirement |
| 1 | Approximated by metaphor only, or no valid evidence at the current SHA |
| 2 | Implemented or measured, with code, test or still evidence in repo/QA; not Mac, not temporal, not Operator-reviewed |
| 3 | Confirmed by Operator review, a temporal capture, or Mac measurement |

No score of 3 is possible today; there is no Operator or Mac evidence.

| ID | Criterion (from) | Weight | M | V | Basis for scores |
|----|------------------|--------|---|---|------------------|
| C1 | Cube identity (R1) | 25% | 2 | 2 | Both show glass, frame, rings intact in `QA:independent-e9085d0/*.png` (`RESULTS-e9085d0.md`) |
| C2 | Mercury-like fluid body (R2) | 30% | 1 | 2 | M: sphere plus sine wobble (F2). V: implicit blend implemented (F3); QA “partial”/“pending” |
| C3 | Speech ripples on the surface (R3) | 25% | 1 | 2 | M: overlay planes, not surface displacement (audit bullets above). V: M-1 PASS analytic (F9); QA: ripple is normal-bend plus tint, highlight crawl unverifiable from stills (`RESULTS-44ec405.md`) |
| C4 | Frame cost (R4) | 20% | 2 | 1 | M: valid same-box software measurement at `44ec405` (`RESULTS-44ec405.md`). V: last valid ~1.1× at `44ec405`, none at tip (F4, F5). Neither has Mac data |
| | **Total weight** | **100%** | | | |
| | **Weighted score (0–3)** | | **1.45** | **1.80** | `sum(weight × score) / 100` |

Sensitivity check (scores M=1.45 / V=1.80, margin V−M = +0.35 at base):

| Perturbation | Margin V−M | V still ahead? |
|--------------|-----------|----------------|
| Any one weight ±10 points, others rescaled proportionally (8 cases) | +0.18 to +0.52 | Yes in all 8 (lowest: C4 at 30%, +0.18) |
| C4 weight raised until margin is zero | break-even at about 40.7% | Flips above that |
| V’s C2 score 1 instead of 2 | +0.05 | Barely |
| V’s C3 score 1 instead of 2 | +0.10 | Yes |
| V’s C2 and C3 both 1 (Operator review does not confirm either) | −0.20 | **No** |
| V’s C4 score 0 (measured over budget) | +0.15 | Yes |
| V’s C4 0 and C2 1 | −0.15 | **No** |

Computed with a throwaway script from the table values; the arithmetic is reproducible from the formula above.

Conclusion, after the sensitivity check: under the A1 weights **V leads M by 0.35 of 3**, and that ranking survives every single-weight perturbation tested. It does **not** survive a plausible evidence failure: if Operator review fails to confirm fluid and ripple quality on V, or Mac cost proves bad on top of a weak C2, M leads. So the study supports “V is the candidate to put in front of the Operator”, and does **not** support merging.

### Assumptions

| ID | Assumption | Rationale |
|----|------------|-----------|
| A1 | Weights 25/30/25/20 | No Operator weights provided; R2 is the stated goal, R4’s gate is a draft. Sensitivity above bounds the effect. |
| A2 | SwiftShader ratios hint at relative cost ordering on a Mac GPU | Only hardware available on the build box. Used only to separate scores 1 and 2, never as a ship number. |
| A3 | “Chrome parity with the mesh” is not a requirement | It appears only as a QA nit and a historical recommendation, in no source requirement. If the Operator wants it, add it as a criterion and re-run the study. |
| A4 | “Feels like mercury” is judged by the Operator, not by stills | A still cannot show motion (`QA:PROTOCOL.md`); hence C2 and C3 cap at 2. |
| A5 | The undeclared-`modelMatrix` diagnosis is correct | The `e9085d0` fix and QA’s visible-body stills agree with it; QA did not isolate the cause (F6). |
| A6 | “NASA Systems Engineering Handbook version 2” means SP-2016-6105 Rev2 | It is the current official revision (nasa.gov link above). |

### Recommendations

Each is a proposal, not a finding. Assumptions in brackets.

1. **Keep the spike unmerged and the mesh as default** until the Operator has reviewed it (R5, F1). No assumption.
2. **Put V in front of the Operator on the Operator’s Mac** with `npm run dev:mercury`, the path QA validated as launcher-safe (F8). That review is the evidence that can lift C2/C3 to 3 and settle the one sensitivity case that flips the result. [A4]
3. **Take Mac frame-time samples** per `QA:PROTOCOL.md` only if the Operator wants a ship decision; until then make no performance claim for V. [A2]
4. **Decide on chrome parity** (A3): if wanted, say so and it becomes a criterion; the current nit is not a blocker.
5. **Defer dead-code cleanup** (unused `uThreshold`, unused Wyvill helpers and the `mercuryThreshold` MOTION key, F3) until the Operator picks V. It would touch `OrdisAvatar.ts` and reseal the cube-seal hash for no benefit now (lean). [Basis, not an assumption: `tests/playback.test.ts:56` hashes `OrdisAvatar.ts`, and `QA:PROTOCOL.md` says a reseal after a renderer change is expected.]

### Unverified or out of evidence

- Mac GPU frame time at 60 Hz and 120 Hz, at any SHA.
- Operator visual review of V (fluid, ripple, chrome).
- Real macOS Finder/Electron launch and first-build run of the `.command` files.
- Rendered (not analytic) ripple onset and release behavior; temporal drift and repetition clips.
- Renderer cost at `e9085d0` and later.
- Depth occlusion beyond what the stills show.
