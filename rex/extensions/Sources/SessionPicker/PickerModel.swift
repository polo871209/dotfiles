import Observation
import RexKit
import Toast

@MainActor @Observable
final class PickerModel {
    var query = "" {
        didSet {
            refilter()
            selection = 0
        }
    }
    var selection = 0
    let rows: [Row]
    private(set) var visible: [Row]
    @ObservationIgnored var onDone: () -> Void = {}
    private let current: Row.Target
    private let rex: Rex

    init(rows: [Row], current: String, rex: Rex) {
        self.rows = rows
        self.visible = rows
        self.current = .session(current)
        self.rex = rex
    }

    var isFiltering: Bool { query.contains { !$0.isWhitespace } }

    func isCurrent(_ row: Row) -> Bool { row.target == current }

    private func refilter() {
        guard isFiltering else {
            visible = rows
            return
        }
        visible = rows.enumerated()
            .compactMap { index, row in
                Fuzzy.score(query, in: row.label).map { (score: $0, index: index, row: row) }
            }
            .sorted { ($0.score, $0.index) < ($1.score, $1.index) }
            .map(\.row)
    }

    func move(by delta: Int) {
        let count = visible.count
        guard count > 0 else { return }
        selection = (selection + delta + count) % count
    }

    /// Runs off the main thread: switching makes the server queue session.select back to this app.
    func choose() {
        guard visible.indices.contains(selection) else { return }
        let target = visible[selection].target
        onDone()
        let rex = rex
        Task.detached {
            do {
                try rex.open(target)
            } catch {
                await ToastHost.shared.show(error.localizedDescription)
            }
        }
    }
}
