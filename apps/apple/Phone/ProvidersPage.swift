import SwiftUI
import TachiaiCore
import TachiaiHost

/// The Providers page (Android's `ProviderInstancesScreen`): the provider
/// instances, whose rows open their pages.
struct ProvidersPage: View {
    let routes: () -> Void
    let open: (ProviderList.Row) -> Void

    @Environment(\.inForeground) private var foreground
    @State private var list: ProviderList
    /// The instance whose deletion is asked about.
    @State private var deleting: ProviderList.Row?
    @State private var asking = false
    @State private var heights: [String: CGFloat] = [:]
    @State private var drag: RowDrag?
    #if os(tvOS)
    /// The page opens with its ⓘ focused (UX-054).
    @FocusState private var helpFocused: Bool
    #endif

    init(list: ProviderList, routes: @escaping () -> Void, open: @escaping (ProviderList.Row) -> Void) {
        _list = State(initialValue: list)
        self.routes = routes
        self.open = open
    }

    private var title: String { settingsText(line: .providers).render() }

    private var actions: Bool { list.actions && drag == nil }

    private var help: some View { SettingsHelp(title: title, text: settingsText(line: .providersHelp).render()) }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                #if os(tvOS)
                TelevisionHeading(title: title, first: $helpFocused) { help }
                #endif
                if let message = list.message { Text(message) }
                if let rows = list.rows {
                    if rows.isEmpty { Text(settingsText(line: .noProviders).render()).padding(.vertical, 12) }
                    ForEach(Array(shown(rows).enumerated()), id: \.element.id) { index, row in
                        line(row, index, rows.count)
                    }
                    ForEach(list.additions) { addition in
                        ActionButton(title: addition.title) { list.add(addition) }
                            .disabled(!addition.enabled || drag != nil)
                            .padding(.top, 12)
                            .televisionRow()
                    }
                    ActionButton(title: settingsText(line: .routesImportSetup).render(), action: routes)
                        .disabled(!actions)
                        .padding(.top, 12)
                        .televisionRow()
                } else if list.message == nil {
                    Text(settingsText(line: .readingProviderSetup).render())
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(16)
        }
        #if os(tvOS)
        .defaultFocus($helpFocused, true)
        #endif
        // A drag ends if the list changes or can no longer be changed.
        .onChange(of: list.rows) { drag = nil }
        .onChange(of: list.actions) { if !list.actions { drag = nil } }
        .headedPage(title)
        // An accepted change holds the page until it is saved.
        .navigationBarBackButtonHidden(list.changing)
        #if !os(tvOS)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) { help }
        }
        #endif
        .alert(
            settingsText(line: .deleteProvider(name: deleting?.primary ?? "")).render(), isPresented: $asking, presenting: deleting
        ) { row in
            Button(settingsText(line: .delete).render(), role: .destructive) { list.delete(row.id) }
            Button(settingsText(line: .cancel).render(), role: .cancel) {}
        } message: { _ in
            Text(settingsText(line: .deleteProviderDetail).render())
        }
        .task(id: foreground) { if foreground { await list.read() } }
    }

    private func line(_ row: ProviderList.Row, _ index: Int, _ count: Int) -> some View {
        let dragged = drag?.id == row.id
        return VStack(spacing: 0) {
            HStack(spacing: 0) {
                ReorderHandle(
                    label: settingsText(line: .reorderProvider(name: row.primary)).render(), index: index, count: count,
                    enabled: list.actions && count > 1, dragging: drag != nil
                ) { list.move(row.id, by: $0) } drag: { follow($0, row.id) }
                ProviderRow(list: list, row: row, index: index, count: count, actions: actions) { open(row) } delete: {
                    deleting = row
                    asking = true
                }
            }
            .frame(minHeight: 72)
            .televisionRow()
            .background(dragged ? Palette.surface : .clear)
            Divider()
        }
        .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { heights[row.id] = $0 }
        .offset(y: dragged ? drag?.offset ?? 0 : 0)
        .zIndex(dragged ? 1 : 0)
    }

    /// In the order a drag previews.
    private func shown(_ rows: [ProviderList.Row]) -> [ProviderList.Row] {
        guard let drag else { return rows }
        return drag.order.compactMap { id in rows.first { $0.id == id } }
    }

    private func follow(_ event: ReorderHandle.Drag, _ id: String) {
        switch event {
        case .began:
            guard actions, let rows = list.rows else { return }
            drag = RowDrag(id, in: rows.map(\.id), heights: heights)
        case .moved(let distance):
            if drag?.id == id { drag?.move(distance) }
        case .dropped:
            guard let drag, drag.id == id else { return }
            self.drag = nil
            list.move(id, by: drag.steps)
        case .cancelled:
            if drag?.id == id { drag = nil }
        }
    }
}

/// What follows the handle: the row's own button and its menu.
private struct ProviderRow: View {
    let list: ProviderList
    let row: ProviderList.Row
    let index: Int
    let count: Int
    let actions: Bool
    let open: () -> Void
    let delete: () -> Void

    var body: some View {
        HStack(spacing: 0) {
            Button(action: open) { ProviderRowText(row: row) }
                .buttonStyle(.plain)
                .accessibilityHint(row.action)
                .disabled(!actions)
                .accessibilityActions {
                    if actions, index > 0 {
                        Button(settingsText(line: .moveEarlier).render()) { list.move(row.id, by: -1) }
                    }
                    if actions, index < count - 1 {
                        Button(settingsText(line: .moveLater).render()) { list.move(row.id, by: 1) }
                    }
                }
            Menu {
                Button(settingsText(line: .deleteEllipsis).render(), role: .destructive, action: delete)
            } label: {
                IconLabel(icon: "ellipsis")
            }
            .disabled(!actions)
            .accessibilityLabel(settingsText(line: .providerActions(name: row.primary)).render())
        }
    }
}

private struct ProviderRowText: View {
    let row: ProviderList.Row

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(row.name)
                .font(.headline)
            Text(row.route)
                .font(.caption)
        }
        .lineLimit(2)
        .multilineTextAlignment(.leading)
        .foregroundStyle(Palette.text)
        .frame(maxWidth: .infinity, minHeight: 72, alignment: .leading)
        .contentShape(Rectangle())
    }
}
