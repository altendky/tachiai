import SwiftUI
import TachiaiCore
import TachiaiHost

/// A configured series' episodes, newest first, in the streams' place
/// (Android's `CollectionEpisodesPage`). What is chosen here is chosen for the
/// series; nothing is added to the configured streams.
struct EpisodesPage: View {
    @Environment(\.television) private var television
    let picker: PickerModel
    let stream: PickerState.Stream
    let episodes: PickerEpisodes
    /// The streams screen's focus on a TV.
    let focus: FocusState<PickerFocus?>.Binding
    /// Unset: the screen around it scrolls.
    var scrolls = true
    let back: () -> Void
    /// TV: the button below the episodes had the focus last.
    @State private var footerFocused = false

    var body: some View {
        Group {
            if scrolls { ScrollView { list } } else { list }
        }
        .onAppear { picker.openEpisodes(of: stream) }
        .onDisappear { picker.closeEpisodes() }
        // TV: the page opens with Back focused, as on Android TV.
        .task { if television { focus.wrappedValue = .back } }
        .onChange(of: focus.wrappedValue) { _, now in if let now { footerFocused = now == .footer } }
        // TV: the button below stays while loading, so it keeps the focus; once
        // it goes after the last page, the last episode takes it.
        .onChange(of: episodes.footer == nil) { _, gone in
            guard television, gone, footerFocused, let last = episodes.rows.last, let feed = last.feeds.first else { return }
            focus.wrappedValue = .episode(last.id, feed.id)
        }
    }

    private var list: some View {
        LazyVStack(alignment: .leading, spacing: 8) {
            heading
            if !episodes.groups.isEmpty {
                FindStreamsTabs(tabs: episodes.groups, selected: episodes.group) { picker.select($0, of: stream) }
            }
            ForEach(episodes.rows) { row in
                PickerRow(
                    feeds: row.feeds, focus: focus, target: { .episode(row.id, $0) },
                    assign: { picker.assign(row, of: stream, to: $0, checked: $1) }
                ) {
                    VStack(alignment: .leading, spacing: 0) {
                        Text(row.title)
                            .font(.headline)
                        if let duration = row.duration { Text(duration).font(.caption) }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                .padding(.leading, 12)
            }
            ForEach(episodes.lines, id: \.self) { Text($0).announces($0) }
            if let footer = episodes.footer {
                ActionButton(title: footer) { picker.more(of: stream) }
                    .tvFocus(focus, .footer)
                    #if os(tvOS)
                    // Reached from the A/B buttons at the other side.
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .focusSection()
                    #endif
            }
        }
    }

    private var heading: some View {
        HStack(spacing: 8) {
            ActionButton(title: pickerText(line: .back).render(), action: back)
                .tvFocus(focus, .back)
            VStack(alignment: .leading, spacing: 0) {
                Text(episodes.title)
                    .font(.headline)
                    .lineLimit(1)
                    .accessibilityAddTraits(.isHeader)
                Text(episodes.subtitle)
                    .font(.caption)
                    .lineLimit(1)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        #if os(tvOS)
        .focusSection()
        #endif
    }
}
