# Ordis neural context window — Mac build and M1 gate G1 (XDE-17)

Everything in this file is **unverified on box**: the box is Linux (x86_64) and cannot compile Swift for macOS,
run WKWebView, or measure Apple-Silicon GPU contention. Steps follow the
context-viz research brief §2 #5 and §5 (measurement plan; an internal note, not in this repo).

## 0. Prerequisites (Mac mini M1, 16 GB, macOS 13+)

- Xcode Command Line Tools with Swift 5.9 or newer: `swift --version`
- Node + the repo's dependencies: `npm ci` (three 0.170.0 comes from `node_modules`, no CDN)
- The local model backend you normally use (llama.cpp server is the one that reports `timings`)

## 1. Build

```sh
cd ~/path/to/ordis            # the local/context-viz checkout
npm run viz:build             # -> native/OrdisVizHelper/Resources/ordis-viz.html (prints size + sha256)
cd native/OrdisVizHelper
swift build -c release        # -> native/OrdisVizHelper/.build/release/OrdisVizHelper
cd ../..
```

Smoke test the helper by hand (no Electron):

```sh
H=native/OrdisVizHelper/.build/release/OrdisVizHelper
P=native/OrdisVizHelper/Resources/ordis-viz.html
( for i in $(seq 1 90); do
    echo '{"v":1,"seq":'$i',"drop":0,"ev":[{"k":"tok","n":2,"gap":25}]}'; sleep 0.034
  done ) | "$H" --html "$P" --beside 1200,80,360,420
```

Expected: a dark panel opens beside where the overlay would be, a few pulses travel the highway, and the helper
quits by itself about 3 s later when the pipe closes (stdin EOF). If it stays open, that is a bug: report it.

Optional, page preview only (no Swift needed): open
`file:///…/ordis-viz.html?demo=1&persona=ordis` in Safari (also `ship-cephalon`, `avatar`, `moss-verdin`;
`persona=cycle` rotates through all four, one per 16 s demo cycle).

## 2. Run inside Ordis

```sh
npm run dev
```

Settings → tick **Neural context window** → Save. The panel opens beside the cube. Untick → Save: the panel closes
(Electron ends the helper's stdin; it exits on EOF, SIGTERM after 1.5 s if not, then SIGKILL 1 s after SIGTERM if it
still has not exited). Quitting Ordis also closes it: quit waits for the helper to exit, capped at 2 s.
Closing the panel with its close button turns it off for this session only.

Check after quitting: `pgrep -fl OrdisVizHelper` prints nothing.

## 3. Gate G1 (brief 05 §5): viz must not slow replies on the M1

| Step | Do | Record |
|---|---|---|
| M1 baseline | Viz **off**. Send the same 20 fixed prompts (one at a time, wait for each reply). | From the Electron console: each `[ordis] first token via local: N ms from request` line (`src/main/index.ts`, onChainEvent). From llama.cpp: `timings.predicted_per_second` per reply (server log, or `/slots`). |
| M2 viz on | Viz **on**, panel visible and not occluded. Same 20 prompts. | Same two numbers. |
| M3 GPU view | Activity Monitor → Window → GPU History during M1 and M2. | Qualitative notes / screenshot. |

**Pass (G1):** median tok/s drop ≤ 5 % **and** first-token p50 increase ≤ 50 ms (M2 vs M1).

Compute the two figures with any spreadsheet, or:

```sh
# one number per line in m1-tps.txt, m2-tps.txt, m1-ft.txt, m2-ft.txt
med() { sort -n "$1" | awk '{a[NR]=$1} END{print (NR%2)?a[(NR+1)/2]:(a[NR/2]+a[NR/2+1])/2}'; }
echo "tok/s drop %: $(echo "scale=2; (1 - $(med m2-tps.txt)/$(med m1-tps.txt))*100" | bc)"
echo "first-token p50 delta ms: $(echo "$(med m2-ft.txt) - $(med m1-ft.txt)" | bc)"
```

**If G1 fails on the M1** (brief 05 §5): (a) try the low render tier with the helper's `--quality low` argument
(`high`, `mid` or `low`). Do **not** append `?quality=low` to the `--html` path: the helper turns `--html` into a URL
with `URL(fileURLWithPath:)`, which percent-encodes `?` into the file name, so the page would not be found. `--quality`
makes the helper append `?quality=low` to the page URL itself (via `URLComponents`), and the page locks that tier
(`src/vizWindow/main.ts`). From Ordis, `helperArgs(html, beside, quality)` in `src/main/viz/controller.ts` can pass it
(the optional `quality` controller dependency; not wired to a setting). By hand:

```sh
"$H" --html "$P" --quality low < frames.ndjson
```

For the page alone, open `file:///…/ordis-viz.html?demo=1&quality=low` in Safari.

Other options: (b) pause rendering while a reply generates
(queue events, replay as one bloom); (c) move the renderer to Metal (trade study T1). Repeat on the M5 Pro
(~2026-12-19) per §5 step M4.

## 4. Packaging (not done in XDE-17)

Brief 05 §2 #8: ship the helper via electron-builder `extraResources` as `resources/viz/OrdisVizHelper` plus
`resources/viz/ordis-viz.html` (helperPath.ts already looks there), then `codesign --verify --deep --strict`
the .app and add both to the cube-seal hash manifest. Nested-helper signing is unverified (brief A10).

## Unverified items

- Swift compile of `native/OrdisVizHelper` (Swift 5.9 / macOS 13 SDK APIs used: `callAsyncJavaScript`,
  `WKContentRuleListStore`, `underPageBackgroundColor`).
- WKWebView honoring the page CSP and the content rule list for a `file://` page (brief 05 §8).
- WebGL2 in WKWebView on M1; frame cost; `document.hidden` when the panel is occluded.
- Window placement math against real Electron overlay bounds on multi-display setups.
- G1 itself (no Apple-Silicon number exists yet; brief 05 Q4).
