import Foundation
import RexKit

struct RexError: LocalizedError {
    let errorDescription: String?
}

/// Runs the `rex` CLI with `path` as PATH.
struct Rex: Sendable {
    let client: String
    let path: String

    func open(_ target: Row.Target) throws {
        switch target {
        case .session(let id): try run("session.select", "session_id=\(id)")
        case .dir(let dir): try run("session_open", "dir=\(dir)")
        }
    }

    private func run(_ action: String, _ argument: String) throws {
        do {
            _ = try RexKit.run(["rex", "-C", client, "do", action, argument], path: path)
        } catch let failure as ProcessFailure {
            let text = failure.stderr.trimmingCharacters(in: .whitespacesAndNewlines)
            throw RexError(errorDescription: text.isEmpty ? "rex \(action) failed" : text)
        }
    }
}
