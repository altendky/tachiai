#if canImport(Network)
import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
import TachiaiCore

/// The test of #1624: a server inside the app, between AVPlayer and one live
/// Twitch feed. It asks Twitch for each playlist and segment itself, so the
/// core checks every request, keeps recorded segments in memory and gives
/// AVPlayer the longer playlist of the core's recorder. Nothing is written to
/// disk or logged.
///
/// It serves unencrypted streams only. A playlist that names any key, or an
/// address that could not be replaced, ends the gateway: it must never carry
/// ABEMA or any keyed stream.
public final class LiveGateway: @unchecked Sendable {
    /// What the gateway may ask for.
    public struct Source: Sendable {
        let address: URL
        let admit: @Sendable (URL) -> Bool

        /// A live Twitch feed. The core admits each address; ABEMA's hosts are
        /// not among them.
        public static func twitch(_ address: URL) -> Source {
            Source(address: address) { twitchMediaAdmitted(kind: .live, url: $0.absoluteString) }
        }

        /// This repository's own clip, from a server in the same process.
        static func clip(_ address: URL) -> Source {
            Source(address: address) { $0.host == "127.0.0.1" && $0.port == address.port }
        }
    }

    /// What the trial varies. A choice the app keeps belongs in the core.
    struct Options: Sendable {
        /// Lists Twitch's low-latency hints as segments, as on Android.
        var hints = false
        var maxBytes = liveCacheLimits().maxBytes
        /// Told each segment the player asks for, and whether it was held.
        /// For this repository's clip only: an address is never logged.
        var asked: (@Sendable (URL, Bool) -> Void)?
    }

    /// Why the gateway stopped serving.
    enum Refusal: Error, Equatable {
        case encrypted
        case unsupported
    }

    struct Counts: Sendable {
        var playlists = 0
        var fromMemory = 0
        var joined = 0
        var fetched = 0
        var recorded = 0
        var failed = 0
        /// The player left before they were whole.
        var abandoned = 0
        var refused = 0
        var slowestRewriteMs = 0.0
    }

    /// A segment being fetched, for the player, the recording or both.
    private final class Flight {
        var body = Data()
        var answers: [LoopbackServer.Answer] = []
        var recording: Bool
        var task: URLSessionTask?
        var abandoned = false
        init(recording: Bool) { self.recording = recording }
    }

    private static let playlistBytes = 1_048_576
    private static let segmentBytes = 33_554_432

    private let source: Source
    private let options: Options
    private let queue = DispatchQueue(label: "live-gateway")
    /// Only who was given this path gets an answer.
    private let secret = (0..<4).map { _ in String(UInt32.random(in: 0...UInt32.max), radix: 36) }.joined()
    private let upstream: GatewayUpstream
    private let store: LiveSegmentStore
    private var server: LoopbackServer!

    private var recorder = HlsRecorderState(renditions: [], newestEndMs: nil, uses: 0, renditionCount: 0)
    private var playlists: [URL] = []
    /// What each segment name given to the player stands for now, by the
    /// core's number of its quality and then its sequence number.
    private var segments: [Int32: [Int64: URL]] = [:]
    private var flights: [String: Flight] = [:]
    private var waiting: [String] = []
    private var refusal: Refusal?
    private var counts = Counts()
    private var lastRefresh: HlsRecorderRefresh?

    public convenience init(_ source: Source) { self.init(source, options: Options()) }

    init(_ source: Source, options: Options) {
        self.source = source
        self.options = options
        upstream = GatewayUpstream(queue: queue, admit: source.admit)
        store = LiveSegmentStore(maxBytes: options.maxBytes)
        server = LoopbackServer(queue: queue) { [weak self] in self?.answer($0, $1) }
    }

    /// Starts it and gives the address for AVPlayer.
    public func start() async throws -> URL {
        try await server.start()
        return queue.sync {
            playlists = [source.address]
            return local("p0.m3u8")
        }
    }

    /// Ends it and drops everything it held.
    public func close() {
        queue.sync {
            server.stop()
            upstream.close()
            for flight in flights.values { flight.answers.forEach { $0.fail(503) } }
            flights = [:]
            waiting = []
            segments = [:]
        }
    }

    /// The player's distance behind live, which sizes the buffer.
    public func setBehindLive(ms: Int64) { queue.sync { store.behindLiveMs = max(0, ms) } }

    // MARK: For the trial

    /// Loses its listener and connections, as a suspended app may, and takes
    /// the same port again.
    func dropListener() { queue.sync { server.stop() } }
    func restartListener() async throws { try await server.start() }

    var listenerState: String { queue.sync { server.state } }
    var stopped: Refusal? { queue.sync { refusal } }
    var read: (counts: Counts, cache: LiveCacheSummary, refresh: HlsRecorderRefresh?, spanMs: Int64) {
        queue.sync {
            var counts = counts
            counts.refused = upstream.refused
            return (counts, store.summary, lastRefresh, store.retentionSpanMs)
        }
    }
    /// No recording is running or waiting.
    var idle: Bool { queue.sync { flights.isEmpty && waiting.isEmpty } }

    // MARK: Requests

    private func local(_ name: String) -> URL { URL(string: "http://127.0.0.1:\(server.port)/\(secret)/\(name)")! }

    private func answer(_ path: String, _ answer: LoopbackServer.Answer) {
        guard path.hasPrefix("/\(secret)/") else { return answer.refuse(404) }
        guard refusal == nil else { return answer.refuse(403) }
        let name = String(path.dropFirst(secret.count + 2))
        let number = Int(name.dropFirst().prefix { $0.isNumber }) ?? -1
        if name == "p\(number).m3u8", playlists.indices.contains(number) {
            playlist(playlists[number], answer)
        } else if let address = segment(named: name) {
            segment(address, answer)
        } else {
            answer.refuse(404)
        }
    }

    // MARK: Playlists

    private func playlist(_ address: URL, _ answer: LoopbackServer.Answer) {
        counts.playlists += 1
        var body = Data()
        upstream.get(address, limit: Self.playlistBytes) { body.append($0) } done: { [weak self] result in
            guard let self else { return }
            switch result {
            case .failure(.status(let status)): answer.refuse(status)
            case .failure: answer.refuse(502)
            case .success(let from):
                let began = Date()
                do throws(Refusal) {
                    let text = try serve(String(decoding: body, as: UTF8.self), key: address, from: from)
                    counts.slowestRewriteMs = max(counts.slowestRewriteMs, Date().timeIntervalSince(began) * 1000)
                    answer.whole("application/vnd.apple.mpegurl", Data(text.utf8))
                } catch {
                    refusal = error
                    answer.refuse(403)
                }
            }
        }
    }

    /// The playlist AVPlayer gets for the provider's.
    private func serve(_ provider: String, key: URL, from: URL) throws(Refusal) -> String {
        guard hlsPlaylistAdmission(text: provider) == .accepted else { throw .encrypted }
        let text = options.hints ? twitchLowLatencyPlaylist(text: provider) : provider
        guard let found = hlsPlaylistReferences(text: text) else { throw .unsupported }
        func resolve(_ references: [String]) throws(Refusal) -> [URL] {
            var addresses: [URL] = []
            for reference in references {
                guard let address = URL(string: reference, relativeTo: from)?.absoluteURL else { throw .unsupported }
                addresses.append(address)
            }
            return addresses
        }
        let replaced: String?
        switch found.kind {
        case .playlists:
            let addresses = try resolve(found.references).map { address in
                if let known = playlists.firstIndex(of: address) { return known }
                playlists.append(address)
                return playlists.count - 1
            }
            replaced = hlsReplaceReferences(text: text, addresses: addresses.map { local("p\($0).m3u8").absoluteString })
        case .segments:
            let provided = try resolve(found.references)
            if let references = hlsRecorderReferences(text: text) {
                let rewritten = hlsRecorderRewrite(input: HlsRecorderInput(
                    state: recorder, rendition: key.absoluteString, text: text,
                    uris: try resolve(references).map(\.absoluteString), cached: store.cached,
                    retentionSpanMs: store.retentionSpanMs))
                recorder = rewritten.state
                if let listing = rewritten.text, let publish = rewritten.publish, let refresh = rewritten.refresh {
                    lastRefresh = refresh
                    record(store.publish(publish, rendition: key.absoluteString))
                    replaced = hlsReplaceReferences(text: listing, addresses: names(publish, refresh))
                    break
                }
            }
            // A playlist of another shape, such as one that ended, has no
            // recorded history and is served as the provider's, as on Android.
            replaced = hlsReplaceReferences(text: text, addresses: provided.map(name))
        }
        guard let replaced else { throw .unsupported }
        return replaced
    }

    /// The addresses for a listing. A recording in another quality stands in
    /// for a segment once the provider drops it, and AVPlayer refuses a
    /// playlist whose sequence number changes its address. So the name stays
    /// and what it stands for changes.
    private func names(_ publish: HlsRecorderPublish, _ refresh: HlsRecorderRefresh) -> [String] {
        // The player may still ask for what left the listing just now.
        var known = (segments[refresh.rendition] ?? [:]).filter { $0.key >= refresh.firstSequence - 64 }
        for segment in publish.segments { known[segment.sequence] = URL(string: segment.uri) }
        segments[refresh.rendition] = known
        return publish.segments.map { local("s\(refresh.rendition)-\($0.sequence).mpegts").absoluteString }
    }

    /// The name of one segment outside a recorded listing: the one it has, or
    /// a new one.
    private func name(_ address: URL) -> String {
        for (rendition, known) in segments {
            if let sequence = known.first(where: { $0.value == address })?.key {
                return local("s\(rendition)-\(sequence).mpegts").absoluteString
            }
        }
        let next = (segments[0]?.keys.max() ?? -1) + 1
        segments[0, default: [:]][next] = address
        return local("s0-\(next).mpegts").absoluteString
    }

    private func segment(named name: String) -> URL? {
        guard name.hasPrefix("s"), name.hasSuffix(".mpegts") else { return nil }
        let parts = name.dropFirst().dropLast(7).split(separator: "-", omittingEmptySubsequences: false)
        guard parts.count == 2, let rendition = Int32(parts[0]), let sequence = Int64(parts[1]) else { return nil }
        return segments[rendition]?[sequence]
    }

    // MARK: Segments

    private func segment(_ address: URL, _ answer: LoopbackServer.Answer) {
        let key = address.absoluteString
        let held = store.body(key)
        options.asked?(address, held != nil)
        if let held {
            counts.fromMemory += 1
            return answer.whole("video/mp2t", held)
        }
        answer.abandoned = { [weak self, weak answer] in
            guard let self, let flight = flights[key] else { return }
            flight.answers.removeAll { $0 === answer }
            if flight.answers.isEmpty, !flight.recording {
                flight.abandoned = true
                flight.task?.cancel()
            }
        }
        if let flight = flights[key] {
            counts.joined += 1
            flight.answers.append(answer)
            pass(flight.body, to: answer)
        } else {
            counts.fetched += 1
            fetch(address, for: answer)
        }
    }

    /// What has arrived so far, as it arrives.
    private func pass(_ data: Data, to answer: LoopbackServer.Answer) {
        guard !data.isEmpty else { return }
        answer.begin(200, type: "video/mp2t", length: nil)
        answer.send(data)
    }

    private func record(_ addresses: [String]) {
        waiting += addresses
        recordNext()
    }

    private func recordNext() {
        while !waiting.isEmpty, flights.values.filter(\.recording).count < liveCacheLimits().recordingThreads {
            let key = waiting.removeFirst()
            if let flight = flights[key] {
                flight.recording = true
            } else if store.keeps(key), !store.holds(key), let address = URL(string: key) {
                counts.recorded += 1
                fetch(address, for: nil)
            } else {
                store.recorded(key)
            }
        }
    }

    private func fetch(_ address: URL, for answer: LoopbackServer.Answer?) {
        let key = address.absoluteString
        let flight = Flight(recording: answer == nil)
        if let answer { flight.answers.append(answer) }
        flights[key] = flight
        flight.task = upstream.get(address, limit: Self.segmentBytes) { [weak self] data in
            flight.body.append(data)
            flight.answers.forEach { self?.pass(data, to: $0) }
        } done: { [weak self] result in
            guard let self else { return }
            flights[key] = nil
            var next: [String] = []
            switch result {
            case .success:
                flight.answers.forEach { $0.finish() }
                next = store.put(key, flight.body)
            case .failure(let failure):
                if flight.abandoned { counts.abandoned += 1 } else { counts.failed += 1 }
                let status = if case .status(let status) = failure { status } else { 502 }
                flight.answers.forEach { $0.fail(status) }
            }
            if flight.recording { store.recorded(key) }
            record(next)
        }
    }
}
#endif
