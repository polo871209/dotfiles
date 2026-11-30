import AppKit
import WebKit

struct CommentRequest {
    let comment: String
    let path: String
    let sline: Int
    let eline: Int
    let target: String?
}

final class Clipboard: NSObject, WKScriptMessageHandler {
    func userContentController(
        _ controller: WKUserContentController, didReceive message: WKScriptMessage
    ) {
        guard let text = message.body as? String else { return }
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
    }
}

final class Bridge: NSObject, WKScriptMessageHandler {
    var scrolled: (String, Int) -> Void = { _, _ in }
    var editing: (Bool) -> Void = { _ in }
    var commented: (CommentRequest) -> Void = { _ in }
    var opened: (String) -> Void = { _ in }

    func userContentController(
        _ controller: WKUserContentController, didReceive message: WKScriptMessage
    ) {
        if message.name == "editing" {
            return editing(message.body as? Bool ?? false)
        }
        guard let body = message.body as? [String: Any], let path = body["path"] as? String else {
            return
        }
        switch message.name {
        case "scroll":
            if let top = body["top"] as? Int { scrolled(path, top) }
        case "comment":
            guard let comment = body["comment"] as? String,
                let sline = body["sline"] as? Int,
                let eline = body["eline"] as? Int
            else { return }
            commented(
                CommentRequest(
                    comment: comment, path: path, sline: sline, eline: eline,
                    target: body["target"] as? String))
        default:
            opened(path)
        }
    }
}

/// The page is created before the viewer that handles its links, so the handler is set later.
@MainActor
final class FollowHandler {
    var action: (String) -> Void = { _ in }
}

struct Links: WebPage.NavigationDeciding {
    static let index = URL(string: "mdview://app/index.html")!

    let follow: FollowHandler
    var allowsPageNavigation = false

    func decidePolicy(
        for action: WebPage.NavigationAction, preferences: inout WebPage.NavigationPreferences
    ) async -> WKNavigationActionPolicy {
        guard let url = action.request.url else { return .cancel }
        if url == Self.index { return .allow }
        guard action.navigationType == .linkActivated else {
            return allowsPageNavigation ? .allow : .cancel
        }
        let document = { (url: URL?) in url?.absoluteString.prefix { $0 != "#" } }
        let samePage = document(url) == document(action.source.request.url)
        if allowsPageNavigation, url.fragment != nil, samePage { return .allow }
        switch url.scheme {
        case "http", "https", "mailto":
            NSWorkspace.shared.open(url)
        case "mdview" where url.host() == "file", "file":
            follow.action(url.path(percentEncoded: false))
        default:
            break
        }
        return .cancel
    }
}
