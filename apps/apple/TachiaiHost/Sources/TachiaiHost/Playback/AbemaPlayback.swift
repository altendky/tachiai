import Foundation
import TachiaiCore

/// Prepares a chosen ABEMA episode's media (Android's
/// `CachedPrototypeAbemaSession`) and serves it to AVPlayer through the app's
/// own gateway. The playlists, the segments and their key are in memory only
/// while the player reads them.
public actor AbemaPlayback {
    /// Nothing of the episode's address.
    private struct Prepared {
        let atMs: Int64
        let expiresAtMs: Int64
        let timeline: String?
    }

    /// One provider instance's.
    private let episodes: @Sendable (String) -> AbemaEpisodes
    private let records: RecordStore
    private let clock: AccountClock
    /// The newest preparation of each episode.
    private var prepared: [String: Prepared] = [:]

    init(records: RecordStore, clock: AccountClock, episodes: @escaping @Sendable (String) -> AbemaEpisodes) {
        self.episodes = episodes
        self.records = records
        self.clock = clock
    }

    /// `configure` gives the gateway's requests the feed's route.
    public func media(
        for stream: ChosenStream, configure: @Sendable (URLSessionConfiguration) -> Void = { _ in }
    ) async throws(FeedRefusal) -> FeedMedia {
        // ABEMA's channels and broadcasts do not play here yet (#1646).
        guard case .abemaEpisode = stream.feed.playback else { throw FeedRefusal(.unsupportedMedia) }
        let episode = stream.feed.resource.identity
        try await requireSystemNetwork(stream.instance)
        let atMs = clock.wallMs()
        let source = try await episodes(stream.instance).source(episode)
        // The provider's route may have changed meanwhile.
        try await requireSystemNetwork(stream.instance)
        guard let address = URL(string: source.address) else { throw FeedRefusal(.preparationFailed) }
        prepared[episode] = Prepared(atMs: atMs, expiresAtMs: source.expiresAtMs, timeline: source.timeline)
        let playlist = source.address
        let gateway = LiveGateway(address, kind: .replay, keys: .aes128, configure: configure) { url, _ in
            abemaHlsRequestVerdict(url: url.absoluteString, playlist: playlist) == .allowed
        }
        guard let local = try? await gateway.start() else { throw FeedRefusal(.playerFailed) }
        return FeedMedia(address: local, kind: .replay, gateway: gateway)
    }

    /// ABEMA's requests do not use a saved route yet (#1646). An episode of a
    /// provider that has one is refused, not played over the phone's network.
    private func requireSystemNetwork(_ instance: String) async throws(FeedRefusal) {
        let route = try? await records.providers().instances.first { $0.id == instance }?.routes.first
        if route == .system { return }
        let named: FailureRoute? = if case .saved(_, let name?)? = route { .imported(title: name) } else { nil }
        throw FeedRefusal(providerStartupFeedFailure(provider: .abema, startup: nil, route: named))
    }

    /// Whether the episode is still free, asked again while it plays.
    public func available(_ stream: ChosenStream) -> Bool {
        guard let prepared = prepared[stream.feed.resource.identity] else { return false }
        return abemaFreeWindowOpen(
            expiresAtMs: prepared.expiresAtMs, preparedAtMs: prepared.atMs, nowMs: clock.wallMs())
    }

    /// Where the episode's pictures are, once it is prepared.
    func timeline(_ episode: String) -> String? { prepared[episode]?.timeline }
}

/// An ABEMA episode's seek previews (Android's `AbemaTimelineThumbnails.kt`).
/// Their addresses and layout are the core's.
public struct AbemaScrubPreviews: ScrubPreviewSource {
    private let episode: String
    private let playback: AbemaPlayback
    private let files: any PublicFiles

    /// Nil for a stream that is not an ABEMA episode.
    public init?(_ stream: ChosenStream, playback: AbemaPlayback, files: any PublicFiles) {
        guard case .abemaEpisode = stream.feed.playback else { return nil }
        episode = stream.feed.resource.identity
        self.playback = playback
        self.files = files
    }

    public func layout() async -> ScrubSheetGeometry? {
        await playback.timeline(episode) == nil ? nil : abemaTimelineGeometry()
    }

    public func sheet(_ index: Int) async -> Data? {
        guard let prefix = await playback.timeline(episode),
            let url = abemaTimelineSheetUrl(prefix: prefix, index: Int32(clamping: index)),
            abemaTimelineSpriteAllowed(prefix: prefix, url: url)
        else { return nil }
        return await files.read(url, limit: Int(abemaTimelineLimits().sheetBytes), accept: "image/*")
    }
}
