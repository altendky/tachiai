import Foundation
import Observation
import TachiaiCore

/// The streams screen: the saved providers and streams, the feeds' choices
/// and which channels are live (the picker's part of Android's
/// `PrototypeActivity`).
@MainActor
@Observable
public final class PickerModel {
    private var setup = PickerState.Setup()
    private var assignments = PickerAssignments(a: nil, b: nil)
    /// Why the choices could not be read or saved.
    private var choices: String?
    private let live: LiveStatuses
    /// What an ended viewer left behind, which holds the next one.
    public let recovery = PlaybackRecovery()
    private let series: SeriesEpisodes

    @ObservationIgnored private let records: RecordStore
    @ObservationIgnored private let failures: Failures
    /// Translates provider text for display (#643).
    @ObservationIgnored private let translation: ProviderTextTranslation?
    @ObservationIgnored private var reads = 0
    /// The saved choices were read, and stand until the user changes them.
    @ObservationIgnored private var restored = false
    @ObservationIgnored private var changes = 0
    @ObservationIgnored private var saving: Task<Void, Never>?
    /// The last change could not be saved.
    @ObservationIgnored private var unsaved = false

    init(
        records: RecordStore, live: LiveStatuses, series: SeriesEpisodes, failures: Failures = .none,
        translation: ProviderTextTranslation? = nil
    ) {
        self.translation = translation
        self.failures = failures
        self.records = records
        self.live = live
        self.series = series
    }

    public var state: PickerState {
        PickerState(
            setup, assignments: assignments, choices: choices, block: recovery.block, live: live.status, text: translation)
    }

    /// Reads the saved setup again, and the choices the first time.
    public func refresh() async {
        reads += 1
        let read = reads
        var saved: Result<ViewerSelection?, any Error>?
        if !restored {
            do { saved = .success(try await records.selection()) } catch { saved = .failure(error) }
        }
        let setup: PickerState.Setup?
        do { setup = try await readSetup() } catch {
            setup = nil
            if reads == read { failures.report(.providerSetupRead, settings: error) }
        }
        guard reads == read else { return }
        if let saved { restore(saved) }
        guard let setup else {
            // What was read before stays; the first time the model's default
            // instances are listed below the message, as on Android.
            self.setup.registry = self.setup.registry ?? providerRegistryUncommittedDefault()
            self.setup.ready = false
            return
        }
        self.setup = setup
        live.setup(setup.streams)
        // A choice whose stream is gone leaves its feed empty.
        let applied = pickerAssignmentsApply(state: assignments, events: [.setupRead(streams: setup.streams.map(\.picker))])
        guard applied.state != assignments else { return }
        if case .failure = saved { assignments = applied.state } else { choose(applied.state) }
    }

    /// Chooses the stream for a feed, or with `checked` unset empties the feed.
    public func assign(_ stream: PickerState.Stream, to side: FeedSide, checked: Bool) {
        choose(
            pickerAssignmentsApply(state: assignments, events: [.assign(side: side, choice: stream.choice, checked: checked)])
                .state)
    }

    // MARK: A series' episodes

    /// What the stream's Episodes page shows; nil once the stream is gone or
    /// lists none.
    public func episodes(of stream: PickerState.Stream) -> PickerEpisodes? {
        guard let series = configured(stream) else { return nil }
        let instance = setup.registry?.instances.first { $0.id == stream.choice.instance }
        return PickerEpisodes(
            series, provider: instance?.inlineName, list: self.series.list(series), assignments: assignments,
            text: instance.map { ProviderTextSource(service: $0.service, instance: $0.id) }, translation: translation)
    }

    /// The page is on screen. It reads the newest episodes the first time.
    public func openEpisodes(of stream: PickerState.Stream) {
        if let stream = configured(stream) { series.appeared(stream) }
    }

    /// The page left the screen.
    public func closeEpisodes() { series.disappeared() }

    public func select(_ group: String, of stream: PickerState.Stream) {
        if let stream = configured(stream) { series.select(group, of: stream) }
    }

    /// Does what the button below the episodes says.
    public func more(of stream: PickerState.Stream) {
        guard let action = episodes(of: stream)?.action, let stream = configured(stream) else { return }
        switch action {
        case .retry: series.load(stream, more: false)
        case .more: series.load(stream, more: true)
        case .loading, .loadingMore: break
        }
    }

    /// Chooses an episode for a feed, or with `checked` unset empties the feed.
    public func assign(_ row: PickerEpisodes.Row, of stream: PickerState.Stream, to side: FeedSide, checked: Bool) {
        let event = PickerAssignmentEvent.assignEpisode(
            side: side, choice: stream.choice, episode: row.episode, checked: checked)
        choose(pickerAssignmentsApply(state: assignments, events: [event]).state)
    }

    private func configured(_ stream: PickerState.Stream) -> FindStreamsStream? {
        setup.streams.first { $0.choice == stream.choice && pickerCollectionEpisodes(resource: $0.entry.key) }
    }

    /// Whether the streams screen is in front, and whether Watch is.
    public func visible(_ shown: Bool, watching: Bool) { live.visible(shown, watching: watching) }

    private func restore(_ saved: Result<ViewerSelection?, any Error>) {
        guard !restored else { return }
        restored = true
        guard changes == 0 else { return }
        switch saved {
        case .success(let selection): if let selection { assignments = PickerAssignments(selection) }
        case .failure: choices = playbackNoticeText(notice: .choicesUnreadable).render()
        }
    }

    private func readSetup() async throws -> PickerState.Setup {
        let registry = try await records.providers()
        var streams: [FindStreamsStream] = []
        for instance in registry.instances where serviceKey(instance.service) != nil {
            streams += try await ConfiguredStreamStore(instance, records: records).read().shown
        }
        return PickerState.Setup(registry: registry, streams: streams, ready: true)
    }

    /// Saves each change after the one before it.
    private func choose(_ next: PickerAssignments) {
        assignments = next
        changes += 1
        saving = Task { [saving, changes] in
            await saving?.value
            let saved = (try? await records.save(next)) != nil
            guard self.changes == changes else { return }
            unsaved = !saved
            choices = saved ? nil : playbackNoticeText(notice: .choicesUnsaved).render()
        }
    }

    /// Waits for the choices to be saved.
    func settled() async { await saving?.value }

    /// The app is about to end: tries once more to save what could not be.
    func finish() async {
        await settled()
        if unsaved { choose(assignments) }
        await settled()
        await recovery.saved()
    }
}
