import AppKit
import RexKit

struct PickerRequest: Decodable, Sendable {
    let client: String
    let session: String
    let path: String
    let rows: [Row]
}

@MainActor
public final class PickerHost {
    public static let shared = PickerHost()
    static let socketPath = NSHomeDirectory() + "/Library/Caches/rex-session-picker.sock"

    private var listener: Listener?
    private let overlays = OverlayHost()

    public func start() {
        listener = Listener(path: Self.socketPath) { line in
            guard let request = try? JSONDecoder().decode(PickerRequest.self, from: line) else {
                return "bad request"
            }
            DispatchQueue.main.async { PickerHost.shared.toggle(request) }
            return "ok"
        }
    }

    private func toggle(_ request: PickerRequest) {
        let model = PickerModel(
            rows: request.rows, current: request.session,
            rex: Rex(client: request.client, path: request.path))
        _ = overlays.toggle(
            maxSize: NSSize(width: 680, height: 480),
            content: { theme, close in
                model.onDone = close
                return PickerView(model: model, theme: theme)
            },
            handleKey: { press in Self.handle(press, model: model) })
    }

    private static func handle(_ press: KeyPress, model: PickerModel) -> KeyResult {
        switch (press.modifiers, press.keyCode, press.key) {
        case ([.command], _, "k"): return .close
        case ([], 36, _), ([], 76, _): model.choose()
        case ([], 125, _), ([.control], _, "n"), ([.control], _, "j"): model.move(by: 1)
        case ([], 126, _), ([.control], _, "p"), ([.control], _, "k"): model.move(by: -1)
        default: return .ignored
        }
        return .handled
    }
}
