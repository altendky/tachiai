import Foundation
import TachiaiCore

/// Prepares a chosen ABEMA episode, live channel or broadcast slot's media
/// (Android's `CachedPrototypeAbemaSession`) and serves it to AVPlayer through
/// the app's own gateway. The playlists, the segments and their key are in
/// memory only while the player reads them. A channel's or a slot's DASH
/// stream is served as HLS and decrypted in memory (#1733, #1747). An episode,
/// a channel or a broadcast slot plays with the instance's saved account, if
/// it has one, and otherwise as a guest (#1777, #1813).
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
    /// The saved accounts; without them every feed plays as a guest.
    private let accounts: AbemaAccountAccess?
    /// The newest preparation of each episode, and of each slot's catch-up.
    private var prepared: [String: Prepared] = [:]
    /// The account each stream's newest preparation plays with.
    private var holders: [String: AbemaFeedGrant] = [:]
    /// Reads an instance's lists as a guest, for a live channel's schedule.
    private let guests: (@Sendable (String) -> AbemaGuests)?
    /// A broadcast slot's authority from that account, as its latest check
    /// left it (#1813).
    private var authorities: [String: AbemaSlotAuthority] = [:]

    init(
        episodes: AbemaEpisodes, channels: AbemaLiveChannels? = nil, routes: ProviderRoutes, clock: AccountClock,
        accounts: AbemaAccountAccess? = nil, guests: (@Sendable (String) -> AbemaGuests)? = nil
    ) {
        self.episodes = episodes
        self.channels = channels
        self.routes = routes
        self.clock = clock
        self.accounts = accounts
        self.guests = guests
    }

    /// A live channel's programme airing at `nowEpochMs` and the next one
    /// (Android's `AbemaScheduleCatalog.airing`, #1752), from a guest's
    /// timetable of that channel, as the core reads and chooses them; nil
    /// for another stream or when the timetable could not be read. Their
    /// titles choose the glossary of text in the video and are never logged.
    public func airing(_ stream: ChosenStream, nowEpochMs: Int64) async -> [GlossaryProgram]? {
        let channel = stream.feed.resource.identity
        guard stream.feed.playback == .abemaChannel, stream.feed.resource.intent == CatalogEntryIntent.channel.key,
              abemaIdentityValid(kind: .channel, id: channel), nowEpochMs >= 0, let guests
        else { return nil }
        let scope = AbemaMetadataScope(
            operation: .fetchSchedule, episodeId: nil, series: nil, slot: nil, search: nil, replay: nil, accountBound: false)
        guard let read = try? await guests(stream.instance).read(scope, { run in
            try await run.get(.timetable) { try abemaTimetable(bodyText: $0, channelId: channel) }
        }) else { return nil }
        let slots = read.slots
        let spans = slots.map { slot in
            slot.startAt.flatMap { start in slot.endAt.map { AbemaSlotSpan(startEpochSeconds: start, endEpochSeconds: $0) } }
        }
        let airing = abemaChannelAiring(slots: spans, nowEpochMs: nowEpochMs)
        return [airing.current, airing.next].compactMap { at in
            guard let at, let span = spans[Int(at)] else { return nil }
            return GlossaryProgram(
                title: slots[Int(at)].title, startEpochMs: span.startEpochSeconds * 1000, endEpochMs: span.endEpochSeconds * 1000)
        }
    }

    /// Whether the instance's account answers on the route the viewer tries
    /// before playback; a guest's route is held without a read.
    public func startup(_ instance: String) async -> AttemptOutcome {
        guard let accounts else { return .requiresMutation }
        return await accounts.startup(instance)
    }

    /// What asks for a feed's account while its page starts: nil where no
    /// accounts are kept, so the page signs its guest in at once.
    private func account(_ instance: String) -> (@Sendable () async throws -> AbemaFeedGrant?)? {
        guard let accounts else { return nil }
        return { () async throws -> AbemaFeedGrant? in
            let account: AbemaFeedAccount
            do throws(AbemaFeedAccountFailed) { account = try await accounts.acquire(instance) } catch {
                throw Self.refusal(error.failure)
            }
            Self.accountNotes(account)
            if case .account(let grant) = account { return grant }
            return nil
        }
    }

    /// What asks for a broadcast slot's account while its page starts
    /// (#1813): the validated account with its slot authority, read before
    /// the page's readiness deadline. Nil when the instance plays the slot
    /// as a guest, so its page signs its guest in at once; that is noted as
    /// an episode's guest is (#1937).
    private func slotAccount(_ instance: String, _ identity: String) async -> (@Sendable (Int64) async throws -> AbemaFeedGrant?)? {
        let parts = identity.split(separator: "/", omittingEmptySubsequences: false).map(String.init)
        guard let accounts, parts.count == 2 else { return nil }
        guard await accounts.usesAccount(instance) else {
            Self.accountNotes(AbemaFeedAccount.guest)
            return nil
        }
        return { (deadline: Int64) async throws -> AbemaFeedGrant? in
            do throws(AbemaFeedAccountFailed) {
                let account = try await accounts.acquire(instance)
                Self.accountNotes(account)
                // Forget meanwhile: the slot is prepared again as a guest's.
                guard case .account(let grant) = account else { return nil }
                return try await accounts.slot(instance, grant, channel: parts[0], slot: parts[1], deadline: deadline)
            } catch { throw Self.refusal(error.failure) }
        }
    }

    /// A feed's failed account, as the core words it.
    private static func refusal(_ failure: AbemaAccountFailure) -> FeedRefusal {
        if Task.isCancelled { return FeedRefusal(.stopped) }
        accountNotes(failure)
        var refused = FeedRefusal(abemaAccountFeedFailure(failure: failure))
        refused.category = failureJournalAbemaAccountCategory(failure: failure)
        return refused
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
                let asks = await account(stream.instance)
                let source = try await episodes.source(episode, account: asks, through: path)
                guard let address = URL(string: source.address) else { throw FeedRefusal(.preparationFailed) }
                await remember(episode, Prepared(atMs: atMs, expiresAtMs: source.expiresAtMs, timeline: source.timeline))
                await hold(episode, source.account)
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
        // The preparation's own requests and then the gateway's share their
        // connections (#1749): the gateway's first requests go to the CDN
        // host whose manifest the preparation read.
        return try await routes.playback(
            stream.instance, service: .abema, sharingConnections: true,
            prepare: { path async throws(FeedRefusal) in
                let atMs = clock.wallMs()
                let source: AbemaChannelSource
                if slot {
                    let asks = await slotAccount(stream.instance, identity)
                    source = try await channels.source(slot: identity, account: asks, through: path)
                } else {
                    let asks = await account(stream.instance)
                    source = try await channels.source(identity, account: asks, through: path)
                }
                guard let address = URL(string: source.manifest) else {
                    Self.playbackNotes("NO_ADDRESS")
                    throw FeedRefusal(.preparationFailed)
                }
                // A Premium or Chase window ends it too (#1813).
                let authority = source.slot
                await remember(
                    identity,
                    source.catchUp.map { catchUp in
                        let until = authority.map { abemaSlotAvailableUntil(authority: $0, sourceExpiresAtMs: catchUp.expiresAtMs) }
                        return Prepared(atMs: atMs, expiresAtMs: until ?? catchUp.expiresAtMs, timeline: catchUp.timeline)
                    })
                await hold(identity, source.account, source.slot)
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
                    kind: media.kind, configure: { $0.proxyConfigurations = proxies }, connections: path.connections,
                    notes: Self.gatewayNotes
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

    private func hold(_ identity: String, _ grant: AbemaFeedGrant?, _ authority: AbemaSlotAuthority? = nil) {
        holders[identity] = grant
        authorities[identity] = authority
    }

    /// Why a stream that plays with an account may not go on, asked again
    /// while it plays: its account is no longer the saved one, or has
    /// expired, or a broadcast slot's Premium or Chase lapsed (Android's
    /// account monitor, in the core's order and by its admission rule).
    /// Nil while it may, and for a guest.
    public func accountLost(_ stream: ChosenStream) async -> FeedFailureReason? {
        let identity = stream.feed.resource.identity
        guard let grant = holders[identity], let accounts else { return nil }
        let held = await accounts.held(stream.instance, grant)
        // A newer preparation of the stream is asked about next time.
        guard holders[identity] == grant else { return nil }
        guard held else {
            Self.playbackNotes("ACCOUNT_REFUSED")
            return abemaAdmissionFeedFailure(refusal: .account, timeBounded: false, heldAccount: true)
        }
        guard let authority = authorities[identity] else { return nil }
        let check = abemaSlotAuthorityCheck(
            authority: authority, sameScope: true, wall: clock.wallMs(), elapsed: clock.monotonicMs())
        authorities[identity] = check.authority
        guard let refusal = check.refusal else { return nil }
        Self.playbackNotes("\(refusal)".uppercased() + "_REFUSED")
        return abemaAdmissionFeedFailure(refusal: refusal, timeBounded: false, heldAccount: true)
    }

    /// Notes whose a feed plays as, or why its account failed, as Android's
    /// `ACCOUNT_ACQUIRED` line: names only, and only in a Debug build (#1777).
    private static func accountNotes(_ account: AbemaFeedAccount) {
        #if DEBUG
        AbemaLog.write(accountLine(status: account == .guest ? "GUEST" : "ACCOUNT", category: nil))
        #endif
    }

    private static func accountNotes(_ failure: AbemaAccountFailure) {
        #if DEBUG
        AbemaLog.write(accountLine(status: "FAILURE", category: "\(failure)"))
        #endif
    }

    static func accountLine(status: String, category: String?) -> String {
        diagnosticLine(
            tag: .abemaPlayback,
            fields: [
                DiagnosticField(key: .startup, value: .name(value: "ACCOUNT_ACQUIRED")),
                DiagnosticField(key: .status, value: .name(value: status)),
            ] + (category.map { [DiagnosticField(key: .category, value: .name(value: $0))] } ?? []))
    }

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
