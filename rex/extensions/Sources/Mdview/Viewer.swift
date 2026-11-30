import AppKit
import Carbon.HIToolbox
import SwiftUI
import WebKit

@Observable @MainActor
final class Screen {
    var page: WebPage
    var finding = false

    init(page: WebPage) { self.page = page }
}

private struct Root: View {
    @Bindable var screen: Screen

    var body: some View {
        WebView(screen.page)
            .id(ObjectIdentifier(screen.page))
            .webViewMagnificationGestures(.enabled)
            .webViewBackForwardNavigationGestures(.enabled)
            .findNavigator(isPresented: $screen.finding)
            .ignoresSafeArea()
    }
}

/// The file on screen. `top` is the first source line in view, kept so that a reload stays in place.
private struct Shown {
    let path: String
    var text: String
    var top: Int
}

/// Shows a markdown or HTML file over the Rex pane that sent the `Hello`, and redraws it when it changes on disk.
@MainActor
final class Viewer {
    private static let viewable: Set<String> = ["md", "markdown", "mdx", "html", "htm", "xhtml"]

    private let connection: Connection
    private let page: WebPage
    private let htmlPage: WebPage
    private let htmlRoot = DocumentRoot()
    private var htmlFile: URL?
    private let view: NSHostingView<Root>
    private var overlay: PaneOverlay?
    private var request: Hello.Request?
    private var piTarget: String?
    private let loaded: Task<Void, any Error>
    private var pending: Shown?
    private var busy = false
    private var latest: Shown?
    private var watcher: FileWatcher?
    private let screen: Screen
    private var editing = false

    init(connection: Connection, resources: URL) {
        self.connection = connection
        let resource = { (name: String) in
            Assets.resolve(URL(string: "mdview://app/\(name)")!, root: resources)
                .flatMap { try? String(contentsOf: $0, encoding: .utf8) } ?? ""
        }
        let bridge = Bridge()
        let links = Links(follow: FollowHandler())
        var config = WebPage.Configuration()
        config.urlSchemeHandlers[URLScheme("mdview")!] = Assets(root: resources)
        for name in ["open", "scroll", "comment", "editing"] {
            config.userContentController.add(bridge, name: name)
        }
        Self.addScripts(to: config.userContentController, in: .page, resource: resource)
        let page = WebPage(configuration: config, navigationDecider: links)
        page.isInspectable = true
        var htmlConfig = WebPage.Configuration()
        htmlConfig.urlSchemeHandlers[URLScheme("mdview")!] = Assets(
            root: resources, documentRoot: htmlRoot)
        htmlConfig.userContentController.addUserScript(
            Self.restyle(css: resource("theme.css") + "\n" + resource("html.css")))
        Self.addScripts(
            to: htmlConfig.userContentController, in: Self.htmlWorld, resource: resource)
        for name in ["comment", "editing"] {
            htmlConfig.userContentController.add(bridge, contentWorld: Self.htmlWorld, name: name)
        }
        var htmlLinks = links
        htmlLinks.allowsPageNavigation = true
        htmlPage = WebPage(configuration: htmlConfig, navigationDecider: htmlLinks)
        htmlPage.isInspectable = true
        self.page = page
        screen = Screen(page: page)
        loaded = Task {
            for try await event in page.load(Links.index) where event == .finished { break }
        }
        view = NSHostingView(rootView: Root(screen: screen))
        view.sizingOptions = []
        bridge.scrolled = { [weak self] path, top in
            if self?.latest?.path == path { self?.latest?.top = top }
        }
        bridge.editing = { [weak self] editing in self?.editing = editing }
        bridge.commented = { [weak self] request in self?.comment(request) }
        bridge.opened = { [weak self] path in self?.follow(path) }
        links.follow.action = { [weak self] path in self?.follow(path) }
    }

    func receive(_ line: Data) {
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        guard let hello = try? decoder.decode(Hello.self, from: line) else {
            return log.error("mdview ignored a line of \(line.count) bytes that is not a hello")
        }
        request = hello.open
        overlay?.remove()
        overlay = PaneOverlay(blockID: hello.block, content: view)
        open(hello.open.path)
    }

    /// Closing the socket ends the pane's program, so Rex closes the pane.
    func close() {
        connection.close()
    }

    func dismantle() {
        overlay?.remove()
        overlay = nil
        watcher = nil
    }

    private static let htmlWorld = WKContentWorld.world(name: "mdview")

    private static func addScripts(
        to controller: WKUserContentController, in world: WKContentWorld,
        resource: (String) -> String
    ) {
        controller.add(Clipboard(), contentWorld: world, name: "copy")
        for name in ["copy.js", "comment.js"] {
            controller.addUserScript(
                WKUserScript(
                    source: resource(name), injectionTime: .atDocumentEnd, forMainFrameOnly: true,
                    in: world)
            )
        }
    }

    private static func restyle(css: String) -> WKUserScript {
        let literal =
            (try? JSONEncoder().encode(css)).flatMap { String(bytes: $0, encoding: .utf8) } ?? "''"
        let source = """
            document.documentElement.append(Object.assign(document.createElement("style"), { textContent: \(literal) }))
            """
        return WKUserScript(source: source, injectionTime: .atDocumentStart, forMainFrameOnly: true)
    }

    private func go(_ delta: Int) {
        Task {
            _ = try? await page.callJavaScript("history.go(delta)", arguments: ["delta": delta])
        }
    }

    /// Shows a markdown or HTML file here, and opens any other file in its default app.
    private func follow(_ path: String) {
        let file = URL(filePath: path)
        guard Self.viewable.contains(file.pathExtension.lowercased()) else {
            NSWorkspace.shared.open(file)
            return
        }
        open(path)
    }

    private func open(_ path: String) {
        guard let data = FileManager.default.contents(atPath: path),
            let text = String(bytes: data, encoding: .utf8)
        else { return log.error("mdview cannot read \(path, privacy: .public)") }
        watcher = FileWatcher(path: path) { [weak self] text in self?.reload(text) }
        show(Shown(path: path, text: Self.normalized(text), top: 1))
    }

    private func reload(_ disk: String) {
        guard let latest else { return }
        show(Shown(path: latest.path, text: Self.normalized(disk), top: latest.top))
    }

    /// "\r\n" is one Character, so replace it before splitting lines for comments.
    private static func normalized(_ text: String) -> String {
        text.replacing("\r\n", with: "\n")
    }

    private func show(_ shown: Shown) {
        latest = shown
        pending = shown
        guard !busy else { return }
        busy = true
        Task {
            while let next = pending {
                pending = nil
                await render(next)
            }
            busy = false
        }
    }

    private func render(_ shown: Shown) async {
        do {
            try await loaded.value
        } catch {
            return report(error)
        }
        let file = URL(filePath: shown.path)
        if ["html", "htm", "xhtml"].contains(file.pathExtension.lowercased()) {
            await renderHTML(shown.text, file: file)
        } else {
            await renderMarkdown(shown, file: file)
        }
    }

    private func renderHTML(_ html: String, file: URL) async {
        let reloading = screen.page === htmlPage && htmlFile == file
        let scrollY = reloading ? try? await htmlPage.callJavaScript("return scrollY") : nil
        do {
            htmlRoot.directory = file.deletingLastPathComponent()
            let base = URL(string: "mdview://file" + file.path(percentEncoded: true))!
            for try await event in htmlPage.load(
                html: HTMLSource.annotatingLines(html), baseURL: base
            ) where event == .finished { break }
            if let scrollY {
                _ = try await htmlPage.callJavaScript("scrollTo(0, y)", arguments: ["y": scrollY])
            }
            _ = try await page.callJavaScript("mdview.visit(path)", arguments: ["path": file.path])
        } catch {
            report(error)
        }
        htmlFile = file
        screen.page = htmlPage
    }

    private func renderMarkdown(_ shown: Shown, file: URL) async {
        screen.page = page
        var base = "mdview://file" + file.deletingLastPathComponent().path(percentEncoded: true)
        if !base.hasSuffix("/") { base += "/" }
        do {
            _ = try await page.callJavaScript(
                "mdview.update(html, base, path, top)",
                arguments: [
                    "html": Markdown.html(shown.text), "base": base, "path": shown.path,
                    "top": shown.top,
                ]
            )
        } catch {
            report(error)
        }
    }

    private func comment(_ comment: CommentRequest) {
        guard let request, let shown = latest, shown.path == comment.path else {
            return sent(false, "the previewed file changed")
        }
        let lines = shown.text.split(separator: "\n", omittingEmptySubsequences: false)
        let eline = min(comment.eline, lines.count)
        guard comment.sline >= 1, comment.sline <= eline else {
            return sent(false, "the selection is outside the file")
        }
        let file = PiFile(
            path: shown.path, sline: comment.sline, eline: eline,
            fileType: URL(filePath: shown.path).pathExtension.lowercased().hasPrefix("htm")
                ? "html" : "markdown",
            content: lines[(comment.sline - 1)..<eline].joined(separator: "\n"),
            total: lines.count)
        let wanted = comment.target ?? piTarget
        Task {
            do {
                let bridge = PiBridge(session: request.session, searchPath: request.searchPath)
                let listeners = try await bridge.listeners()
                guard !listeners.isEmpty else {
                    return sent(false, "no pi listener in this Rex session")
                }
                let only = listeners.count == 1 ? listeners.first : nil
                guard let chosen = listeners.first(where: { $0.sock == wanted }) ?? only else {
                    return choose(listeners)
                }
                piTarget = chosen.sock
                sent(true, try await bridge.deliver(comment.comment, file, to: chosen.sock))
            } catch {
                sent(false, error.localizedDescription)
            }
        }
    }

    private func choose(_ listeners: [PiListener]) {
        let listeners = listeners.map { ["sock": $0.sock, "window": $0.window, "label": $0.label] }
        callComment("choose(listeners)", arguments: ["listeners": listeners])
    }

    private func sent(_ delivered: Bool, _ info: String) {
        callComment("sent(ok, info)", arguments: ["ok": delivered, "info": info])
    }

    private func callComment(_ function: String, arguments: [String: Any]) {
        let page = screen.page
        let world = page === htmlPage ? Self.htmlWorld : .page
        Task {
            do {
                _ = try await page.callJavaScript(
                    "mdviewComment.\(function)", arguments: arguments, contentWorld: world
                )
            } catch {
                report(error)
            }
        }
    }

    private func report(_ error: any Error) {
        log.error("mdview: \(error, privacy: .public)")
    }
}

extension Viewer {
    /// Returns true when the event was for this viewer and must not reach Rex.
    func consume(_ event: NSEvent) -> Bool {
        guard let overlay else { return false }
        switch event.type {
        case .leftMouseDown:
            if overlay.contains(event) { overlay.focusPane() }
            return false
        case .otherMouseDown:
            let backButton = 3
            let forwardButton = 4
            guard overlay.contains(event),
                let delta = [backButton: -1, forwardButton: 1][event.buttonNumber]
            else { return false }
            go(delta)
            return true
        case .keyDown:
            guard overlay.hasFocus(in: event.window) else { return false }
            return consumeKey(event)
        default:
            return false
        }
    }

    private func consumeKey(_ event: NSEvent) -> Bool {
        let mods = event.modifierFlags
            .intersection(.deviceIndependentFlagsMask)
            .subtracting([.capsLock, .numericPad, .function])
        let key = event.charactersIgnoringModifiers ?? ""
        let typing = event.window?.firstResponder is NSText || editing
        if !typing, mods == .command, key == "[" || Int(event.keyCode) == kVK_LeftArrow {
            go(-1)
        } else if !typing, mods == .command, key == "]" || Int(event.keyCode) == kVK_RightArrow {
            go(1)
        } else if mods == .command, key == "f" {
            screen.finding = true
        } else if !typing, mods.isEmpty, Int(event.keyCode) == kVK_Escape || key == "q" {
            if screen.finding { screen.finding = false } else { close() }
        } else {
            return false
        }
        return true
    }
}
