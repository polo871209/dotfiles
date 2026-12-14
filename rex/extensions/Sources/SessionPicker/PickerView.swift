import RexKit
import SwiftUI

struct PickerView: View {
    @Bindable var model: PickerModel
    let theme: Theme
    @FocusState private var searchFocused: Bool

    var body: some View {
        let rows = model.visible
        VStack(spacing: 0) {
            HStack(spacing: 10) {
                Image(systemName: "magnifyingglass").foregroundStyle(theme.muted)
                TextField(
                    "", text: $model.query,
                    prompt: Text("Switch session or open directory").foregroundStyle(theme.muted)
                )
                .textFieldStyle(.plain)
                .font(.system(size: 15))
                .foregroundStyle(theme.foreground)
                .focused($searchFocused)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 13)
            theme.muted.opacity(0.25).frame(height: 1)
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(spacing: 1) {
                        ForEach(Array(rows.enumerated()), id: \.element.id) { index, row in
                            RowView(
                                row: row, theme: theme, selected: index == model.selection,
                                current: model.isCurrent(row)
                            )
                            .id(row.id)
                            .contentShape(Rectangle())
                            .onTapGesture {
                                model.selection = index
                                model.choose()
                            }
                        }
                    }
                    .padding(6)
                }
                .scrollIndicators(.never)
                .onChange(of: model.selection) { _, index in
                    if rows.indices.contains(index) { proxy.scrollTo(rows[index].id) }
                }
            }
            theme.muted.opacity(0.25).frame(height: 1)
            HStack(spacing: 14) {
                Text("\(rows.count) of \(model.rows.count)")
                Spacer()
                Text("↩ open")
                Text("esc close")
            }
            .font(.system(size: 11))
            .foregroundStyle(theme.muted)
            .padding(.horizontal, 16)
            .padding(.vertical, 7)
        }
        .overlayCard(theme)
        .onAppear { searchFocused = true }
    }
}

private struct RowView: View {
    let row: Row
    let theme: Theme
    let selected: Bool
    let current: Bool

    var body: some View {
        HStack(spacing: 8) {
            switch row.target {
            case .session:
                Color.clear.frame(width: 16, height: 0)
                Text(row.label).foregroundStyle(theme.foreground)
            case .dir:
                Image(systemName: "folder").font(.system(size: 11)).foregroundStyle(theme.muted)
                    .frame(width: 16)
                Text(row.label).foregroundStyle(theme.muted)
            }
            Spacer(minLength: 8)
            if current {
                Text("current").font(.system(size: 11)).foregroundStyle(theme.muted)
            }
        }
        .font(.system(size: 13))
        .lineLimit(1)
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .background(selected ? theme.selection : .clear, in: .rect(cornerRadius: 7))
    }
}
