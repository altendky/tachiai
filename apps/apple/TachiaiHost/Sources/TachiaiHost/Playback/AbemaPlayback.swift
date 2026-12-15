import Foundation
import TachiaiCore

/// Prepares a chosen ABEMA episode, live channel or broadcast slot's media
/// (Android's `CachedPrototypeAbemaSession`) and serves it to AVPlayer through
/// the app's own gateway. The playlists, the segments and their key are in
/// memory only while the player reads them. A channel's or a slot's DASH
/// stream is served as HLS and decrypted in memory (#1733, #1747).
public actor AbemaPlayback {
    /// Nothing of the episode's address.
    private struct Prepared {
        let atMs: Int64
        let expiresAtMs: Int64
        let timeline: String?
    }

    /// A channel's preparation, until its gateway takes it.
    private final class Handoff<Value: Sendable>: @unchecked Sendable {
        private let lock = NSLock()
        private var value: Value?
        func put(_ new: Value) { lock.withLock { value = new } }
        func take() -> Value? { lock.withLock { defer { value = nil }; return value } }
    }

    private let episodes: AbemaEpisodes
    private let channels: AbemaLiveChannels?
    private let routes: ProviderRoutes
    private let clock: AccountClock
    /// The newest preparation of each episode, and of each slot's catch-up.
    private var prepared: [String: Prepared] = [:]

    init(episodes: AbemaEpisodes, channels: AbemaLiveChannels? = nil, routes: ProviderRoutes, clock: AccountClock) {
        self.episodes = episodes
        self.channels = channels
        self.routes = routes
        self.clock = clock
    }

    /// The preparation, the playlists, the segments and the key all use the
    /// provider's route until the feed is closed.
    public func media(for stream: ChosenStream) async throws(FeedRefusal) -> FeedMedia {
        switch stream.feed.playback {
        case .abemaChannel, .abemaSlot:
            guard let channels else {
                Self.playbackNotes("NO_CHANNELS")
                throw FeedRefusal(.unsupportedMedia)
            }
            return try await channel(stream, channels)
        case .abemaEpisode: break
        default: throw FeedRefusal(.unsupportedMedia)
        }
        let episode = stream.feed.resource.identity
        return try await routes.playback(
            stream.instance, service: .abema,
            prepare: { path async throws(FeedRefusal) in
                // The preparation's own requests share their connections (#1749).
                let path = path.sharingConnections()
                defer { path.connections?.end() }
                let atMs = clock.wallMs()
                let source = try await episodes.source(episode, through: path)
                guard let address = URL(string: source.address) else { throw FeedRefusal(.preparationFailed) }
                await remember(episode, Prepared(atMs: atMs, expiresAtMs: source.expiresAtMs, timeline: source.timeline))
                return FeedMedia(address: address, kind: .replay)
            },
            serve: { media, path async throws(FeedRefusal) in
                let playlist = media.address.absoluteString
                // A closed route has no proxies; its feed is not served.
                guard let proxies = try? path.proxies() else { throw ProviderRoutes.refusal(.abema, nil) }
                let gateway = LiveGateway(
                    media.address, kind: .replay, keys: .aes128, configure: { $0.proxyConfigurations = proxies }, reads: Self.reads
                ) { Self.allows($0, $1, of: playlist) }
                guard let local = try? await gateway.start() else { throw FeedRefusal(.playerFailed) }
                return FeedMedia(address: local, kind: .replay, gateway: gateway)
            })
    }

    /// A live channel (#1733) or a broadcast slot (#1747): ABEMA's DASH
    /// stream, which the gateway serves as HLS, decrypting its segments in
    /// memory with the stream's key. A slot on air plays its live channel; a
    /// finished one's catch-up plays as a replay while its window is open.
    private func channel(_ stream: ChosenStream, _ channels: AbemaLiveChannels) async throws(FeedRefusal) -> FeedMedia {
        let identity = stream.feed.resource.identity
        let slot = stream.feed.playback == .abemaSlot
        let handoff = Handoff<AbemaChannelSource>()
        #if DEBUG
        let began = clock.monotonicMs()
        #endif
        return try await routes.playback(
            stream.instance, service: .abema,
            prepare: { path async throws(FeedRefusal) in
                // The preparation's own requests share their connections (#1749).
                let path = path.sharingConnections()
                defer { path.connections?.end() }
                let atMs = clock.wallMs()
                let source: AbemaChannelSource
                if slot {
                    source = try await channels.source(slot: identity, through: path)
                } else {
                    source = try await channels.source(identity, through: path)
                }
                guard let address = URL(string: source.manifest) else {
                    Self.playbackNotes("NO_ADDRESS")
                    throw FeedRefusal(.preparationFailed)
                }
                await remember(
                    identity,
                    source.catchUp.map { Prepared(atMs: atMs, expiresAtMs: $0.expiresAtMs, timeline: $0.timeline) })
                handoff.put(source)
                return FeedMedia(address: address, kind: source.catchUp?.ended == true ? .replay : .live)
            },
            serve: { media, path async throws(FeedRefusal) in
                #if DEBUG
                Self.sourceNotes(abemaStartPreparedNote(elapsedMs: clock.monotonicMs() - began))
                #endif
                guard let source = handoff.take() else {
                    Self.playbackNotes("NO_SOURCE")
                    throw FeedRefusal(.preparationFailed)
                }
                // A closed route has no proxies; its feed is not served.
                guard let proxies = try? path.proxies() else {
                    Self.playbackNotes("NO_PROXIES")
                    throw ProviderRoutes.refusal(.abema, nil)
                }
                // The licence covers these key IDs: a refresh that names others
                // is refused, as on Android.
                guard let refreshes = AbemaManifestRefreshes(source.keyIds) else {
                    Self.playbackNotes("NO_REFRESHES")
                    throw FeedRefusal(.unsupportedMedia)
                }
                let manifest = source.manifest
                let gateway = LiveGateway(
                    dash: DashFeed(
                        manifest: media.address, admission: .abema, keys: source.keys, accepts: refreshes.accepts,
                        first: source.first),
                    kind: media.kind, configure: { $0.proxyConfigurations = proxies }, notes: Self.gatewayNotes
                ) { Self.allows($0, $1, ofManifest: manifest) }
                guard let local = try? await gateway.start() else {
                    Self.playbackNotes("NO_START")
                    gateway.close()
                    throw FeedRefusal(.playerFailed)
                }
                return FeedMedia(address: local, kind: media.kind, gateway: gateway)
            })
    }

    /// Whether a channel's or a slot's gateway may ask for `address`: the
    /// manifest itself, and the files it declares (#1733, #1747).
    static func allows(_ address: URL, _ request: GatewayRequest, ofManifest manifest: String) -> Bool {
        switch request {
        case .playlist: address.absoluteString == manifest
        case .segment: abemaDeclaredMediaVerdict(url: address.absoluteString, manifest: manifest) == .allowed
        case .key: false
        }
    }

    /// Told, as names, why a live channel's gateway, preparation or playback
    /// refused it: closed names and at most an HTTP status, never an address,
    /// key ID, key, token or media. Only a Debug build writes them (#1733).
    static var gatewayNotes: @Sendable (String) -> Void {
        #if DEBUG
        return note("LIVE_GATEWAY")
        #else
        return { _ in }
        #endif
    }

    static var sourceNotes: @Sendable (String) -> Void {
        #if DEBUG
        return note("LIVE_SOURCE")
        #else
        return { _ in }
        #endif
    }

    /// Told how long each step of a channel's or a slot's preparation took,
    /// and how its own requests got their connections, as the core names
    /// them (#1749): names and milliseconds only.
    static var stepNotes: @Sendable (AbemaStartStep, Int64) -> Void {
        #if DEBUG
        let note = sourceNotes
        return { note(abemaStartStepNote(step: $0, elapsedMs: $1)) }
        #else
        return { _, _ in }
        #endif
    }

    static var requestNotes: @Sendable (AbemaStartStep, AbemaRequestTiming) -> Void {
        #if DEBUG
        let note = sourceNotes
        return { note(abemaStartRequestNote(step: $0, timing: $1)) }
        #else
        return { _, _ in }
        #endif
    }

    private static var playbackNotes: @Sendable (String) -> Void {
        #if DEBUG
        return note("LIVE_PLAYBACK")
        #else
        return { _ in }
        #endif
    }

    #if DEBUG
    private static func note(_ event: String) -> @Sendable (String) -> Void {
        { AbemaLog.write(diagnosticEventLine(tag: .abemaPlayback, event: event, fields: []) + " \($0)") }
    }
    #endif

    /// Whether the gateway may ask for `address`, for an episode with this
    /// playlist.
    static func allows(_ address: URL, _ request: GatewayRequest, of playlist: String) -> Bool {
        abemaHlsRequestVerdict(url: address.absoluteString, playlist: playlist, key: request == .key) == .allowed
    }

    /// Told each playlist the provider sends. Only a Debug build looks at one
    /// (#1710).
    private static var reads: @Sendable (URL, String) -> Void {
        #if DEBUG
        return AbemaPlaylistNotes().read
        #else
        return { _, _ in }
        #endif
    }

    private func remember(_ episode: String, _ preparation: Prepared?) { prepared[episode] = preparation }

    /// Whether the episode or a slot's catch-up is still free, asked again
    /// while it plays. A live channel, and a slot playing its, has no free
    /// window.
    public func available(_ stream: ChosenStream) -> Bool {
        switch stream.feed.playback {
        case .abemaChannel: return channels != nil
        case .abemaSlot where prepared[stream.feed.resource.identity] == nil: return channels != nil
        default: break
        }
        guard let prepared = prepared[stream.feed.resource.identity] else { return false }
        return abemaFreeWindowOpen(
            expiresAtMs: prepared.expiresAtMs, preparedAtMs: prepared.atMs, nowMs: clock.wallMs())
    }

    /// Where the episode's or the catch-up's pictures are, once it is
    /// prepared.
    func timeline(_ episode: String) -> String? { prepared[episode]?.timeline }
}

/// Whether each refresh of a live channel's manifest may replace the one
/// playing: the core's rules for the key IDs its one licence covers
/// (Android's `AbemaManifestTransitionPolicy`). Asked in order.
final class AbemaManifestRefreshes: @unchecked Sendable {
    private let lock = NSLock()
    private var transitions: AbemaManifestTransitions

    init?(_ keyIds: [String]) {
        guard let transitions = abemaManifestTransitions(expectedKids: keyIds) else { return nil }
        self.transitions = transitions
    }

    @Sendable func accepts(_ document: String) -> Bool {
        lock.withLock {
            let step = abemaManifestTransition(transitions: transitions, document: document)
            transitions = step.transitions
            return step.accepted
        }
    }
}

/// An ABEMA episode's or broadcast's seek previews (Android's
/// `AbemaTimelineThumbnails.kt`). Their addresses and layout are the core's.
public struct AbemaScrubPreviews: ScrubPreviewSource {
    private let episode: String
    private let playback: AbemaPlayback
    private let files: any PublicFiles

    /// Nil for a stream that is not an ABEMA episode or broadcast.
    public init?(_ stream: ChosenStream, playback: AbemaPlayback, files: any PublicFiles) {
        guard stream.feed.playback == .abemaEpisode || stream.feed.playback == .abemaSlot else { return nil }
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
