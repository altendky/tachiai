import SwiftUI
import TachiaiCore
import TachiaiHost

/// Find streams, below the configured streams: the account's lists, a search
/// and the shown listing (Android's `StreamManagementScreen`).
struct FindStreamsSection: View {
    static let controls = "find-streams"

    let streams: StreamManagement
    /// At least this tall, so that a shorter listing does not move the page.
    let listingHeight: CGFloat?
    let select: (String) -> Void

    /// What is searched for. It is never saved.
    @State private var text = ""

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            VStack(alignment: .leading, spacing: 0) {
                SettingsSection(title: settingsText(line: .findStreams).render(), help: streams.findHelp)
                FindStreamsTabs(tabs: streams.tabs, selected: streams.selectedTab, select: select)
                    .disabled(!streams.canSelectTab)
                if streams.offersSearch { search }
            }
            .padding(.bottom, 12)
            .id(Self.controls)
            LazyVStack(alignment: .leading, spacing: 0) {
                Color.clear
                    .frame(height: 0)
                    .onAppear { streams.appeared(nil) }
                    .id(streams.listing)
                heading
                if let empty = streams.empty { Text(empty) }
                ForEach(streams.entries) { listed in
                    ListedRow(streams: streams, listed: listed)
                        .onAppear { streams.appeared(listed) }
                }
                if let end = streams.end { ending(end) }
            }
            .frame(minHeight: listingHeight, alignment: .top)
        }
        .onChange(of: streams.privacy) { text = "" }
    }

    private var search: some View {
        HStack(spacing: 0) {
            TextField(settingsText(line: .searchStreams).render(), text: $text)
                .textFieldStyle(.roundedBorder)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .submitLabel(.search)
                .onSubmit { streams.search(text) }
                .disabled(!streams.canTypeSearch)
                .limited($text, to: Int(catalogLimits().searchUnits))
            IconButton(icon: "magnifyingglass", label: .searchStreams) { streams.search(text) }
                .disabled(!streams.canSearch(text))
        }
    }

    @ViewBuilder
    private var heading: some View {
        if let heading = streams.heading {
            HStack(spacing: 0) {
                if let back = streams.backLabel {
                    IconButton(icon: "chevron.backward", label: back) { streams.back() }
                }
                Text(heading)
                    .font(.title3)
                    .accessibilityAddTraits(.isHeader)
            }
        }
    }

    @ViewBuilder
    private func ending(_ end: StreamManagement.End) -> some View {
        if end.failed {
            VStack(alignment: .leading, spacing: 0) {
                Text(end.text)
                    .announces(end.text)
                if end.retry {
                    TextAction(line: .retryCatalog) { streams.retryPage() }
                        .disabled(!streams.canRetryPage)
                }
            }
            .padding(.top, 8)
        } else {
            Text(end.text)
                .padding(.vertical, 12)
        }
    }
}

/// The lists as a row that scrolls sideways, as Android shows them.
private struct FindStreamsTabs: View {
    let tabs: [StreamManagement.Tab]
    let selected: String?
    let select: (String) -> Void

    var body: some View {
        ScrollViewReader { scroll in
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 0) {
                    ForEach(tabs) { tab in
                        Button { select(tab.id) } label: { FindStreamsTab(tab: tab, selected: tab.id == selected) }
                            .accessibilityValue(tab.access)
                            .accessibilityAddTraits(tab.id == selected ? .isSelected : [])
                    }
                }
            }
            .onChange(of: selected, initial: true) { _, now in
                if let now { withAnimation { scroll.scrollTo(now) } }
            }
        }
    }
}

private struct FindStreamsTab: View {
    @Environment(\.isEnabled) private var enabled
    let tab: StreamManagement.Tab
    let selected: Bool

    var body: some View {
        HStack(spacing: 4) {
            Text(tab.title)
                .lineLimit(1)
            Image(systemName: "info.circle")
                .font(.caption)
                .opacity(tab.available ? 0 : 1)
                .accessibilityHidden(true)
        }
        .foregroundStyle(enabled && selected ? Palette.primary : Palette.muted)
        .padding(.horizontal, 12)
        .frame(minHeight: 48)
        .overlay(alignment: .bottom) { Rectangle().fill(selected ? Palette.primary : .clear).frame(height: 2) }
        .contentShape(Rectangle())
    }
}

private struct ListedRow: View {
    let streams: StreamManagement
    let listed: StreamManagement.Listed

    var body: some View {
        let row = streams.result(listed)
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                if row.action == nil {
                    StreamRowText(title: row.title, details: row.details, action: nil)
                        .accessibilityElement(children: .combine)
                } else {
                    Button { streams.browse(listed) } label: {
                        StreamRowText(title: row.title, details: row.details, action: row.action)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(row.browse)
                    .accessibilityValue(row.details)
                    .disabled(!streams.actions)
                }
                IconButton(icon: row.added ? "checkmark" : "plus", label: .addStream(title: row.title), tint: Palette.primary) {
                    streams.add(listed)
                }
                .accessibilityValue(settingsText(line: row.added ? .alreadyAdded : .notAdded).render())
                .disabled(!row.canAdd)
            }
            .frame(minHeight: 72)
            Divider()
        }
    }
}

/// A stream's title and the line below it, with what choosing it lists.
struct StreamRowText: View {
    let title: String
    let details: String
    var action: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(title)
                .font(.headline)
                .lineLimit(2)
                .multilineTextAlignment(.leading)
            HStack(alignment: .top, spacing: 4) {
                Text(details)
                    .multilineTextAlignment(.leading)
                    .frame(maxWidth: .infinity, alignment: .leading)
                if let action { Text("\(action) ›") }
            }
            .font(.caption)
        }
        .padding(.vertical, 8)
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(Rectangle())
    }
}

/// Where the page was scrolled to for each listing, so that Back returns to
/// the same place.
@MainActor
final class ListingPlaces {
    enum Move: Equatable {
        case stay
        case controls
        case offset(CGFloat)
    }

    var offset: CGFloat = 0
    private var saved: [Int64: CGFloat] = [:]
    /// The listing a tab replaced the shown one with, in place.
    private var tabbed: Int64?

    func tabbed(to listing: Int64) { tabbed = listing }

    /// Another listing is shown. One that was not shown before starts at Find
    /// streams' controls.
    func move(from old: Int64, to new: Int64) -> Move {
        saved[old] = offset
        let place = saved.removeValue(forKey: new)
        defer { tabbed = nil }
        if tabbed == new { return .stay }
        return place.map(Move.offset) ?? .controls
    }

    /// Nothing is remembered of an account's lists once its access changed.
    func forget() {
        saved = [:]
        tabbed = nil
    }
}
