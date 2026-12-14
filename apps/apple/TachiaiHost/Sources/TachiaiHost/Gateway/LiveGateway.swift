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
/// The gateway writes nothing to disk or to a log. A Twitch playlist that asks for a key
/// ends the feed. Another feed may be allowed AES-128 (`HlsKeys`), whose keys
/// pass through memory each time the player asks, and no further.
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

        init(_ address: URL, playlist: Int?, name: String, for answer: LoopbackServer.Answer) {
            self.address = address
            self.playlist = playlist
            self.name = name
            answers = [answer]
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
        configure: (URLSessionConfiguration) -> Void = { _ in }, reads: @escaping @Sendable (URL, String) -> Void = { _, _ in },
        admit: @escaping @Sendable (URL, GatewayRequest) -> Bool
    ) {
        source = address
        self.reads = reads
        self.live = live
        self.keys = keys
        playlists = [address]
        upstream = GatewayUpstream(queue: queue, configure: configure, admit: admit)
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
            return URL(string: base + "p0.m3u8")!
        }
    }

    /// Ends it and drops everything it held.
    public func close() {
        queue.sync(execute: stop)
    }

    /// Why the feed failed, once a request could not be made good.
    public var failure: FeedFailure? { lock.withLock { failed?.failure } }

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
                        peak: peak))
                answer.resume(returning: peak.map { Double($0.bitsPerSecond) } ?? 0)
            }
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
            guard load.answers.isEmpty else { return }
            loads[key] = nil
            load.task?.cancel()
        }
        if let load = loads[key] {
            load.answers.append(answer)
            if load.request == .segment { pass(load.body, of: load, to: answer) }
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
        load.task = upstream.get(
            load.address, as: load.request, measured: load.request == .segment && finished(load.address.absoluteString)
        ) { [weak self] data in
            guard let self, loads[load.key] === load else { return }
            load.body.append(data)
            if load.request == .segment { load.answers.forEach { self.pass(data, of: load, to: $0) } }
        } done: { [weak self] failure in
            guard let self, loads[load.key] === load else { return }
            if let failure { failing(load, failure) } else { loaded(load) }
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
        if let wait = liveGatewayRetryMs(
            request: load.playlist == nil ? .media : .manifest, failure: failure, failedAttempts: attempts)
        {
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
}
#endif
