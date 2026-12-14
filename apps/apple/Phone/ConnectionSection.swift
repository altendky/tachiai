import SwiftUI
import TachiaiCore
import TachiaiHost

/// The routes a provider uses, in the order they are tried (Android's
/// `ProviderRoutePoolSettings`).
struct ConnectionSection: View {
    let page: ProviderPage
    /// Opens the Routes page.
    let importing: () -> Void

    @State private var heights: [String: CGFloat] = [:]
    @State private var drag: RowDrag?

    private var connection: ProviderConnection { page.connection }
    private var enabled: Bool { !page.leaving }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            SettingsSection(title: settingsText(line: .connection).render(), help: connection.help) {
                Text(page.connectionStatus)
                    .font(.caption)
                    .lineLimit(1)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .layoutPriority(1)
            }
            let rows = connection.rows
            if rows.isEmpty { Text(settingsText(line: .chooseRouteLine).render()) }
            ForEach(Array(shown(rows).enumerated()), id: \.element.id) { index, row in line(row, index, rows.count) }
            Menu {
                ForEach(connection.choices) { choice in
                    Button(choice.title) { connection.add(choice.id) }
                        .disabled(!connection.canAdd)
                        .accessibilityLabel(settingsText(line: .addRouteNamed(route: choice.title)).render())
                }
                Divider()
                Button(settingsText(line: .setupImportRoutes).render()) {
                    Task {
                        await connection.settled()
                        importing()
                    }
                }
            } label: {
                HStack(spacing: 4) {
                    Text(settingsText(line: .addRoute).render())
                    Image(systemName: "chevron.down")
                }
                .frame(minHeight: 48)
                .contentShape(Rectangle())
            }
            .menuOrder(.fixed)
            .disabled(!enabled || drag != nil)
            .accessibilityLabel(connection.addLabel)
        }
        // A drag ends if the routes change or can no longer be changed.
        .onChange(of: connection.rows) { drag = nil }
        .onChange(of: enabled) { if !enabled { drag = nil } }
    }

    private func line(_ row: ProviderConnection.Row, _ index: Int, _ count: Int) -> some View {
        let dragged = drag?.id == row.id
        let actions = enabled && drag == nil
        return HStack(spacing: 0) {
            ReorderHandle(
                label: settingsText(line: .reorderRoute(route: row.title)).render(), index: index, count: count,
                enabled: enabled && count > 1, dragging: drag != nil
            ) { connection.move(row.id, by: $0) } drag: { follow($0, row.id) }
            VStack(alignment: .leading, spacing: 0) {
                Text(settingsText(line: .numberedRoute(index: Int64(index), route: row.title)).render())
                    .lineLimit(2)
                if row.missing {
                    Text(settingsText(line: .profileUnavailable).render())
                        .font(.caption)
                        .foregroundStyle(Palette.error)
                }
            }
            .padding(.vertical, 4)
            .frame(maxWidth: .infinity, alignment: .leading)
            .accessibilityElement(children: .combine)
            .accessibilityActions {
                if actions, index > 0 {
                    Button(settingsText(line: .moveEarlier).render()) { connection.move(row.id, by: -1) }
                }
                if actions, index < count - 1 {
                    Button(settingsText(line: .moveLater).render()) { connection.move(row.id, by: 1) }
                }
            }
            IconButton(icon: "xmark", label: .removeRoute(route: row.title)) { connection.remove(row.id) }
                .disabled(!actions)
        }
        .frame(minHeight: 48)
        .background(dragged ? Palette.surface : .clear)
        .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { heights[row.id] = $0 }
        .offset(y: dragged ? drag?.offset ?? 0 : 0)
        .zIndex(dragged ? 1 : 0)
    }

    /// In the order a drag previews.
    private func shown(_ rows: [ProviderConnection.Row]) -> [ProviderConnection.Row] {
        guard let drag else { return rows }
        return drag.order.compactMap { id in rows.first { $0.id == id } }
    }

    private func follow(_ event: ReorderHandle.Drag, _ id: String) {
        switch event {
        case .began:
            guard enabled, drag == nil else { return }
            drag = RowDrag(id, in: connection.rows.map(\.id), heights: heights)
        case .moved(let distance):
            if drag?.id == id { drag?.move(distance) }
        case .dropped:
            guard let drag, drag.id == id else { return }
            self.drag = nil
            if drag.steps != 0 { connection.move(id, by: drag.steps) }
        case .cancelled:
            if drag?.id == id { drag = nil }
        }
    }
}
