// OrdisVizHelper (XDE-17): companion window for the Ordis neural context visualizer.
//
// Spawned by Electron main (src/main/viz/helperProcess.ts) with:
//   OrdisVizHelper --html <path/to/ordis-viz.html> [--beside x,y,w,h]
// stdin: NDJSON frames from the main-process coalescer (<= 30 Hz, <= 4 KB per line, ids/enums/buckets only).
// Each valid line is forwarded to the page with callAsyncJavaScript (the line is passed as an argument, never
// spliced into script source). stdin EOF -> NSApp.terminate. Closing the window quits the helper, which Electron
// treats as toggle-off for the session. No sockets: the page has a no-network CSP and a WKContentRuleList that
// blocks http(s)/ws(s) loads.
//
// UNVERIFIED ON BOX: the box is Linux and cannot compile or run this file. Build and gate on the Mac (README.md).
import AppKit
import Foundation
import WebKit

let maxLineBytes = 4096
let inkColor = NSColor(srgbRed: 0x0b / 255.0, green: 0x0a / 255.0, blue: 0x09 / 255.0, alpha: 1)

func log(_ message: String) {
    FileHandle.standardError.write(("[ordis-viz] " + message + "\n").data(using: .utf8)!)
}

struct Options {
    var html: URL?
    /// Overlay bounds in Electron screen coordinates (points, top-left origin of the primary display).
    var beside: NSRect?
}

func parseOptions(_ args: [String]) -> Options {
    var options = Options()
    var i = 1
    while i < args.count {
        let arg = args[i]
        let next = i + 1 < args.count ? args[i + 1] : nil
        switch arg {
        case "--html":
            if let next { options.html = URL(fileURLWithPath: next) }
            i += 2
        case "--beside":
            if let next {
                let parts = next.split(separator: ",").compactMap { Double($0) }
                if parts.count == 4 { options.beside = NSRect(x: parts[0], y: parts[1], width: parts[2], height: parts[3]) }
            }
            i += 2
        default:
            i += 1
        }
    }
    return options
}

/// True when the line is a JSON object with v == 1 (the page re-validates every field).
func isFrame(_ data: Data) -> Bool {
    guard data.count > 0, data.count <= maxLineBytes,
          let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
          let v = obj["v"] as? Int, v == 1, obj["ev"] is [Any] else { return false }
    return true
}

/// Reads stdin on a background queue; calls onLine (main queue) per valid NDJSON line and onEOF once at EOF.
final class StdinReader {
    func start(onLine: @escaping (String) -> Void, onEOF: @escaping () -> Void) {
        DispatchQueue.global(qos: .utility).async {
            let handle = FileHandle.standardInput
            var buffer = Data()
            while true {
                let chunk = handle.availableData // blocks; empty at EOF
                if chunk.isEmpty { break }
                buffer.append(chunk)
                while let nl = buffer.firstIndex(of: 0x0A) {
                    let lineData = Data(buffer[buffer.startIndex..<nl])
                    buffer.removeSubrange(buffer.startIndex...nl)
                    if isFrame(lineData), let line = String(data: lineData, encoding: .utf8) {
                        DispatchQueue.main.async { onLine(line) }
                    }
                }
                // A line longer than the cap can never be valid: discard it rather than grow without bound.
                if buffer.count > maxLineBytes * 4 { buffer.removeAll(keepingCapacity: true) }
            }
            DispatchQueue.main.async { onEOF() }
        }
    }
}

final class AppDelegate: NSObject, NSApplicationDelegate, WKNavigationDelegate, NSWindowDelegate {
    private let options: Options
    private var window: NSWindow?
    private var webView: WKWebView?
    private var ready = false
    private var queued: [String] = []
    private let reader = StdinReader()

    init(options: Options) {
        self.options = options
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        guard let html = options.html, FileManager.default.fileExists(atPath: html.path) else {
            log("missing --html page; exiting")
            NSApp.terminate(nil)
            return
        }
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.suppressesIncrementalRendering = false
        let web = WKWebView(frame: .zero, configuration: config)
        web.navigationDelegate = self
        web.underPageBackgroundColor = inkColor
        webView = web

        let frame = companionFrame(beside: options.beside)
        let win = NSWindow(
            contentRect: frame,
            styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
            backing: .buffered,
            defer: false
        )
        win.title = "Ordis · context"
        win.titlebarAppearsTransparent = true
        win.titleVisibility = .hidden
        win.backgroundColor = inkColor
        win.level = .normal // never above the screen-saver-level overlay (brief 05 Q3)
        win.isReleasedWhenClosed = false
        win.contentView = web
        win.delegate = self
        win.setFrameAutosaveName("OrdisVizHelperWindow")
        window = win
        // Show without stealing focus from whatever the Operator is doing.
        win.orderFrontRegardless()

        installNoNetworkRules { [weak self] in
            self?.webView?.loadFileURL(html, allowingReadAccessTo: html.deletingLastPathComponent())
        }
        reader.start(
            onLine: { [weak self] line in self?.forward(line) },
            onEOF: { NSApp.terminate(nil) }
        )
    }

    /// Belt and braces beside the page CSP: block any http(s)/ws(s) load at the WebKit layer.
    private func installNoNetworkRules(then: @escaping () -> Void) {
        let rules = """
        [{"trigger":{"url-filter":"^https?:"},"action":{"type":"block"}},
         {"trigger":{"url-filter":"^wss?:"},"action":{"type":"block"}}]
        """
        WKContentRuleListStore.default().compileContentRuleList(
            forIdentifier: "ordis-viz-no-network", encodedContentRuleList: rules
        ) { [weak self] list, error in
            DispatchQueue.main.async {
                if let list { self?.webView?.configuration.userContentController.add(list) }
                if let error { log("content rule list failed: \(error.localizedDescription) (CSP still applies)") }
                then()
            }
        }
    }

    /// Place the panel beside the overlay: left of it when there is room, else right; same top edge.
    private func companionFrame(beside: NSRect?) -> NSRect {
        let size = NSSize(width: 420, height: 640)
        guard let primary = NSScreen.screens.first else { return NSRect(origin: .zero, size: size) }
        guard let b = beside else {
            let v = primary.visibleFrame
            return NSRect(x: v.maxX - size.width - 24, y: v.maxY - size.height - 24, width: size.width, height: size.height)
        }
        // Electron: top-left origin on the primary display. Cocoa: bottom-left origin.
        let overlay = NSRect(x: b.minX, y: primary.frame.maxY - b.maxY, width: b.width, height: b.height)
        let screen = NSScreen.screens.first { $0.frame.intersects(overlay) } ?? primary
        let v = screen.visibleFrame
        var x = overlay.minX - size.width - 16
        if x < v.minX { x = overlay.maxX + 16 }
        x = min(max(x, v.minX), v.maxX - size.width)
        var y = overlay.maxY - size.height
        y = min(max(y, v.minY), v.maxY - size.height)
        return NSRect(x: x, y: y, width: size.width, height: size.height)
    }

    private func forward(_ line: String) {
        guard ready, let web = webView else {
            queued.append(line)
            if queued.count > 64 { queued.removeFirst(queued.count - 64) }
            return
        }
        web.callAsyncJavaScript(
            "return window.__ordisVizPushLine ? window.__ordisVizPushLine(line) : false;",
            arguments: ["line": line],
            in: nil,
            in: .page,
            completionHandler: nil
        )
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        ready = true
        let pending = queued
        queued.removeAll()
        for line in pending { forward(line) }
    }

    /// Only the bundled file page may load; every other navigation is cancelled.
    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        decisionHandler(navigationAction.request.url?.isFileURL == true ? .allow : .cancel)
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        true
    }
}

let app = NSApplication.shared
let delegate = AppDelegate(options: parseOptions(CommandLine.arguments))
app.delegate = delegate
// Accessory: a normal-level window with no Dock icon or menu bar takeover.
app.setActivationPolicy(.accessory)
app.run()
