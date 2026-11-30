import AppKit
import WebKit

/// Covers the terminal view of one Rex block with `content`. Rex has no API for custom blocks, so this
/// finds the private `NativeTerminalView` by class name, reads its block ID by reflection, and does nothing
/// while no view matches. Rex rebuilds the view when the pane moves, floats, or zooms, so it checks often.
@MainActor
final class PaneOverlay {
    private let blockID: String
    private let content: NSView
    private weak var terminal: NSView?
    private var timer: Timer?
    private var frameObserver: NSObjectProtocol?
    private var focusWatch: NSKeyValueObservation?
    private var lastReport: String?

    init(blockID: String, content: NSView) {
        self.blockID = blockID
        self.content = content
        timer = Timer.scheduledTimer(withTimeInterval: 0.25, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.sync() }
        }
        sync()
    }

    func remove() {
        timer?.invalidate()
        detach()
    }

    func hasFocus(in window: NSWindow?) -> Bool {
        guard let window, window === content.window,
            let responder = window.firstResponder as? NSView
        else { return false }
        return responder.isDescendant(of: content)
    }

    func contains(_ event: NSEvent) -> Bool {
        guard let window = event.window, window === content.window,
            let top = window.contentView?.superview ?? window.contentView,
            let hit = top.hitTest(event.locationInWindow)
        else { return false }
        return hit.isDescendant(of: content)
    }

    /// The web view takes the click, so Rex would not learn that its pane has focus.
    func focusPane() {
        let clicked = NSSelectorFromString("surfaceClicked")
        if let terminal, terminal.responds(to: clicked) { terminal.perform(clicked) }
    }

    private var isPlaced: Bool {
        guard let terminal, terminal.window != nil else { return false }
        return content.superview === terminal.superview && Self.blockID(of: terminal) == blockID
    }

    private func sync() {
        if isPlaced { return place() }
        detach()
        let terminals = Self.terminalViews()
        guard let found = terminals.first(where: { Self.blockID(of: $0) == blockID }),
            let parent = found.superview
        else { return report(Self.missing(blockID, among: terminals)) }
        report("\(blockID) covered in \(parent.className), frame \(found.frame)")
        terminal = found
        parent.addSubview(content, positioned: .above, relativeTo: found)
        found.postsFrameChangedNotifications = true
        frameObserver = NotificationCenter.default.addObserver(
            forName: NSView.frameDidChangeNotification, object: found, queue: .main
        ) { [weak self] _ in MainActor.assumeIsolated { self?.place() } }
        focusWatch = found.window?.observe(\.firstResponder) { [weak self] _, _ in
            DispatchQueue.main.async { MainActor.assumeIsolated { self?.takeFocus() } }
        }
        place()
        takeFocus()
    }

    /// Logs each state once, because `sync` runs four times a second.
    private func report(_ state: String) {
        guard state != lastReport else { return }
        lastReport = state
        log.info("\(state, privacy: .public)")
    }

    private func place() {
        guard let terminal else { return }
        content.frame = terminal.frame
        content.isHidden = terminal.isHidden
    }

    /// Rex gives the focused pane's terminal the keyboard. Pass it on to the web view.
    private func takeFocus() {
        guard let terminal, let window = terminal.window,
            let responder = window.firstResponder as? NSView, responder.isDescendant(of: terminal),
            let webView = Self.first(WKWebView.self, in: content)
        else { return }
        window.makeFirstResponder(webView)
    }

    private func detach() {
        if let frameObserver { NotificationCenter.default.removeObserver(frameObserver) }
        frameObserver = nil
        focusWatch = nil
        terminal = nil
        content.removeFromSuperview()
    }

    private static func terminalViews() -> [NSView] {
        NSApp.windows.compactMap { $0.contentView?.superview ?? $0.contentView }
            .flatMap { views(in: $0) { $0.hasSuffix("NativeTerminalView") } }
    }

    private static func views(in view: NSView, named matches: (String) -> Bool) -> [NSView] {
        let own = matches(NSStringFromClass(type(of: view))) ? [view] : []
        return own + view.subviews.flatMap { views(in: $0, named: matches) }
    }

    private static func missing(_ blockID: String, among terminals: [NSView]) -> String {
        if terminals.isEmpty {
            let names = NSApp.windows.compactMap { $0.contentView?.superview ?? $0.contentView }
                .flatMap { views(in: $0) { $0.contains("Terminal") || $0.contains("Pane") } }
                .map { NSStringFromClass(type(of: $0)) }
            return "\(blockID) missing, no NativeTerminalView. Views: \(Set(names).sorted())"
        }
        return "\(blockID) missing. Terminals: \(terminals.map(reflect).map(\.trace))"
    }

    private static let blockIDPath = ["model", "inputs", "block", "blockID", "rawValue"]

    /// Follows `NativeTerminalView.model.inputs.block.blockID.rawValue`.
    private static func blockID(of view: NSView) -> String? { reflect(view).blockID }

    private static func reflect(_ view: NSView) -> (blockID: String?, trace: String) {
        var value: Any = view
        for label in blockIDPath {
            var mirror = Mirror(reflecting: value)
            if mirror.displayStyle == .optional {
                guard let wrapped = mirror.children.first?.value else {
                    return (nil, "\(mirror.subjectType) before \(label) is nil")
                }
                mirror = Mirror(reflecting: wrapped)
            }
            guard let child = mirror.children.first(where: { $0.label == label }) else {
                let labels = mirror.children.compactMap(\.label)
                return (nil, "no \(label) in \(mirror.subjectType), which has \(labels)")
            }
            value = child.value
        }
        guard let blockID = value as? String else { return (nil, "rawValue is \(type(of: value))") }
        return (blockID, blockID)
    }

    private static func first<View: NSView>(_ type: View.Type, in view: NSView) -> View? {
        if let match = view as? View { return match }
        return view.subviews.lazy.compactMap { first(type, in: $0) }.first
    }
}
