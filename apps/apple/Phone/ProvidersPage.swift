import SwiftUI
import TachiaiCore
import TachiaiHost

/// The Providers page (Android's `ProviderInstancesScreen`): the provider
/// instances, whose rows open their pages. Adding, deleting and reordering
/// them, their routes and ABEMA's page come later (#1607).
struct ProvidersPage: View {
    let pages: ProviderPages
    let routes: () -> Void
    let open: (String) -> Void

    @Environment(\.inForeground) private var foreground
    @State private var list: ProviderList?

    private var title: String { settingsText(line: .providers).render() }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                if let message = list?.message { Text(message) }
                if let rows = list?.rows {
                    VStack(spacing: 0) {
                        ForEach(rows) { row in
                            Button { open(row.id) } label: { ProviderRow(row: row) }
                                .buttonStyle(.plain)
                                .accessibilityHint(row.action)
                                .disabled(!row.opens)
                            Divider()
                        }
                    }
                } else {
                    Text(settingsText(line: .readingProviderSetup).render())
                }
                ActionButton(title: settingsText(line: .routesImportSetup).render(), action: routes)
                    .disabled(list == nil)
            }
            .padding(16)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .page(title)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                SettingsHelp(title: title, text: settingsText(line: .providersHelp).render())
            }
        }
        .task(id: foreground) { if foreground { list = await pages.list() } }
    }
}

private struct ProviderRow: View {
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
