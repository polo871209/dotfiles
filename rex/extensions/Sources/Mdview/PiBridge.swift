import Foundation
import RexKit

/// A pi in this Rex session that loads `rex-bridge.ts` and listens for comments.
struct PiListener: Sendable {
    let sock: String
    /// The Rex tab number, which the comment box shows so you can choose a pi.
    let window: String
    let label: String
}

/// The selected source lines, in the shape `rex-bridge.ts` reads.
struct PiFile: Encodable, Sendable {
    let path: String
    let sline: Int
    let eline: Int
    let fileType: String
    let content: String
    let total: Int

    private enum CodingKeys: String, CodingKey {
        case path, sline, eline, content, total
        case fileType = "ft"
    }
}

private struct PiError: LocalizedError {
    let errorDescription: String?
}

private struct WindowList: Decodable { let windows: [WindowEntry] }
private struct WindowEntry: Decodable {
    let label: String
    let layers: [LayerEntry]
}
private struct LayerEntry: Decodable { let blocks: [BlockEntry] }
private struct BlockEntry: Decodable { let blockId: String }
private struct Title: Decodable { let title: String }

private struct Steer: Encodable {
    let file: PiFile
    let mode = "steer"
}

private struct Text: Encodable { let text: String }

private struct Ack: Decodable {
    let accepted: Bool
    let delivered: String?
    let error: String?

    private enum CodingKeys: String, CodingKey {
        case delivered, error
        case accepted = "ok"
    }
}

/// Speaks the protocol of `.pi/agent/extensions/rex-bridge.ts`: one JSON line per connection, one JSON line back.
struct PiBridge: Sendable {
    let session: String
    let searchPath: String

    @concurrent func listeners() async throws -> [PiListener] {
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        let layout = try decoder.decode(
            WindowList.self, from: rex(["window", "ls", "-s", session, "--json"]))
        var found: [PiListener] = []
        for (index, window) in layout.windows.enumerated() {
            for block in window.layers.flatMap(\.blocks) {
                let sock = Self.socket(for: block.blockId)
                guard let descriptor = connectUnixSocket(sock, timeout: 1) else { continue }
                close(descriptor)
                let call = ["block", "call", "-s", session, "-b", block.blockId, "title"]
                let label =
                    (try? decoder.decode(Title.self, from: rex(call)))?.title ?? window.label
                found.append(PiListener(sock: sock, window: String(index + 1), label: label))
            }
        }
        return found
    }

    /// Sends the lines first, so the comment that follows starts a turn about them or steers the running one.
    @concurrent
    func deliver(_ comment: String, _ file: PiFile, to sock: String) async throws -> String {
        _ = try Self.request(Steer(file: file), to: sock)
        return try Self.request(Text(text: comment), to: sock)
    }

    private static func socket(for blockID: String) -> String {
        let id = blockID.hasPrefix("block:") ? String(blockID.dropFirst("block:".count)) : blockID
        return URL(filePath: NSTemporaryDirectory()).appending(path: "pi-\(id).sock").path
    }

    private func rex(_ arguments: [String]) throws -> Data {
        do {
            return try run(["rex"] + arguments, path: searchPath)
        } catch let failure as ProcessFailure {
            throw PiError(errorDescription: "rex \(arguments[0]) failed: \(failure.stderr)")
        }
    }

    private static func request(_ body: some Encodable, to sock: String) throws -> String {
        let payload = try JSONEncoder().encode(body) + Data("\n".utf8)
        guard payload.count <= 900 * 1024 else {
            throw PiError(errorDescription: "the selection is too large for pi")
        }
        guard let descriptor = connectUnixSocket(sock, timeout: 3) else {
            throw PiError(errorDescription: "cannot reach pi")
        }
        defer { close(descriptor) }
        let written = payload.withUnsafeBytes { write(descriptor, $0.baseAddress, $0.count) }
        guard written == payload.count else {
            throw PiError(errorDescription: "cannot write to pi")
        }
        var reply = Data()
        var buffer = [UInt8](repeating: 0, count: 4096)
        while !reply.contains(0x0A) {
            let count = read(descriptor, &buffer, buffer.count)
            guard count > 0 else {
                throw PiError(errorDescription: "pi closed the connection without an answer")
            }
            reply.append(contentsOf: buffer[..<count])
        }
        let ack = try JSONDecoder().decode(Ack.self, from: reply.prefix { $0 != 0x0A })
        guard ack.accepted else {
            throw PiError(errorDescription: ack.error ?? "pi rejected the comment")
        }
        return ack.delivered ?? "delivered"
    }
}
