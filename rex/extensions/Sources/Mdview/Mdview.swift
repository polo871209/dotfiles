import AppKit
import RexKit
import os

let log = Logger(subsystem: "local.rex-extensions", category: "mdview")

/// Serves the `mdview` action in `rex/init.lua`: each pane that connects gets a viewer drawn over it.
@MainActor
public final class MdviewHost {
    public static let shared = MdviewHost()

    private var server: SocketServer?
    private var viewers: [ObjectIdentifier: Viewer] = [:]
    private var monitor: Any?

    public func start() {
        var info = Dl_info()
        guard dladdr(#dsohandle, &info) != 0, let image = info.dli_fname else { return }
        let resources = URL(filePath: String(cString: image)).deletingLastPathComponent()
            .appending(path: "mdview")
        let path = NSHomeDirectory() + "/Library/Caches/rex-mdview.sock"
        server = SocketServer(path: path) { socket in
            DispatchQueue.main.async {
                MainActor.assumeIsolated { MdviewHost.shared.open(socket, resources: resources) }
            }
        }
        monitor = NSEvent.addLocalMonitorForEvents(
            matching: [.keyDown, .leftMouseDown, .otherMouseDown]
        ) { event in
            let consumed = MainActor.assumeIsolated {
                MdviewHost.shared.viewers.values.contains { $0.consume(event) }
            }
            return consumed ? nil : event
        }
    }

    private func open(_ socket: Int32, resources: URL) {
        let connection = Connection(socket: socket)
        let id = ObjectIdentifier(connection)
        let viewer = Viewer(connection: connection, resources: resources)
        viewers[id] = viewer
        connection.start(
            line: { [weak viewer] in viewer?.receive($0) },
            ended: { MdviewHost.shared.viewers.removeValue(forKey: id)?.dismantle() })
    }
}
