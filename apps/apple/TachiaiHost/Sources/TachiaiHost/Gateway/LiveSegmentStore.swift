import Foundation
import TachiaiCore

/// The rewind buffer's bodies, in memory only: the host's half of the core's
/// `LiveCacheIndex`, as Android's `NativeLiveSegmentCache`. The index decides
/// what is kept, recorded and dropped; this holds the bytes and the
/// addresses, which it knows by the ids given here. Used on one queue.
final class LiveSegmentStore {
    private let index: LiveCacheIndex
    private let records: Bool
    private var declared: [String: LiveDeclaredSegment] = [:]
    private var addresses: [Int64: String] = [:]
    private var bodies: [String: Data] = [:]
    private var recording: [String: Int64] = [:]
    private var nextId: Int64 = 0
    private var windowMs: Int64 = 0
    /// The feed's distance behind live, from its player.
    var behindLiveMs: Int64 = 0

    init(maxBytes: Int64) {
        records = maxBytes > 0
        index = liveCacheIndexNew(maxBytes: maxBytes, recordMarginMs: liveCacheLimits().recordMarginMs)
    }

    var heldBytes: Int { bodies.values.reduce(0) { $0 + $1.count } }
    var retentionSpanMs: Int64 { liveRewindSpanMs(providerWindowMs: windowMs, behindLiveMs: behindLiveMs) }
    /// The declared addresses whose bodies are held.
    var cached: [String] { declared.keys.filter { bodies[$0] != nil } }

    func keeps(_ address: String) -> Bool { declared[address] != nil }

    func holds(_ address: String) -> Bool { bodies[address] != nil }

    /// The body the player asks for, if it is held.
    func body(_ address: String) -> Data? {
        asked(address)
        return bodies[address]
    }

    /// The player asks for what is not held: the rendition it plays is the
    /// one recorded.
    func asked(_ address: String) {
        if let segment = declared[address] { apply(.playerRequest(id: segment.id)) }
    }

    /// A body that is held, for the gateway itself.
    func stored(_ address: String) -> Data? { bodies[address] }

    /// Takes what a playlist's refresh declares; gives the addresses to record.
    func publish(_ published: HlsRecorderPublish, rendition: String) -> [String] {
        let segments = published.segments.map { segment -> Declaring in
            // HLS is one period, track and adaptation, as on Android.
            (uri: segment.uri, declared: { (id: Int64) in
                LiveDeclaredSegment(
                    id: id, periodKey: "hls", adaptationIndex: 0, track: 0, representationId: segment.rendition,
                    bandwidth: 0, startUs: segment.startMs * 1000, absoluteStartMs: segment.startMs,
                    absoluteEndMs: segment.endMs, initialization: false, sequence: segment.sequence)
            })
        }
        return publish(segments, windowMs: published.windowMs, rendition: rendition)
    }

    /// Takes the files a live DASH plan's window declares (#1745), every
    /// representation's at once; gives the addresses to record.
    func publish(_ files: [DashHlsDeclared], windowMs: Int64) -> [String] {
        let segments = files.map { file -> Declaring in
            (uri: file.url, declared: { (id: Int64) in
                LiveDeclaredSegment(
                    id: id, periodKey: file.periodKey, adaptationIndex: file.adaptationIndex, track: file.track,
                    representationId: file.representationId, bandwidth: file.bandwidth, startUs: file.startUs,
                    absoluteStartMs: file.startMs, absoluteEndMs: file.endMs, initialization: file.initialization,
                    sequence: -1)
            })
        }
        return publish(segments, windowMs: windowMs, rendition: nil)
    }

    /// A declared address, and its declaration once it has an id.
    private typealias Declaring = (uri: String, declared: (Int64) -> LiveDeclaredSegment)

    private func publish(_ segments: [Declaring], windowMs published: Int64, rendition: String?) -> [String] {
        windowMs = max(0, published)
        let listed = Set(segments.map(\.uri))
        let departed = declared.filter { !listed.contains($0.key) }.map(\.value.id)
        var added: [LiveDeclaredSegment] = []
        for segment in segments {
            let known = declared[segment.uri]
            let id = known?.id ?? recording[segment.uri] ?? nextId
            if id == nextId { nextId += 1 }
            let now = segment.declared(id)
            guard known != now else { continue }
            declared[segment.uri] = now
            addresses[id] = segment.uri
            added.append(now)
        }
        guard case .work(let work) = apply(.publish(
            added: added, departed: departed, windowMs: windowMs, rendition: rendition, behindLiveMs: behindLiveMs,
            recording: records))
        else { return [] }
        return follow(work)
    }

    /// Takes a fetched body; gives the addresses to record next.
    func put(_ address: String, _ body: Data) -> [String] {
        guard let segment = declared[address], bodies[address] == nil,
            case .stored(let kept, let work) = apply(.stored(
                id: segment.id, bytes: Int64(body.count), behindLiveMs: behindLiveMs))
        else { return [] }
        if kept { bodies[address] = body }
        return follow(work)
    }

    /// A recording ended, however it did.
    func recorded(_ address: String) {
        if let id = recording.removeValue(forKey: address) { apply(.recordingDone(id: id)) }
    }

    /// Drops the oldest, which the system asks for before it ends the app.
    func memoryWarning() {
        guard case .work(let work) = apply(.memoryWarning(behindLiveMs: behindLiveMs)) else { return }
        _ = follow(work)
    }

    /// Drops everything, and keeps nothing more.
    func clear() {
        declared = [:]
        addresses = [:]
        bodies = [:]
        recording = [:]
    }

    @discardableResult
    private func apply(_ operation: LiveCacheOperation) -> LiveCacheOutcome {
        liveCacheIndexApply(index: index, operations: [operation])[0]
    }

    private func follow(_ work: LiveCacheWork) -> [String] {
        for id in work.evictedByHorizon + work.evictedByBytes {
            if let address = addresses[id] { bodies[address] = nil }
        }
        for id in work.forgotten {
            guard let address = addresses.removeValue(forKey: id) else { continue }
            if declared[address]?.id == id { declared[address] = nil }
        }
        return work.record.compactMap { id in
            guard let address = addresses[id] else { return nil }
            recording[address] = id
            return address
        }
    }
}
