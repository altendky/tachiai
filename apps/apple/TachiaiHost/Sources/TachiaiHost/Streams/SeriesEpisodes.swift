import Foundation
import Observation
import TachiaiCore

/// The episodes of the configured series, newest first, for the streams screen
/// (Android's `PickerCollectionEpisodes`). The core says which page is read and
/// what it lists. Lists that were read stay while the app runs. Each page and
/// replay-length read also goes to `record` for the provider-data store
/// (#1995).
@MainActor
@Observable
final class SeriesEpisodes {
    /// A series of one provider instance.
    private struct Series: Hashable {
        let instance: String
        let key: CatalogResourceKey

        init(_ stream: FindStreamsStream) { (instance, key) = (stream.instance, stream.entry.key) }
    }

    struct List {
        var paging = CollectionEpisodesPaging(
            keys: [], loading: false, appending: false, loaded: false, more: false, failed: false, groups: [], group: nil,
            cursor: nil, request: 0)
        var entries: [FindStreamsEntry] = []
        var groups: [FindStreamsGroup] = []
        var failure: String?
    }

    /// A series' own catalog, which continues only its own list.
    private struct Reading {
        let catalog: any StreamCatalog
        var query: FindStreamsQuery
        var task: Task<Void, Never>?
    }

    private var lists: [Series: List] = [:]

    @ObservationIgnored private let lengths: ReplayLengths
    @ObservationIgnored private let catalog: (String) -> any StreamCatalog
    @ObservationIgnored private let record: (_ instance: String, _ reads: [ProviderDataRead]) -> Void
    @ObservationIgnored private let wallMs: @Sendable () -> Int64
    @ObservationIgnored private var readings: [Series: Reading] = [:]
    /// The series whose list is on screen. Broadcasts' lengths are read only
    /// for that one.
    @ObservationIgnored private var shown: Series?
    /// The broadcasts whose length was asked for since a list was loaded.
    @ObservationIgnored private var tried: Set<CatalogResourceKey> = []
    @ObservationIgnored private var lengthRead: Task<Void, Never>?

    /// `catalog` opens an instance's catalog.
    init(
        lengths: ReplayLengths, record: @escaping (_ instance: String, _ reads: [ProviderDataRead]) -> Void = { _, _ in },
        wallMs: @escaping @Sendable () -> Int64, catalog: @escaping (String) -> any StreamCatalog
    ) {
        self.lengths = lengths
        self.record = record
        self.wallMs = wallMs
        self.catalog = catalog
    }

    func list(_ stream: FindStreamsStream) -> List { lists[Series(stream)] ?? List() }

    /// Reads the newest page, or with `more` the next one.
    func load(_ stream: FindStreamsStream, more: Bool) { request(Series(stream), .load(more: more)) }

    /// Lists another of the series' groups.
    func select(_ group: String, of stream: FindStreamsStream) { request(Series(stream), .selectGroup(group: group)) }

    /// The series' list came on screen.
    func appeared(_ stream: FindStreamsStream) {
        let list = list(stream)
        shown = Series(stream)
        if !list.paging.loaded, !list.paging.loading { load(stream, more: false) } else { readLengths() }
    }

    /// No list is on screen.
    func disappeared() {
        shown = nil
        lengthRead?.cancel()
    }

    // MARK: Pages

    private func apply(_ series: Series, _ event: CollectionEpisodesEvent) -> CollectionEpisodesOutcome? {
        let applied = collectionEpisodesApply(state: lists[series]?.paging, events: [event])
        lists[series, default: List()].paging = applied.state
        return applied.outcomes.first
    }

    private func request(_ series: Series, _ event: CollectionEpisodesEvent) {
        guard case .read(let request, let cursor, let group, let cleared)? = apply(series, event) else { return }
        if cursor == nil { tried = [] }
        // The list comes before its broadcasts' lengths.
        lengthRead?.cancel()
        if cleared { lists[series]?.entries = [] }
        lists[series]?.failure = nil
        var reading = readings[series]
            ?? Reading(catalog: catalog(series.instance), query: FindStreamsQuery(
                collection: nil, search: nil, parent: series.key, newest: true, group: nil))
        // A next page continues the query that the first one answered.
        if cursor == nil { reading.query.group = group }
        reading.task?.cancel()
        reading.task = Task { [catalog = reading.catalog, query = reading.query] in
            let answer: Result<ListingPage, CatalogRefusal>
            do throws(CatalogRefusal) {
                answer = .success(try await catalog.browse(query, cursor: cursor))
            } catch { answer = .failure(error) }
            answered(series, request, answer)
        }
        readings[series] = reading
    }

    private func answered(_ series: Series, _ request: Int64, _ answer: Result<ListingPage, CatalogRefusal>) {
        switch answer {
        case .success(let page):
            let readAtMs = wallMs()
            record(
                series.instance,
                page.entries.filter { $0.key.provider == series.key.provider }.compactMap { $0.providerData(series.instance) }
                    .map { providerDataListed(entry: $0, readAtMs: readAtMs) })
            let event = CollectionEpisodesEvent.page(
                request: request, keys: page.entries.map(\.key), nextCursor: page.nextCursor, groups: page.groups.map(\.id),
                group: page.group)
            guard case .listed(let sources)? = apply(series, event) else { return }
            let before = lists[series]?.entries ?? []
            lists[series]?.entries = sources.map {
                switch $0 {
                case .previous(let index): before[Int(index)]
                case .page(let index): withLength(page.entries[Int(index)])
                }
            }
            lists[series]?.groups = page.groups
            readLengths()
        case .failure(let refusal):
            guard apply(series, .failed(request: request)) == .failureShown else { return }
            // The next read starts with a catalog of its own.
            readings[series] = nil
            lists[series]?.failure = collectionEpisodesFailureText(
                failure: collectionEpisodesFailure(failure: refusal.failure)).render()
        }
    }

    // MARK: Replay lengths

    private func withLength(_ entry: FindStreamsEntry) -> FindStreamsEntry {
        guard let seconds = lengths[entry.key] else { return entry }
        var entry = entry
        entry.durationSeconds = seconds
        return entry
    }

    /// Reads the real lengths of the shown list's broadcasts, some at a time.
    private func readLengths() {
        guard let shown, let list = lists[shown], list.paging.loaded, !list.paging.loading, let catalog = readings[shown]?.catalog
        else { return }
        let asked = replayLengthNext(
            candidates: list.entries.map {
                ReplayLengthCandidate(key: $0.key, known: lengths[$0.key] != nil, tried: tried.contains($0.key))
            }
        ).map { list.entries[Int($0)].key }
        guard !asked.isEmpty else { return }
        tried.formUnion(asked)
        lengthRead = Task {
            var outcome = ReplayLengthOutcome.notSent
            if !Task.isCancelled {
                do throws(CatalogRefusal) {
                    let found = try await catalog.replayLengths(asked)
                    record(
                        shown.instance,
                        providerDataReplayLengths(
                            instance: shown.instance,
                            lengths: found.map { StreamReplayLength(resource: Resource($0.key), seconds: $0.seconds) },
                            readAtMs: wallMs()))
                    lengths.record(replayLengthAccepted(asked: asked, found: found).map { found[Int($0)] })
                    lists = lists.mapValues {
                        var list = $0
                        list.entries = list.entries.map(withLength)
                        return list
                    }
                    outcome = .read
                } catch { outcome = .failed(failure: error.failure) }
            }
            let finish = replayLengthFinish(outcome: outcome, current: !Task.isCancelled)
            switch finish.retry {
            case .stayTried: break
            case .unknown: tried.subtract(asked.filter { lengths[$0] == nil })
            case .all: tried.subtract(asked)
            }
            if finish.nextPage { readLengths() }
        }
    }
}
