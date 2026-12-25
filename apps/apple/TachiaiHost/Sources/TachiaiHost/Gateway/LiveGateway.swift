#if canImport(Network)
import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
import os
import TachiaiCore

/// A server inside the app, between AVPlayer and one feed (#1630).
/// AVPlayer gives the app no say in the requests it makes, so this makes them:
/// the core admits each one, retries it and names its failure as on Android,
/// and the segments recorded for a live feed's rewind buffer are served from
/// memory. A replay needs no buffer.
/// What is served, and when the feed fails, is the core's (`liveGateway…`).
///
/// Only AVPlayer is given the address, whose path other apps cannot guess.
/// The gateway writes nothing to disk, and to a log only the names its owner's
/// `notes` are told. A Twitch playlist that asks for a key ends the feed.
/// Another feed may be allowed AES-128 (`HlsKeys`), whose keys pass through
/// memory each time the player asks, and no further.
///
/// A live DASH stream (`DashFeed`, #1733) is served as HLS: the core plans
/// each refresh of its manifest and writes the playlists, and its `cenc`
/// segments are decrypted in memory with the feed's key before the player gets
/// them; a clear period's pass as they are (#1743), as the core tells by each
/// period's initialization. The key and the clear media are never kept beyond
/// that or written. Its rewind buffer (#1745) holds segments as the provider
/// sent them, encrypted, and decrypts them only as the player asks for them.
/// A static DASH manifest (#1747), a broadcast's catch-up, is a replay: read
/// once, served whole, with no rewind buffer.
public final class LiveGateway: @unchecked Sendable {
    /// One request to the provider for what the player waits for. Used on
    /// `queue`.
    private final class Load: @unchecked Sendable {
        let address: URL
        /// The playlist's number, or none for a segment.
        let playlist: Int?
        /// The name the player asked for, whose ending tells the format.
        let name: String
        /// What else waits for the same answer. A playlist is served under a
        /// number of its own, whichever quality's it is.
        var key: String { Self.key(address, playlist) }
        static func key(_ address: URL, _ playlist: Int?) -> String {
            playlist.map { "p\($0) \(address.absoluteString)" } ?? address.absoluteString
        }
        var request: GatewayRequest { playlist != nil ? .playlist : name.hasSuffix(".key") ? .key : .segment }
        var body = Data()
        var answers: [LoopbackServer.Answer]
        var task: URLSessionTask?
        /// When the provider was last asked for it, on the upstream's clock.
        var askedMs: Int64?

        /// Without an answer, for what the gateway itself waits for.
        init(_ address: URL, playlist: Int?, name: String, for answer: LoopbackServer.Answer?) {
            self.address = address
            self.playlist = playlist
            self.name = name
            answers = answer.map { [$0] } ?? []
        }
    }

    /// An initialization served clear, and how its segments are: decrypted
    /// with the key of `keyId`, or as they are without one.
    private struct Initialization {
        let body: Data
        let tracks: [CencTrack]
        let keyId: String?
    }

    /// What the gateway holds of a live DASH stream it serves as HLS. Used on
    /// `queue`; the keys are dropped once the feed ends.
    private final class DashServing {
        let manifest: URL
        let admission: DashHlsAdmission
        var keys: [String: Data]
        let accepts: @Sendable (String) -> Bool
        var state = DashHlsState(tracks: [])
        var plan: DashHlsPlan?
        /// The representation each media playlist is, by its number, from the
        /// first plan.
        var ids: [Int: String] = [:]
        /// Playlists asked for before the first plan.
        var waiting: [(number: Int, answer: LoopbackServer.Answer)] = []
        var initializations: [URL: Initialization] = [:]
        /// What waits for an initialization the gateway asked for itself.
        var waiters: [URL: [(Initialization) -> Void]] = [:]
        /// Each listed segment's initialization.
        var initializationOf: [URL: URL] = [:]
        /// Each listed initialization's discontinuity, for the notes.
        var discontinuityOf: [URL: Int64] = [:]
        /// What the notes last told of the plans, and the refreshes in a row
        /// that were stale.
        var told = ""
        var stale = 0
        /// What each variant's playlist number declares of its bandwidth, and
        /// each listed picture segment's variant, duration and discontinuity,
        /// for the notes.
        var declared: [Int: DashHlsVariantBandwidth] = [:]
        var segmentOf: [URL: (number: Int, durationUs: Int64, discontinuity: Int64)] = [:]
        /// When the player last asked for media, and when a plan last listed
        /// newer segments, on the upstream's clock (#1743).
        var mediaAskedMs: Int64?
        var grewMs: Int64?
        /// The files of the newest plan's window: the provider's own, unlike
        /// what only the rewind buffer still lists.
        var window: Set<String> = []
        var failedRefreshes: Int32 = 0
        var refresh: DispatchWorkItem?
        /// The manifest already read, until the first plan.
        var first: (document: String, fetchedAtMs: Int64)?

        init(_ feed: DashFeed) {
            manifest = feed.manifest
            admission = feed.admission
            keys = feed.keys
            accepts = feed.accepts
            first = feed.first
        }
    }

    /// The failures in a row of one address, and when it may be asked again.
    private struct Trouble {
        var attempts: Int32
        var until: DispatchTime
    }

    /// What one rendition's newest playlist names.
    private struct Listed {
        /// What each name stands for, with how many refreshes ago it left.
        var names: [String: (address: URL, left: Int)] = [:]
        /// The provider's own segments, and which are still being produced.
        var provided: Set<String> = []
        var producing: Set<String> = []
    }

    /// The player may ask a little later for what left its playlist.
    private static let refreshesKept = 15

    private let source: URL
    private let live: Bool
    private let keys: HlsKeys
    /// Told each playlist and its address before anything it names is asked for.
    private let reads: @Sendable (URL, String) -> Void
    /// Told, as names, counts and statuses, why a DASH stream's feed failed
    /// and how it is served. Only a Debug build writes them.
    private let notes: @Sendable (String) -> Void
    /// How often each counted note was told.
    private var counted: [String: Int] = [:]
    /// The wall clock a DASH manifest's times are read by.
    private let wallMs: @Sendable () -> Int64
    /// A live DASH stream served as HLS, or nil for an HLS stream.
    private var dash: DashServing?
    private let queue = DispatchQueue(label: "live-gateway")
    /// Only who was given this path gets an answer.
    private let secret = (0..<4).map { _ in String(UInt64.random(in: .min ... .max), radix: 36) }.joined()
    private let upstream: GatewayUpstream
    private let store: LiveSegmentStore
    private var server: LoopbackServer!

    private var state = LiveGatewayState(
        recorder: HlsRecorderState(renditions: [], newestEndMs: nil, uses: 0, renditionCount: 0), targetDurationS: 0)
    private var playlists: [URL]
    /// What each of them is, once a playlist said so.
    private var roles: [Int: LiveGatewayRole] = [:]
    private var listed: [Int: Listed] = [:]
    /// The quality asked for, those the stream has with the numbers of their
    /// playlists, and the one served in place of every other, if any.
    private var requested = QualityRequest(track: nil)
    private var qualities: [(number: Int, candidate: QualityCandidate)] = []
    private var chosen: Int?
    /// The display's pixels; nil when no quality is too large.
    private var display: CGSize?
    /// The stream's choice of renditions as served. The provider may not give
    /// it a second time, and a player that opens again needs it.
    private var choice: [Int: String] = [:]
    private var loads: [String: Load] = [:]
    private var troubles: [URL: Trouble] = [:]
    private var recordings: Set<String> = []
    private var waiting: [String] = []
    /// The provider requests the player left before any of their answer
    /// arrived, newest last: what each was, how long it had waited and when it
    /// was left (#1649).
    private var left: [(request: GatewayRequest, waitedMs: Int64, leftMs: Int64)] = []
    /// When the player last asked for a recorded segment, and for one still
    /// being produced.
    private var memoryReadMs: Int64?
    private var liveReadMs: Int64?
    private var peak: LiveGatewayPeak?
    private var memoryWarnings: (any DispatchSourceProtocol)?
    /// It was closed, or the feed failed.
    private var stopped = false
    /// Read outside `queue`, which may be busy.
    private let lock = NSLock()
    private var failed: (failure: FeedFailure, evidence: RequestEvidence?)?
    private var timeline: [HlsTimelineSample] = []
    private var offered: [QualityCandidate] = []

    /// A gateway for the Twitch stream at `address`. `configure` gives the
    /// session of all its requests the feed's route.
    public convenience init(
        _ address: URL, kind: FeedPlaybackKind, configure: (URLSessionConfiguration) -> Void = { _ in }
    ) {
        let scope = TwitchMediaScope(kind)
        self.init(
            address, maxBytes: Self.history(kind), live: kind == .live, configure: configure, reads: scope.read
        ) { address, _ in scope.admits(address) }
    }

    /// A gateway for another provider's stream, with that provider's rules:
    /// `admit` allows or refuses each address, which must be HTTPS besides, and
    /// `keys` says which encryption is served. `configure` gives the session of
    /// all its requests the feed's route. `reads` is told each playlist and its
    /// address before it is judged.
    public convenience init(
        _ address: URL, kind: FeedPlaybackKind, keys: HlsKeys, configure: (URLSessionConfiguration) -> Void = { _ in },
        reads: @escaping @Sendable (URL, String) -> Void = { _, _ in }, admit: @escaping @Sendable (URL, GatewayRequest) -> Bool
    ) {
        self.init(address, maxBytes: Self.history(kind), live: kind == .live, keys: keys, configure: configure, reads: reads) {
            $0.scheme == "https" && admit($0, $1)
        }
    }

    /// A gateway for a DASH stream, served as HLS (#1733): `admit` allows or
    /// refuses each address, which must be HTTPS besides; the manifest's own
    /// address is asked for as a playlist. `configure` gives the session of
    /// all its requests the feed's route. A live feed has a rewind buffer
    /// (#1745); a replay, a static manifest's (#1747), none. `notes` is told
    /// why the feed failed, as names. With `connections`, its requests use
    /// the connections that its start's requests opened (#1749).
    convenience init(
        dash feed: DashFeed, kind: FeedPlaybackKind = .live, configure: (URLSessionConfiguration) -> Void = { _ in },
        connections: SharedConnections? = nil,
        wallMs: @escaping @Sendable () -> Int64 = { Int64(Date().timeIntervalSince1970 * 1000) },
        notes: @escaping @Sendable (String) -> Void = { _ in }, admit: @escaping @Sendable (URL, GatewayRequest) -> Bool
    ) {
        self.init(
            feed.manifest, maxBytes: Self.history(kind), live: kind == .live, configure: configure, connections: connections,
            wallMs: wallMs, notes: notes
        ) {
            $0.scheme == "https" && admit($0, $1)
        }
        dash = DashServing(feed)
    }

    /// How much of a feed is kept: nothing of a replay.
    private static func history(_ kind: FeedPlaybackKind) -> Int64 {
        guard kind == .live else { return 0 }
        #if targetEnvironment(simulator)
        return liveCacheAvailableBytes(availableBytes: nil)
        #else
        return liveCacheAvailableBytes(availableBytes: Int64(os_proc_available_memory()))
        #endif
    }

    init(
        _ address: URL, maxBytes: Int64 = liveCacheLimits().maxBytes, live: Bool = true, keys: HlsKeys = .refused,
        configure: (URLSessionConfiguration) -> Void = { _ in }, connections: SharedConnections? = nil,
        reads: @escaping @Sendable (URL, String) -> Void = { _, _ in },
        wallMs: @escaping @Sendable () -> Int64 = { Int64(Date().timeIntervalSince1970 * 1000) },
        notes: @escaping @Sendable (String) -> Void = { _ in }, admit: @escaping @Sendable (URL, GatewayRequest) -> Bool
    ) {
        source = address
        self.reads = reads
        self.notes = notes
        self.wallMs = wallMs
        self.live = live
        self.keys = keys
        playlists = [address]
        upstream = GatewayUpstream(queue: queue, configure: configure, connections: connections, admit: admit)
        store = LiveSegmentStore(maxBytes: maxBytes)
        server = LoopbackServer(queue: queue) { [weak self] in self?.answer($0, $1) }
        #if canImport(Darwin)
        let warnings = DispatchSource.makeMemoryPressureSource(eventMask: [.warning, .critical], queue: queue)
        warnings.setEventHandler { [weak self] in self?.store.memoryWarning() }
        warnings.activate()
        memoryWarnings = warnings
        #endif
    }

    deinit {
        queue.async { [server, upstream] in
            server?.stop()
            upstream.close()
        }
    }

    /// Starts it and gives the address for the player.
    public func start() async throws -> URL {
        try await server.start()
        return queue.sync {
            server.failed = { [weak self] in self?.end(.reason(.playerFailed)) }
            if let dash {
                // What its owner read is not asked for again.
                if let first = dash.first {
                    dash.first = nil
                    planned(first.document, fetchedAtMs: first.fetchedAtMs, of: dash)
                } else {
                    refreshManifest()
                }
            }
            return URL(string: base + "p0.m3u8")!
        }
    }

    /// Ends it and drops everything it held.
    public func close() {
        queue.sync(execute: stop)
    }

    /// Why the feed failed, once a request could not be made good.
    public var failure: FeedFailure? { lock.withLock { failed?.failure } }

    /// What a player's failure should name when the gateway counted none: a
    /// provider that the player just gave up waiting for (#1649).
    var silentFailure: FeedFailure? {
        queue.sync {
            let now = upstream.nowMs
            // Those still waiting too: AVPlayer may fail before it leaves them.
            let waiting = loads.values.compactMap { load -> LiveGatewaySilentRequest? in
                guard load.body.isEmpty, let asked = load.askedMs else { return nil }
                return LiveGatewaySilentRequest(request: load.request, waitedMs: now - asked, leftMsAgo: 0)
            }
            let gone = left.map {
                LiveGatewaySilentRequest(request: $0.request, waitedMs: $0.waitedMs, leftMsAgo: now - $0.leftMs)
            }
            return liveGatewaySilentFailure(silent: gone + waiting, live: live)
        }
    }

    /// How that request failed.
    var evidence: RequestEvidence? { lock.withLock { failed?.evidence } }

    /// The newest segments the player was last given, which tell whether a
    /// marked live timeline goes on.
    var newestSegments: [HlsTimelineSample] { lock.withLock { timeline } }

    /// The qualities it can serve, once the stream named them.
    var renditions: [QualityCandidate] { lock.withLock { offered } }

    /// Serves only this quality from now on, whichever variant the player
    /// takes, or with Auto each variant as the provider does: AVPlayer takes
    /// limits but no exact choice. `done` is told whether the player has
    /// already read what is served differently now, so that it must open its
    /// address again.
    func request(_ quality: QualityRequest, done: @escaping @Sendable (Bool) -> Void) {
        queue.async { [self] in
            requested = quality
            done(choose() && !listed.isEmpty)
        }
    }

    /// Takes the player's distance behind live, which sizes the rewind buffer;
    /// gives the peak bitrate the player may choose, or 0 for no limit.
    public func follow(behindLiveMs: Int64?) async -> Double {
        await withCheckedContinuation { answer in
            queue.async { [self] in
                if let behindLiveMs { store.behindLiveMs = max(0, behindLiveMs) }
                peak = liveGatewayPeakBitRate(
                    input: LiveGatewayPeakInput(
                        speed: upstream.speed, nowMs: upstream.nowMs, memoryReadMs: memoryReadMs, liveReadMs: liveReadMs,
                        peak: peak, underWay: upstream.underWay))
                answer.resume(returning: peak.map { Double($0.bitsPerSecond) } ?? 0)
            }
        }
    }

    /// Told at each tick how a live DASH stream's player plays: one that gave
    /// up without failing ends the feed, as the core decides (#1743).
    func watch(_ control: AvPlayerControlStatus) {
        queue.async { [self] in
            guard let dash, live, !stopped else { return }
            let input = LiveGatewayStallInput(
                control: control, nowMs: upstream.nowMs, mediaAskedMs: dash.mediaAskedMs, grewMs: dash.grewMs,
                targetDurationS: dash.plan?.representations.map(\.targetDurationS).max() ?? 0)
            guard liveGatewayStalled(input: input) else { return }
            note("STALLED")
            end(liveGatewayStallFailure())
        }
    }

    /// Notes what the player reported of a DASH stream: names, codes and
    /// counts only, never an address. Only a Debug build writes them.
    func notePlayer(_ event: String, _ detail: String) {
        queue.async { [self] in
            guard dash != nil, !stopped else { return }
            noteCounted(event, detail)
        }
    }

    /// What the rewind buffer holds, for the tests.
    var heldBytes: Int { queue.sync { store.heldBytes } }
    var speed: LiveGatewaySpeed { queue.sync { upstream.speed } }
    func warnOfMemory() { queue.sync(execute: store.memoryWarning) }
    /// Nothing is being asked for or recorded.
    var idle: Bool { queue.sync { loads.isEmpty && recordings.isEmpty && waiting.isEmpty } }

    private var base: String { "http://127.0.0.1:\(server.port)/\(secret)/" }

    private func stop() {
        stopped = true
        memoryWarnings?.cancel()
        server.stop()
        upstream.close()
        for load in loads.values { load.answers.forEach { $0.fail(503) } }
        loads = [:]
        troubles = [:]
        recordings = []
        waiting = []
        listed = [:]
        store.clear()
        if let dash {
            dash.refresh?.cancel()
            dash.waiting.forEach { $0.answer.fail(503) }
            dash.waiting = []
            dash.keys = [:]
            dash.initializations = [:]
            dash.waiters = [:]
            dash.plan = nil
        }
    }

    /// Fails the feed. Whoever waited is told only once the reason is known.
    private func end(_ failure: FeedFailure, refusing answers: [LoopbackServer.Answer] = [], _ status: Int = 503) {
        guard !stopped else { return }
        let evidence = upstream.evidence
        lock.withLock { failed = (failure, evidence) }
        answers.forEach { $0.fail(status) }
        stop()
    }

    // MARK: Requests

    private func answer(_ path: String, _ answer: LoopbackServer.Answer) {
        guard !stopped, path.hasPrefix("/\(secret)/") else { return answer.refuse(404) }
        let name = String(path.dropFirst(secret.count + 2))
        if let dash { return serve(dash, name, answer) }
        if let number = playlists.indices.first(where: { name == Self.name($0) }) {
            if let text = choice[number] { return answer.whole(Self.playlistType, Data(text.utf8)) }
            load(provider(number), playlist: number, name: name, for: answer)
        } else if let address = listed.values.lazy.compactMap({ $0.names[name]?.address }).first {
            if let body = store.body(address.absoluteString) {
                memoryReadMs = upstream.nowMs
                return answer.whole(Self.type(name), body)
            }
            if !finished(address.absoluteString) { liveReadMs = upstream.nowMs }
            load(address, playlist: nil, name: name, for: answer)
        } else {
            answer.refuse(404)
        }
    }

    private static func name(_ number: Int) -> String { "p\(number).m3u8" }

    /// Where a playlist comes from: a variant's from the quality asked for.
    private func provider(_ number: Int) -> URL {
        guard let chosen, roles[number] == .whole || roles[number] == .variant else { return playlists[number] }
        return playlists[chosen]
    }

    private func load(_ address: URL, playlist: Int?, name: String, for answer: LoopbackServer.Answer) {
        let key = Load.key(address, playlist)
        answer.abandoned = { [weak self, weak answer] in
            guard let self, let load = loads[key] else { return }
            load.answers.removeAll { $0 === answer }
            // An initialization may still be waited for by the gateway itself.
            guard load.answers.isEmpty, dash?.waiters[load.address] == nil else { return }
            loads[key] = nil
            if load.body.isEmpty, let asked = load.askedMs {
                left.append((load.request, upstream.nowMs - asked, upstream.nowMs))
                if left.count > 16 { left.removeFirst() }
            }
            load.task?.cancel()
        }
        if let load = loads[key] {
            load.answers.append(answer)
            // A DASH segment is served whole, once it is clear.
            if load.request == .segment, dash == nil { pass(load.body, of: load, to: answer) }
            return
        }
        let load = Load(address, playlist: playlist, name: name, for: answer)
        loads[key] = load
        request(load)
    }

    /// Qualities larger than the display of these pixels, held either way, are
    /// not offered. For a stream that is not asked for yet.
    func limit(to display: CGSize?) { queue.async { self.display = display } }

    private func fits(_ picture: QualityTrack) -> Bool {
        guard let display else { return true }
        return qualityFitsDisplay(
            width: picture.width ?? 0, height: picture.height ?? 0, displayWidth: Int64(display.width),
            displayHeight: Int64(display.height), turns: true)
    }

    /// Finds the quality asked for among the stream's; whether it is another
    /// than before.
    private func choose() -> Bool {
        let resolved = qualityResolve(
            input: QualityResolveInput(
                kind: .video, request: requested, tracksKnown: !qualities.isEmpty, candidates: qualities.map(\.candidate)))
        let number = resolved.chosen.map { qualities[Int($0)].number }
        defer { chosen = number }
        return number != chosen
    }

    /// Asks the provider, once the wait after an earlier failure is over.
    private func request(_ load: Load) {
        if let until = troubles[load.address]?.until, until > .now() {
            queue.asyncAfter(deadline: until) { [weak self] in
                guard let self, loads[load.key] === load else { return }
                request(load)
            }
            return
        }
        load.askedMs = upstream.nowMs
        load.task = upstream.get(
            load.address, as: load.request, measured: load.request == .segment && finished(load.address.absoluteString)
        ) { [weak self] data in
            guard let self, loads[load.key] === load else { return }
            load.body.append(data)
            if load.request == .segment, dash == nil { load.answers.forEach { self.pass(data, of: load, to: $0) } }
        } done: { [weak self] failure in
            guard let self, loads[load.key] === load else { return }
            guard let failure else {
                // The provider answers this kind of request again.
                left.removeAll { $0.request == load.request }
                return loaded(load)
            }
            failing(load, failure)
        }
    }

    /// A segment still being produced arrives no faster than it is.
    private func finished(_ key: String) -> Bool { !listed.values.contains { $0.producing.contains(key) } }

    private static let playlistType = "application/vnd.apple.mpegurl"

    private static func type(_ name: String) -> String {
        switch name.split(separator: ".").last {
        case "mp4": "video/mp4"
        case "aac": "audio/aac"
        case "vtt": "text/vtt"
        default: "video/mp2t"
        }
    }

    /// What has arrived of a segment, as it arrives.
    private func pass(_ data: Data, of load: Load, to answer: LoopbackServer.Answer) {
        guard !data.isEmpty else { return }
        answer.begin(Self.type(load.name))
        answer.send(data)
    }

    private func loaded(_ load: Load) {
        loads[load.key] = nil
        troubles[load.address] = nil
        if let dash, load.playlist == nil { return loaded(load, of: dash) }
        if load.request == .key {
            guard load.body.count == hlsKeyBytes() else { return failing(load, .unsupported) }
            return load.answers.forEach { $0.whole("application/octet-stream", load.body) }
        }
        guard let number = load.playlist else {
            // An empty one had nothing to pass on.
            load.answers.forEach { load.body.isEmpty ? $0.whole(Self.type(load.name), Data()) : $0.finish() }
            return record(store.put(load.address.absoluteString, load.body))
        }
        // Another quality was asked for meanwhile.
        guard provider(number) == load.address else {
            return load.answers.forEach { self.load(provider(number), playlist: number, name: load.name, for: $0) }
        }
        switch serve(String(decoding: load.body, as: UTF8.self), number: number, from: load.address) {
        case .success(let text): load.answers.forEach { $0.whole(Self.playlistType, Data(text.utf8)) }
        case .failure(let refused):
            end(liveGatewayFeedFailure(request: .playlist, failure: refused.failure, live: live), refusing: load.answers, 403)
        }
    }

    private func failing(_ load: Load, _ failure: LiveGatewayFailure) {
        let key = load.address.absoluteString
        let attempts = (troubles[load.address]?.attempts ?? 0) + 1
        // It was answered, or failed: no longer silent while it waits to retry.
        load.askedMs = nil
        if let wait = liveGatewayRetryMs(
            request: load.playlist == nil ? .media : .manifest, failure: failure, failedAttempts: attempts)
        {
            if dash != nil { noteCounted("RETRY", "\(Self.kind(load.name)) \(failure)") }
            troubles[load.address] = Trouble(attempts: attempts, until: .now() + .milliseconds(Int(wait)))
            return request(load)
        }
        loads[load.key] = nil
        troubles[load.address] = nil
        let status = if case .answered(let status) = failure { Int(status) } else { 502 }
        // The provider no longer has what only the rewind buffer listed.
        if load.playlist != nil || listed.values.contains(where: { $0.provided.contains(key) }) {
            end(liveGatewayFeedFailure(request: load.request, failure: failure, live: live), refusing: load.answers, status)
        } else {
            if dash != nil { noteCounted("ANSWER_FAILED", "\(Self.kind(load.name)) \(status)") }
            load.answers.forEach { $0.fail(status) }
        }
    }

    // MARK: Playlists

    private struct Refused: Error { let failure: LiveGatewayFailure }

    /// The playlist the player gets for the provider's.
    private func serve(_ provider: String, number: Int, from address: URL) -> Result<String, Refused> {
        func resolve(_ references: [String]) -> [URL]? {
            let addresses = references.compactMap { URL(string: $0, relativeTo: address)?.absoluteURL }
            return addresses.count == references.count ? addresses : nil
        }
        reads(address, provider)
        switch liveGatewayPlaylist(text: provider, keys: keys) {
        case .refused(let failure):
            return .failure(Refused(failure: failure))
        case .renditions(let text, let references, let roles, let pictures):
            let names = resolve(references).map { zip($0, roles) }?.map { address, role -> String in
                let number = playlists.firstIndex(of: address) ?? playlists.endIndex
                if number == playlists.endIndex { playlists.append(address) }
                self.roles[number] = role
                return base + Self.name(number)
            }
            guard let names, let served = hlsReplaceReferences(text: text, addresses: names) else { break }
            qualities = zip(resolve(references) ?? [], pictures).compactMap { address, picture in
                guard let picture, fits(picture), let number = playlists.firstIndex(of: address) else { return nil }
                return (number, QualityCandidate(track: picture, selectable: true))
            }
            lock.withLock { offered = qualities.map(\.candidate) }
            _ = choose()
            choice[number] = served
            return .success(served)
        case .segments(let text, let references, let producing):
            guard let addresses = resolve(references) else { break }
            let provided = addresses.map(\.absoluteString)
            let listing = liveGatewayListing(
                input: LiveGatewayListingInput(
                    state: state, playlist: Int32(number), address: address.absoluteString, role: roles[number] ?? .whole,
                    text: text, uris: provided, cached: store.cached, retentionSpanMs: store.retentionSpanMs, base: base))
            state = listing.state
            guard let served = listing.text else { break }
            if let newest = listing.timeline { lock.withLock { timeline = newest } }
            list(listing.segments, number: number, provided: provided, producing: Int(producing))
            if let publish = listing.publish { record(store.publish(publish, rendition: address.absoluteString)) }
            return .success(served)
        }
        return .failure(Refused(failure: .unsupported))
    }

    private func list(_ segments: [LiveGatewaySegment], number: Int, provided: [String], producing: Int) {
        var now = Listed(provided: Set(provided), producing: Set(provided.suffix(producing)))
        for (name, known) in listed[number]?.names ?? [:] where known.left < Self.refreshesKept {
            now.names[name] = (known.address, known.left + 1)
        }
        for segment in segments { now.names[segment.name] = URL(string: segment.uri).map { ($0, 0) } }
        listed[number] = now
    }

    // MARK: Recording

    private func record(_ addresses: [String]) {
        waiting += addresses
        while !waiting.isEmpty, recordings.count < liveCacheLimits().recordingThreads {
            let key = waiting.removeFirst()
            // The player may be loading it already.
            guard store.keeps(key), !store.holds(key), let address = URL(string: key), loads[key] == nil else {
                store.recorded(key)
                continue
            }
            recordings.insert(key)
            var body = Data()
            _ = upstream.get(address, as: .segment, measured: finished(key)) { body.append($0) } done: { [weak self] failure in
                guard let self, recordings.remove(key) != nil else { return }
                // A missed recording only narrows the window, as on Android.
                let next = failure == nil ? store.put(key, body) : []
                store.recorded(key)
                record(next)
            }
        }
    }

    // MARK: DASH

    private func note(_ event: String, _ name: String? = nil) { notes(event + (name.map { " \($0)" } ?? "")) }

    /// Notes `event` the 1st, 2nd, 4th, 8th… time, with how often, and with
    /// `then` as it was that time.
    private func noteCounted(_ event: String, _ detail: String, _ then: String? = nil) {
        let key = event + " " + detail
        let count = (counted[key] ?? 0) + 1
        counted[key] = count
        if count & (count - 1) == 0 { note(event, "\(detail) n=\(count)" + (then.map { " \($0)" } ?? "")) }
    }

    /// What a name the player asks for is, for the notes.
    private static func kind(_ name: String) -> String {
        name.hasSuffix(".m3u8") ? "playlist" : name.hasPrefix("i") ? "init" : "segment"
    }

    /// Notes a plan when its periods, discontinuities or target durations
    /// change, or after stale refreshes: for each playlist its segments, its
    /// first media sequence, its first and last discontinuity and its target
    /// duration. Counts only.
    private func note(_ plan: DashHlsPlan, of dash: DashServing) {
        let lists = plan.representations.map { representation in
            let segments = representation.segments
            let shape = "/\(segments.first?.discontinuity ?? -1)-\(segments.last?.discontinuity ?? -1)"
                + "t\(representation.targetDurationS)"
            return (shape, (representation.kind == .video ? "v" : "a") + "\(segments.count)@\(segments.first?.sequence ?? -1)" + shape)
        }
        // The rewind buffer's reach, told again as it grows by a minute.
        let picture = plan.representations.first
        let buffered = picture?.retained ?? 0
        let oldestS = (plan.liveEdgeMs - (picture?.segments.first?.startMs ?? plan.liveEdgeMs)) / 1000
        let shape = "\(plan.periods) \(plan.newestPeriod) " + lists.map { $0.0 }.joined(separator: ",") + " \(oldestS / 60)"
        let stale = dash.stale
        dash.stale = 0
        guard shape != dash.told || stale > 0 else { return }
        dash.told = shape
        note(
            "PLAN",
            "periods=\(plan.periods) newest=\(plan.newestPeriod) after_stale=\(stale) buffered=\(buffered) "
                + "oldest_s=\(oldestS) held_mb=\(store.heldBytes >> 20) lists=\(lists.map { $0.1 }.joined(separator: ","))")
    }

    /// The playlist number `name` stands for: the multivariant playlist's, or
    /// a representation's once the first plan named it.
    private func number(_ name: String, of dash: DashServing) -> Int? {
        guard name.hasPrefix("p"), name.hasSuffix(".m3u8"), let number = Int(name.dropFirst().dropLast(5)),
            Self.name(number) == name, number == 0 || dash.ids[number] != nil
        else { return nil }
        return number
    }

    private func serve(_ dash: DashServing, _ name: String, _ answer: LoopbackServer.Answer) {
        if let number = number(name, of: dash) {
            guard dash.plan != nil else { return dash.waiting.append((number, answer)) }
            return serve(dash, playlist: number, answer)
        }
        guard let address = listed.values.lazy.compactMap({ $0.names[name]?.address }).first else {
            noteCounted("UNLISTED", "\(Self.kind(name)) 404")
            return answer.refuse(404)
        }
        dash.mediaAskedMs = upstream.nowMs
        if let held = dash.initializations[address] { return answer.whole(Self.type(name), held.body) }
        let key = address.absoluteString
        // From the rewind buffer, served as from the provider (#1745).
        if let body = store.body(key) {
            memoryReadMs = upstream.nowMs
            return deliver(address, name: name, body: body, answers: [answer], of: dash)
        }
        store.asked(key)
        load(address, playlist: nil, name: name, for: answer)
    }

    /// The multivariant playlist, or a representation's playlist from the
    /// newest plan: a variant's from the quality asked for.
    private func serve(_ dash: DashServing, playlist number: Int, _ answer: LoopbackServer.Answer) {
        guard let plan = dash.plan else { return answer.fail(503) }
        if number == 0 {
            guard let text = choice[0] else { return answer.refuse(404) }
            return answer.whole(Self.playlistType, Data(text.utf8))
        }
        let picture = roles[number] == .whole || roles[number] == .variant
        // Named by the representation served, so that no name stands for two.
        let served = picture ? chosen.flatMap { dash.ids[$0] == nil ? nil : $0 } ?? number : number
        guard let representation = plan.representations.first(where: { $0.id == dash.ids[served] }),
            let media = dashHlsMediaPlaylist(representation: representation, playlist: Int32(served), base: base),
            media.initializations.count == media.segments.count
        else {
            note("PLAYLIST_UNSERVED")
            return end(liveGatewayFeedFailure(request: .playlist, failure: .unsupported, live: live), refusing: [answer], 403)
        }
        // What only the rewind buffer lists ends no feed when it is gone; all
        // of a whole presentation is the provider's.
        let provided = media.segments.map(\.uri).filter { plan.ended || dash.window.contains($0) }
        list(media.segments, number: number, provided: provided, producing: 0)
        // Each segment is served as its own period's initialization says.
        for (at, segment) in media.segments.enumerated() {
            let initialization = Int(media.initializations[at])
            guard initialization != at, media.segments.indices.contains(initialization),
                let address = URL(string: segment.uri), let its = URL(string: media.segments[initialization].uri)
            else { continue }
            dash.initializationOf[address] = its
        }
        for segment in representation.segments {
            if let address = URL(string: segment.initUrl) { dash.discontinuityOf[address] = segment.discontinuity }
            if picture, let address = URL(string: segment.url) {
                dash.segmentOf[address] = (number, segment.durationUs, segment.discontinuity)
            }
        }
        let listedAddresses = Set(listed.values.flatMap { $0.names.values.map(\.address) })
        dash.initializationOf = dash.initializationOf.filter { listedAddresses.contains($0.key) }
        // Periods come and go: an initialization no longer listed is dropped.
        dash.initializations = dash.initializations.filter { listedAddresses.contains($0.key) }
        dash.discontinuityOf = dash.discontinuityOf.filter { listedAddresses.contains($0.key) }
        dash.segmentOf = dash.segmentOf.filter { listedAddresses.contains($0.key) }
        if picture { lock.withLock { timeline = media.timeline } }
        answer.whole(Self.playlistType, Data(media.text.utf8))
    }

    /// The multivariant playlist of the first plan, with what each of its
    /// playlists is and the qualities it offers; false when it cannot be
    /// served.
    private func offer(_ plan: DashHlsPlan, of dash: DashServing) -> Bool {
        let numbers = plan.representations.indices.map { $0 + 1 }
        let addresses = numbers.map { base + Self.name($0) }
        guard let text = dashHlsMultivariant(plan: plan, addresses: addresses),
            case .renditions(let served, let references, let roles, let pictures) = liveGatewayPlaylist(text: text, keys: .refused)
        else { return false }
        for (number, representation) in zip(numbers, plan.representations) { dash.ids[number] = representation.id }
        for (number, declared) in zip(numbers, dashHlsVariantBandwidths(plan: plan)) { dash.declared[number] = declared }
        var offered: [(number: Int, candidate: QualityCandidate)] = []
        for (reference, (role, picture)) in zip(references, zip(roles, pictures)) {
            guard let at = addresses.firstIndex(of: reference) else { return false }
            self.roles[numbers[at]] = role
            if let picture, fits(picture) { offered.append((numbers[at], QualityCandidate(track: picture, selectable: true))) }
        }
        qualities = offered
        lock.withLock { self.offered = offered.map(\.candidate) }
        _ = choose()
        choice[0] = served
        return true
    }

    /// Reads the manifest again, on the plan's schedule.
    private func refreshManifest() {
        guard let dash, !stopped else { return }
        var body = Data()
        _ = upstream.get(dash.manifest, as: .playlist) { body.append($0) } done: { [weak self] failure in
            guard let self, !stopped, let dash = self.dash else { return }
            guard let failure else {
                dash.failedRefreshes = 0
                return planned(String(data: body, encoding: .utf8), of: dash)
            }
            dash.failedRefreshes += 1
            guard let wait = liveGatewayRetryMs(request: .manifest, failure: failure, failedAttempts: dash.failedRefreshes) else {
                note("MANIFEST_FAILED", "\(failure)")
                return end(liveGatewayFeedFailure(request: .playlist, failure: failure, live: live))
            }
            refresh(after: Int64(wait), of: dash)
        }
    }

    private func refresh(after ms: Int64, of dash: DashServing) {
        let work = DispatchWorkItem { [weak self] in self?.refreshManifest() }
        dash.refresh = work
        queue.asyncAfter(deadline: .now() + .milliseconds(Int(ms)), execute: work)
    }

    /// Plans a refresh of the manifest that the provider's rules accept, and
    /// serves what waited for the first plan. A manifest read earlier says
    /// when.
    private func planned(_ document: String?, fetchedAtMs: Int64? = nil, of dash: DashServing) {
        guard let document, dash.accepts(document) else {
            note("MANIFEST_REFUSED")
            return end(liveGatewayFeedFailure(request: .playlist, failure: .unsupported, live: live))
        }
        let input = DashHlsInput(
            document: document, manifestUrl: dash.manifest.absoluteString, fetchedAtMs: fetchedAtMs ?? wallMs(), admission: dash.admission,
            state: dash.state, cached: store.cached)
        switch dashHlsPlan(input: input) {
        case .planned(let plan):
            if plan.liveEdgeMs > dash.plan?.liveEdgeMs ?? .min { dash.grewMs = upstream.nowMs }
            dash.plan = plan
            dash.state = plan.state
            note(plan, of: dash)
            guard choice[0] != nil || offer(plan, of: dash) else {
                note("PLAN_UNSERVED")
                return end(liveGatewayFeedFailure(request: .playlist, failure: .unsupported, live: live))
            }
            dash.window = Set(plan.declared.map(\.url))
            record(store.publish(plan.declared, windowMs: plan.windowMs))
            let waiting = dash.waiting
            dash.waiting = []
            for (number, answer) in waiting { serve(dash, playlist: number, answer) }
            // A whole presentation is read once.
            if !plan.ended { refresh(after: plan.refreshAfterMs, of: dash) }
        case .refused(let refusal, let rule):
            if let failure = dashHlsRefusalFailure(refusal: refusal) {
                note("PLAN_REFUSED", "\(refusal) \(rule)")
                return end(liveGatewayFeedFailure(request: .playlist, failure: failure, live: live))
            }
            // A stale manifest: the last plan is served on.
            dash.stale += 1
            noteCounted("PLAN_STALE", "\(rule)")
            refresh(after: dash.plan?.refreshAfterMs ?? 1000, of: dash)
        }
    }

    /// An initialization or a segment arrived: the rewind buffer may keep it
    /// as it came, and it is served once it is clear.
    private func loaded(_ load: Load, of dash: DashServing) {
        record(store.put(load.address.absoluteString, load.body))
        deliver(load.address, name: load.name, body: load.body, answers: load.answers, of: dash)
    }

    /// Serves an initialization or a segment, from the provider or the rewind
    /// buffer, once it is clear.
    private func deliver(
        _ address: URL, name: String, body: Data, answers: [LoopbackServer.Answer], of dash: DashServing
    ) {
        let type = Self.type(name)
        if name.hasPrefix("i") {
            let initialization: Initialization
            switch clear(body, of: dash) {
            case .success(let clear): initialization = clear
            case .failure(let refused):
                note("INIT_REFUSED", "\(refused.failure)")
                return end(liveGatewayFeedFailure(request: .segment, failure: refused.failure, live: live), refusing: answers, 502)
            }
            dash.initializations[address] = initialization
            note("INIT", "\(initialization.keyId == nil ? "clear" : "licensed") d=\(dash.discontinuityOf[address] ?? -1)")
            answers.forEach { $0.whole(type, initialization.body) }
            for waiter in dash.waiters.removeValue(forKey: address) ?? [] { waiter(initialization) }
            return
        }
        guard let initializationAddress = dash.initializationOf[address] else {
            noteCounted("UNMAPPED", "segment 404")
            return answers.forEach { $0.fail(404) }
        }
        withInitialization(initializationAddress, of: dash) { [weak self] initialization in
            guard let self, !stopped else { return }
            switch decrypt(body, initialization, of: dash) {
            case .success(let clear):
                if let segment = dash.segmentOf[address], let declared = dash.declared[segment.number],
                    let over = dashHlsOverBandwidth(
                        bytes: Int64(clear.count), durationUs: segment.durationUs, declared: declared)
                {
                    noteCounted(
                        "OVER_BANDWIDTH", "v\(segment.number) d=\(segment.discontinuity)",
                        "pct=\(over.percent) avg_pct=\(over.averagePercent)")
                }
                answers.forEach { $0.whole(type, clear) }
            case .failure(let refused):
                note("SEGMENT_REFUSED", "\(refused.failure)")
                end(liveGatewayFeedFailure(request: .segment, failure: refused.failure, live: live), refusing: answers, 502)
            }
        }
    }

    /// Gives `then` the initialization at `address` once the gateway holds it,
    /// from the rewind buffer or asking the provider for it if the player has
    /// not.
    private func withInitialization(_ address: URL, of dash: DashServing, then: @escaping (Initialization) -> Void) {
        if let held = dash.initializations[address] { return then(held) }
        dash.waiters[address, default: []].append(then)
        if let body = store.stored(address.absoluteString) {
            return deliver(address, name: "i.mp4", body: body, answers: [], of: dash)
        }
        guard loads[Load.key(address, nil)] == nil else { return }
        let load = Load(address, playlist: nil, name: "i.mp4", for: nil)
        loads[load.key] = load
        request(load)
    }

    /// An initialization without its protection, and which key its segments
    /// need, as the core decides.
    private func clear(_ body: Data, of dash: DashServing) -> Result<Initialization, Refused> {
        do {
            let tracks = try cencInitSegmentTracks(init: body)
            let clear = try cencInitSegmentClear(init: body)
            switch dashHlsInitKey(tracks: tracks, licensed: Array(dash.keys.keys)) {
            case .clear: return .success(Initialization(body: clear, tracks: [], keyId: nil))
            case .licensed(let keyId): return .success(Initialization(body: clear, tracks: tracks, keyId: keyId))
            case .refused(let failure): return .failure(Refused(failure: failure))
            }
        } catch let error as CencError {
            return .failure(Refused(failure: dashHlsCencFailure(error: error)))
        } catch {
            return .failure(Refused(failure: .unsupported))
        }
    }

    /// A media segment decrypted in memory, for the player only.
    private func decrypt(_ body: Data, _ initialization: Initialization, of dash: DashServing) -> Result<Data, Refused> {
        guard let keyId = initialization.keyId else { return .success(body) }
        guard let key = dash.keys[keyId] else { return .failure(Refused(failure: .encrypted)) }
        do {
            return .success(try cencMediaSegmentDecrypt(segment: body, tracks: initialization.tracks, key: key))
        } catch let error as CencError {
            return .failure(Refused(failure: dashHlsCencFailure(error: error)))
        } catch {
            return .failure(Refused(failure: .unsupported))
        }
    }
}

/// A live DASH stream a gateway serves as HLS (#1733), with the keys of its
/// one licence, in memory only: never print, log or keep them.
struct DashFeed: Sendable, Redacted {
    /// The manifest's address, which carries a signed token.
    let manifest: URL
    /// Which files the manifest may declare.
    let admission: DashHlsAdmission
    /// The 16-byte key of each licensed key ID (lowercase UUIDs).
    let keys: [String: Data]
    /// Whether a refresh of the manifest may replace the one playing: the
    /// provider's rule. Asked on the gateway's queue, in order.
    let accepts: @Sendable (String) -> Bool
    /// The manifest as its owner already read it, and when on the wall
    /// clock: the gateway plans it first instead of asking again (#1749).
    var first: (document: String, fetchedAtMs: Int64)? = nil
}
#endif
