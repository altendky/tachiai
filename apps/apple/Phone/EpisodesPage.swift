import SwiftUI
import TachiaiCore
import TachiaiHost

/// A configured series' episodes, newest first, in the streams' place
/// (Android's `CollectionEpisodesPage`). What is chosen here is chosen for the
/// series; nothing is added to the configured streams.
struct EpisodesPage: View {
    let picker: PickerModel
    let stream: PickerState.Stream
    let episodes: PickerEpisodes
    /// Unset: the screen around it scrolls.
    var scrolls = true
    let back: () -> Void

    var body: some View {
        Group {
            if scrolls { ScrollView { list } } else { list }
        }
        .onAppear { picker.openEpisodes(of: stream) }
        .onDisappear { picker.closeEpisodes() }
    }

    private var list: some View {
        LazyVStack(alignment: .leading, spacing: 8) {
            heading
            if !episodes.groups.isEmpty {
                FindStreamsTabs(tabs: episodes.groups, selected: episodes.group) { picker.select($0, of: stream) }
            }
            ForEach(episodes.rows) { row in
                PickerRow(feeds: row.feeds, assign: { picker.assign(row, of: stream, to: $0, checked: $1) }) {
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
            }
        }
    }

    private var heading: some View {
        HStack(spacing: 8) {
            ActionButton(title: pickerText(line: .back).render(), action: back)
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
    }
}
