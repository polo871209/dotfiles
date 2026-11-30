import Foundation

/// Listens on a Unix socket that only this user can open, and hands each accepted descriptor to `accepted`.
public final class SocketServer: Sendable {
    private let source: DispatchSourceRead

    public init?(path: String, accepted: @escaping @Sendable (Int32) -> Void) {
        let server = socket(AF_UNIX, SOCK_STREAM, 0)
        guard server >= 0 else { return nil }
        unlink(path)
        guard withUnixAddress(path, { bind(server, $0, $1) }) == 0, chmod(path, 0o600) == 0,
            listen(server, 4) == 0
        else {
            close(server)
            return nil
        }
        source = DispatchSource.makeReadSource(
            fileDescriptor: server, queue: DispatchQueue(label: "rex-extensions.socket.\(path)"))
        source.setEventHandler {
            let connection = accept(server, nil, nil)
            if connection >= 0 { accepted(connection) }
        }
        source.resume()
    }
}
