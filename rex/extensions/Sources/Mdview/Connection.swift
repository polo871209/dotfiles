import Foundation
import Synchronization

/// The socket that one `mdview` pane keeps open. It reads JSON lines, and closing it ends the pane.
final class Connection: Sendable {
    private let socket: Int32
    private let queue = DispatchQueue(label: "rex-mdview.connection")
    private let source: DispatchSourceRead
    private let partial = Mutex(Data())

    init(socket: Int32) {
        self.socket = socket
        source = DispatchSource.makeReadSource(fileDescriptor: socket, queue: queue)
    }

    /// Calls `line` on the main actor for each line in order, and `ended` once when the socket closes.
    func start(
        line: @escaping @MainActor @Sendable (Data) -> Void,
        ended: @escaping @MainActor @Sendable () -> Void
    ) {
        source.setEventHandler { [weak self] in self?.readAvailable(line) }
        source.setCancelHandler { [self] in
            Darwin.close(socket)
            DispatchQueue.main.async { MainActor.assumeIsolated { ended() } }
        }
        source.resume()
    }

    func close() { source.cancel() }

    private func readAvailable(_ deliver: @escaping @MainActor @Sendable (Data) -> Void) {
        var buffer = [UInt8](repeating: 0, count: 65536)
        let count = read(socket, &buffer, buffer.count)
        guard count > 0 else { return source.cancel() }
        // Split on raw 0x0A. A text line reader also splits on U+2028, which JSON leaves unescaped.
        let lines = partial.withLock { partial in
            partial.append(contentsOf: buffer[..<count])
            var lines: [Data] = []
            while let end = partial.firstIndex(of: 0x0A) {
                lines.append(Data(partial[partial.startIndex..<end]))
                partial.removeSubrange(partial.startIndex...end)
            }
            return lines
        }
        guard !lines.isEmpty else { return }
        DispatchQueue.main.async { MainActor.assumeIsolated { lines.forEach(deliver) } }
    }
}
