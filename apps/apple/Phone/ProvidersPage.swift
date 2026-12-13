import SwiftUI
import TachiaiCore
import TachiaiHost

/// The Providers page (Android's `ProviderInstancesScreen`): the provider
/// instances, whose rows open their pages. ABEMA's page comes later (#1607).
struct ProvidersPage: View {
    let routes: () -> Void
    let open: (String) -> Void

    @Environment(\.inForeground) private var foreground
    @State private var list: ProviderList
    /// The instance whose deletion is asked about.
    @State private var deleting: ProviderList.Row?
    @State private var asking = false

    init(list: ProviderList, routes: @escaping () -> Void, open: @escaping (String) -> Void) {
        _list = State(initialValue: list)
        self.routes = routes
        self.open = open
    }

    private var title: String { settingsText(line: .providers).render() }

    var body: some View {
        List {
            Group {
                if let message = list.message { Text(message) }
                if let rows = list.rows {
                    if rows.isEmpty { Text(settingsText(line: .noProviders).render()) }
                    ForEach(Array(rows.enumerated()), id: \.element.id) { index, row in
                        VStack(spacing: 0) {
                            ProviderRow(list: list, row: row, index: index, count: rows.count) { open(row.id) } delete: {
                                deleting = row
                                asking = true
                            }
                            Divider()
                        }
                    }
                    .onMove { from, offset in
                        if let index = from.first { list.drop(rows[index].id, before: offset) }
                    }
                    .moveDisabled(rows.count < 2)
                    .listRowInsets(EdgeInsets(top: 0, leading: 16, bottom: 0, trailing: 16))
                    ForEach(list.additions) { addition in
                        ActionButton(title: addition.title) { list.add(addition) }
                            .disabled(!addition.enabled)
                    }
                } else if list.message == nil {
                    Text(settingsText(line: .readingProviderSetup).render())
                }
                ActionButton(title: settingsText(line: .routesImportSetup).render(), action: routes)
                    .disabled(!list.actions)
            }
            .listRowInsets(EdgeInsets(top: 6, leading: 16, bottom: 6, trailing: 16))
            .listRowSeparator(.hidden)
            .listRowBackground(Color.clear)
        }
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
        .environment(\.defaultMinListRowHeight, 0)
        // Each row always has the system's handle, which reorders it.
        .environment(\.editMode, .constant(.active))
        .page(title)
        // An accepted change holds the page until it is saved.
        .navigationBarBackButtonHidden(list.changing)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                SettingsHelp(title: title, text: settingsText(line: .providersHelp).render())
            }
        }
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
}

private struct ProviderRow: View {
    let list: ProviderList
    let row: ProviderList.Row
    let index: Int
    let count: Int
    let open: () -> Void
    let delete: () -> Void

    var body: some View {
        HStack(spacing: 0) {
            Button(action: open) { ProviderRowText(row: row) }
                .buttonStyle(.plain)
                .accessibilityHint(row.action)
                .disabled(!list.actions || !row.opens)
            Menu {
                Button(settingsText(line: .moveEarlier).render()) { list.move(row.id, by: -1) }
                    .disabled(index == 0)
                Button(settingsText(line: .moveLater).render()) { list.move(row.id, by: 1) }
                    .disabled(index == count - 1)
                Button(settingsText(line: .deleteEllipsis).render(), role: .destructive, action: delete)
            } label: {
                IconLabel(icon: "ellipsis")
            }
            .disabled(!list.actions)
            .accessibilityLabel(settingsText(line: .providerActions(name: row.primary)).render())
            .accessibilityValue(settingsText(line: .listPosition(index: Int64(index), count: Int64(count))).render())
        }
        .frame(minHeight: 72)
    }
}

private struct ProviderRowText: View {
    @Environment(\.isEnabled) private var enabled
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
        .foregroundStyle(enabled ? Palette.text : Palette.muted)
        .frame(maxWidth: .infinity, minHeight: 72, alignment: .leading)
        .contentShape(Rectangle())
    }
}
