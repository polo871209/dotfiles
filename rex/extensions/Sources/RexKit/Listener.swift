import Foundation

public final class Listener: Sendable {
    private let server: SocketServer

    public init?(path: String, handle: @escaping @Sendable (Data) -> String) {
        guard
            let server = SocketServer(
                path: path,
                accepted: { connection in
                    defer { close(connection) }
                    var timeout = timeval(tv_sec: 1, tv_usec: 0)
                    setsockopt(
                        connection, SOL_SOCKET, SO_RCVTIMEO, &timeout,
                        socklen_t(MemoryLayout<timeval>.size))
                    let reply = Array((handle(Listener.readLine(connection)) + "\n").utf8)
                    _ = reply.withUnsafeBytes { write(connection, $0.baseAddress, $0.count) }
                })
        else { return nil }
        self.server = server
    }

    private static func readLine(_ connection: Int32) -> Data {
        var line = Data()
        var buffer = [UInt8](repeating: 0, count: 4096)
        while line.count < 1 << 20 {
            let count = read(connection, &buffer, buffer.count)
            guard count > 0 else { break }
            line.append(contentsOf: buffer[..<count])
            if buffer[..<count].contains(UInt8(ascii: "\n")) { break }
        }
        return line
    }
}
