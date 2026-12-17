import Foundation
import TachiaiCore

/// What a configured series' Episodes page shows (Android's
/// `CollectionEpisodesPage`).
public struct PickerEpisodes: Equatable, Sendable {
    public struct Row: Equatable, Sendable, Identifiable {
        public let id: CatalogResourceKey
        public let title: String
        public let duration: String?
        /// Each feed's checkbox, A before B; none for what cannot be chosen.
        public let feeds: [PickerState.Feed]
        let episode: PickerEpisode
    }

    public let title: String
    public let subtitle: String
    /// The series' groups, and the one listed.
    public let groups: [StreamManagement.Tab]
    public let group: String?
    public let rows: [Row]
    /// The lines below the episodes.
    public let lines: [String]
    /// The button below them.
    public let footer: String?
    let action: CollectionEpisodesFooter?

    /// `text` is the series' provider and `translation` translates its text
    /// for display (#643).
    @MainActor
    init(
        _ series: FindStreamsStream, provider: String?, list: SeriesEpisodes.List, assignments: PickerAssignments,
        text: ProviderTextSource? = nil, translation: ProviderTextTranslation? = nil
    ) {
        func shown(_ value: String, _ from: ProviderTextSource?) -> String { translation?.display(value, from) ?? value }
        // Text within the configured series, with its names.
        let configured = text?.forStream(series.entry.title, series.entry.key.identity)
        title = shown(series.displayTitle, text?.forStream(series.entry.title).catalogTitle(series.entry.key, series.displayTitle))
        subtitle = pickerText(line: .episodeSubtitle(provider: provider)).render()
        groups = list.groups.map { StreamManagement.Tab(id: $0.id, title: shown($0.title, configured), access: "", available: true) }
        group = list.paging.group
        rows = list.entries.map { entry in
            let episode = PickerEpisode(collection: series.entry.key, episode: entry.key, title: entry.title)
            return Row(entry, series, assignments, shown: shown(episode.displayTitle, configured?.catalogTitle(entry.key, episode.displayTitle)))
        }
        let paging = list.paging
        lines = collectionEpisodesLines(
            loading: paging.loading, loaded: paging.loaded, empty: rows.isEmpty, status: nil, failure: list.failure
        ).map { $0.render() }
        action = collectionEpisodesFooter(
            loading: paging.loading, failed: paging.failed, more: paging.more, listed: !rows.isEmpty)
        footer = action.map { collectionEpisodesFooterText(footer: $0).render() }
    }
}

extension PickerEpisodes.Row {
    fileprivate init(_ entry: FindStreamsEntry, _ series: FindStreamsStream, _ assignments: PickerAssignments, shown: String) {
        let episode = PickerEpisode(collection: series.entry.key, episode: entry.key, title: entry.title)
        id = entry.key
        self.episode = episode
        title = shown
        duration = entry.durationSeconds.flatMap { catalogDuration(seconds: $0) }.map { catalogDurationText(duration: $0).render() }
        feeds = episodeChoiceProblem(choice: EpisodeChoice(episode)) != nil ? [] : FeedSide.both.map { side in
            let held = assignments.slot(side)
            // A new title from the provider keeps the row checked.
            let selected = held?.choice == series.choice && held?.episode?.collection == episode.collection
                && held?.episode?.episode == episode.episode
            return PickerState.Feed(
                side: side, selected: selected, label: pickerText(line: .assign(title: shown, feed: side.letter)).render())
        }
    }
}

extension PickerEpisode {
    var displayTitle: String { configuredStreamDisplayTitle(resource: episode, title: title) }
}

extension FindStreamsStream {
    var choice: PickerChoice { PickerChoice(stream: id, instance: instance) }
}
