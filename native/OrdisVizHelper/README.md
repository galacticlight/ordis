# OrdisVizHelper (XDE-17)

macOS companion window for the Ordis neural context visualizer. It hosts the offline page
`Resources/ordis-viz.html` in a `WKWebView`, reads NDJSON frames from stdin, forwards each valid line to the page,
and exits on stdin EOF. Electron main spawns it only while **Settings → Neural context window** (`vizEnabled`) is on.

Status: **unverified on box.** The box is Linux; this Swift package has not been compiled or run. See
[MAC-BUILD-AND-G1.md](./MAC-BUILD-AND-G1.md) for the Mac build and the M1 gate G1 check.

```
Electron main                                   OrdisVizHelper (this package)
VizTap -> redactor -> coalescer -> stdin pipe -> StdinReader -> WKWebView.callAsyncJavaScript
(5 taps)  (enums,     (<=30 Hz,     (NDJSON,     (bg queue,     -> window.__ordisVizPushLine(line)
           HMAC ids,   <=4 KB,       no sockets)  EOF = quit)
           buckets)    drop-oldest)
```

## Build (on the Mac)

```sh
cd <repo>
npm run viz:build                       # writes native/OrdisVizHelper/Resources/ordis-viz.html
cd native/OrdisVizHelper
swift build -c release                  # -> .build/release/OrdisVizHelper
```

Electron finds the helper at `native/OrdisVizHelper/.build/release/OrdisVizHelper` and the page at
`native/OrdisVizHelper/Resources/ordis-viz.html` (dev), or `resources/viz/` when packaged, or the
`ORDIS_VIZ_HELPER` / `ORDIS_VIZ_HTML` env overrides (`src/main/viz/helperPath.ts`).

## Preview without Swift

Open the page directly: `open "native/OrdisVizHelper/Resources/ordis-viz.html?demo=1"` does not pass the query on
macOS; use Safari's address bar with `file:///…/ordis-viz.html?demo=1&persona=ordis` (or `ship-cephalon`, `avatar`).
