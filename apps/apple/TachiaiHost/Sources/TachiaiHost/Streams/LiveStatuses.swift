import Foundation
import Observation
import TachiaiCore

/// Whether the configured Twitch channels are live, for the streams screen
/// (Android's `PickerLiveStatuses`). The core (`pickerLiveApply`) decides when
/// to check; this runs the checks it asks for with each instance's account.
/// The answers are kept while the app runs and never saved.
@MainActor
@Observable
final class LiveStatuses {
    private var state: PickerLiveState?

    @ObservationIgnored private let catalog: (String) -> TwitchCatalog
    @ObservationIgnored private let wallMs: @Sendable () -> Int64

    init(wallMs: @escaping @Sendable () -> Int64, catalog: @escaping (String) -> TwitchCatalog) {
        self.catalog = catalog
        self.wallMs = wallMs
    }

    /// Nil when the stream shows its saved availability.
    func status(_ stream: FindStreamsStream) -> PickerLiveStatus? {
        state?.entries.first { $0.instance == stream.instance && $0.stream == stream.id }?.status
    }

    /// The configured streams were read.
    func setup(_ streams: [FindStreamsStream]) {
        apply([.setup(streams: streams.map(\.picker), nowMs: wallMs())])
    }

    /// Whether the streams screen is in front, and whether Watch is.
    func visible(_ shown: Bool, watching: Bool) {
        let now = wallMs()
        apply([.watch(active: watching, nowMs: now), .shown(shown: shown, nowMs: now)])
    }

    private var canRead: Bool { state.map { pickerLiveVisible(state: $0) } ?? false }

    private func apply(_ events: [PickerLiveEvent]) {
        let applied = pickerLiveApply(state: state, events: events)
        if applied.state != state { state = applied.state }
        for request in applied.requests { Task { await check(request) } }
    }

    /// One instance's check: its login names first, then its broadcasters. A
    /// failure, or the screen being left, makes them unknown.
    private func check(_ request: PickerLiveRequest) async {
        let catalog = catalog(request.instance)
        var ids = request.ids
        for login in request.logins {
            let id = canRead ? (try? await catalog.broadcasterId(login: login)) ?? nil : nil
            if let id { ids.append(id) }
            apply([.resolved(instance: request.instance, check: request.check, login: login, id: id)])
        }
        for batch in twitchLiveBatches(ids: ids) {
            let live = canRead ? try? await catalog.live(batch) : nil
            apply([.batch(instance: request.instance, check: request.check, ids: batch, live: live, nowMs: wallMs())])
        }
        apply([.ended(instance: request.instance, check: request.check)])
    }
}
