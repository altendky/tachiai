import SwiftUI
import TachiaiCore
import TachiaiHost

/// Find streams, below the configured streams: the account's lists, a search
/// and the listing of the page's step (Android's `StreamManagementScreen`).
struct FindStreamsSection: View {
    @Bindable var streams: StreamManagement
    let step: Int
    let places: ListingPlaces

    var body: some View {
        let shown = streams.listing(at: step)
        VStack(alignment: .leading, spacing: 0) {
            VStack(alignment: .leading, spacing: 0) {
                SettingsSection(title: settingsText(line: .findStreams).render(), help: streams.findHelp)
                FindStreamsTabs(tabs: streams.tabs, selected: streams.selectedTab) { places.select(tab: $0, in: streams) }
                    .disabled(!streams.canSelectTab)
                if streams.offersSearch { search }
            }
            .padding(.bottom, 12)
            .measured(in: ListingPlace.page) { places.controls(at: $0.minY) }
            LazyVStack(alignment: .leading, spacing: 0) {
                Color.clear
                    .frame(height: 0)
                    .onAppear { streams.appeared(shown) }
                    .id(shown.id)
                heading(shown)
                groups(shown)
                if let empty = streams.empty(shown) { Text(empty) }
                ForEach(streams.entries(shown)) { listed in
                    ListedRow(streams: streams, listed: listed)
                        .onAppear { streams.appeared(listed) }
                }
                if let end = streams.end(shown) { ending(end) }
            }
        }
    }

    private var search: some View {
        HStack(spacing: 0) {
            TextField(settingsText(line: .searchStreams).render(), text: $streams.searched)
                #if !os(tvOS)
                .textFieldStyle(.roundedBorder)
                #endif
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .submitLabel(.search)
                .onSubmit { streams.search(streams.searched) }
                .disabled(!streams.canTypeSearch)
                .limited($streams.searched, to: Int(catalogLimits().searchUnits))
            IconButton(icon: "magnifyingglass", label: .searchStreams) { streams.search(streams.searched) }
                .disabled(!streams.canSearch(streams.searched))
        }
        .televisionRow()
    }

    @ViewBuilder
    private func heading(_ shown: FindStreamsListing) -> some View {
        if let heading = streams.heading(shown) {
            HStack(spacing: 0) {
                if let back = shown.backLabel {
                    IconButton(icon: "chevron.backward", label: back) { streams.back() }
                }
                Text(heading)
                    .font(.title3)
                    .accessibilityAddTraits(.isHeader)
            }
            .televisionRow()
        }
    }

    /// A parent's provider groups, in the lists' style.
    @ViewBuilder
    private func groups(_ shown: FindStreamsListing) -> some View {
        let groups = streams.groups(shown)
        if !groups.isEmpty {
            FindStreamsTabs(tabs: groups, selected: shown.group) { places.select(group: $0, in: streams) }
                .disabled(!streams.canSelectGroup)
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
                        .televisionRow()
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
struct FindStreamsTabs: View {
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
                            #if os(tvOS)
                            // The tab's own text and underline, without tvOS's
                            // platter in the app's tint over them; focused,
                            // tvOS lifts it onto its own platter.
                            .buttonStyle(.plain)
                            #endif
                    }
                }
            }
            #if os(tvOS)
            // One group, reached from anywhere above or below, as Android TV's
            // tab row is.
            .focusSection()
            #endif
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
            .televisionRow()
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

/// Takes the page to where its `ListingPlaces` says, and tells them how far it
/// is scrolled. Around the page's whole content.
struct ListingPlace: ViewModifier {
    static let page = "listing-page"
    static let screen = "listing-screen"
    static let place = "listing-place"

    let places: ListingPlaces
    /// How much of the page the screen shows.
    let height: CGFloat

    func body(content: Content) -> some View {
        content
            .frame(maxWidth: .infinity, minHeight: places.leastHeight(height).map { CGFloat($0) }, alignment: .topLeading)
            .coordinateSpace(name: Self.page)
            .measured(in: Self.screen) { places.scrolled(to: -$0.minY) }
            .overlay(alignment: .top) {
                VStack(spacing: 0) {
                    Color.clear.frame(height: places.place)
                    Color.clear.frame(height: 1).id(Self.place)
                }
                .frame(width: 1)
                .allowsHitTesting(false)
                .accessibilityHidden(true)
            }
    }
}

extension View {
    /// Reports the view's frame in a named space, at first and as it changes.
    fileprivate func measured(in space: String, _ report: @escaping (CGRect) -> Void) -> some View {
        background {
            GeometryReader { area in
                Color.clear.onChange(of: area.frame(in: .named(space)), initial: true) { _, now in report(now) }
            }
        }
    }
}
