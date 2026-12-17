// swift-tools-version:5.9
// Ordis neural context window helper (XDE-17). macOS only, zero external dependencies (AppKit + WebKit + Foundation).
// Build on the Mac: swift build -c release   (see README.md; not compiled on the Linux box)
import PackageDescription

let package = Package(
    name: "OrdisVizHelper",
    platforms: [.macOS(.v13)],
    targets: [
        .executableTarget(name: "OrdisVizHelper", path: "Sources/OrdisVizHelper")
    ]
)
