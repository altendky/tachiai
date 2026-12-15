#if canImport(Network)
import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
import TachiaiCore
@testable import TachiaiHost
import XCTest

/// A live DASH channel served to AVPlayer as HLS, its segments decrypted in
/// memory (#1733), asked as a player asks it. ABEMA's CDN is a stand-in that
/// answers the gateway's own session with the made-up vectors of
/// `DashFixture`.
final class DashGatewayTests: XCTestCase {
    /// Stands in for ABEMA's CDN: the manifest, every initialization and
    /// every segment.
    private final class CDN: URLProtocol {
        struct State {
            var manifest = ""
            var manifestStatus = 200
            var segment = DashFixture.segment
            var segmentStatus = 200
            var asked: [String] = []
        }

        private static let lock = NSLock()
        nonisolated(unsafe) private static var state = State()
        static func change(_ change: (inout State) -> Void) { lock.withLock { change(&state) } }
        static var asked: [String] { lock.withLock { state.asked } }

        override class func canInit(with request: URLRequest) -> Bool { true }
        override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
        override func startLoading() {
            let url = request.url!
            let (status, body): (Int, Data) = Self.lock.withLock {
                Self.state.asked.append(url.path)
                if url.path.hasSuffix(".mpd") { return (Self.state.manifestStatus, Data(Self.state.manifest.utf8)) }
                if url.path.contains("/clear/") {
                    return (200, url.path.hasSuffix("/init.mp4") ? DashFixture.clearInitialization : DashFixture.clearPeriodSegment)
                }
                if url.path.hasSuffix("/init.mp4") { return (200, DashFixture.initialization) }
                return (Self.state.segmentStatus, Self.state.segment)
            }
            let answer = HTTPURLResponse(
                url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: ["Content-Length": String(body.count)])!
            client?.urlProtocol(self, didReceive: answer, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: body)
            client?.urlProtocolDidFinishLoading(self)
        }
        override func stopLoading() {}
    }

    private final class Lines: @unchecked Sendable {
        private let lock = NSLock()
        private var lines: [String] = []
        @Sendable func add(_ line: String) { lock.withLock { lines.append(line) } }
        var all: [String] { lock.withLock { lines } }
        /// Without the notes of how the stream is served.
        var failures: [String] { all.filter { !$0.hasPrefix("PLAN ") && !$0.hasPrefix("INIT ") } }
    }

    /// The wall clock of the manifest's times, which a test moves on.
    private static let nowS: Int64 = 1_800_000_000
    private final class Wall: @unchecked Sendable {
        private let lock = NSLock()
        private var s = DashGatewayTests.nowS
        var ms: Int64 { lock.withLock { s * 1000 } }
        func advance(_ by: Int64) { lock.withLock { s += by } }
    }
    private let wall = Wall()
    private let requests = {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.timeoutIntervalForRequest = 10
        return URLSession(configuration: configuration)
    }()
    private let notes = Lines()
    private var gateway: LiveGateway!
    private var entry: URL!

    override func setUp() async throws {
        CDN.change { $0 = CDN.State() }
        CDN.change { $0.manifest = DashFixture.document(first: Self.nowS - 20, count: 10) }
    }

    override func tearDown() async throws { gateway?.close() }

    private func start(
        keys: [String: Data] = [DashFixture.keyId: DashFixture.key], kind: FeedPlaybackKind = .live,
        first: (document: String, fetchedAtMs: Int64)? = nil
    ) async throws {
        let manifest = DashFixture.manifest
        let refreshes = try XCTUnwrap(AbemaManifestRefreshes([DashFixture.keyId]))
        gateway = LiveGateway(
            dash: DashFeed(
                manifest: try XCTUnwrap(URL(string: manifest)), admission: .abema, keys: keys, accepts: refreshes.accepts,
                first: first),
            kind: kind, configure: { $0.protocolClasses = [CDN.self] }, wallMs: { [wall] in wall.ms }, notes: notes.add
        ) { AbemaPlayback.allows($0, $1, ofManifest: manifest) }
        entry = try await gateway.start()
    }

    private func get(_ address: URL) async throws -> (status: Int, body: Data) {
        let (body, answer) = try await requests.data(from: address)
        return ((answer as? HTTPURLResponse)?.statusCode ?? 0, body)
    }

    private func text(_ address: URL) async throws -> String { String(decoding: try await get(address).body, as: UTF8.self) }

    private func addresses(_ text: String) -> [URL] {
        text.split(separator: "\n").compactMap { line in
            if line.hasPrefix("#EXT-X-MAP:URI=\"") || line.hasPrefix("#EXT-X-MEDIA:") {
                return line.split(separator: "URI=\"").last.flatMap { URL(string: String($0.prefix { $0 != "\"" })) }
            }
            return line.hasPrefix("#") ? nil : URL(string: String(line))
        }
    }

    func testThePlayerIsGivenHlsAndClearMedia() async throws {
        try await start()
        let multivariant = try await text(entry)
        XCTAssertEqual(multivariant.components(separatedBy: "#EXT-X-STREAM-INF:").count, 3, multivariant)
        // Two sound tiers of one language are one sound.
        XCTAssertEqual(multivariant.components(separatedBy: "#EXT-X-MEDIA:").count, 2, multivariant)
        XCTAssertFalse(multivariant.contains(DashFixture.host))
        XCTAssertEqual(gateway.renditions.count, 2)

        let picture = try XCTUnwrap(addresses(multivariant).last)
        let playlist = try await text(picture)
        XCTAssertTrue(playlist.contains("#EXT-X-PROGRAM-DATE-TIME:"), playlist)
        XCTAssertFalse(playlist.contains("#EXT-X-KEY"))
        XCTAssertFalse(playlist.contains(DashFixture.host))
        XCTAssertFalse(playlist.contains("ENDLIST"))
        let listed = addresses(playlist)
        XCTAssertEqual(listed.count, 11)
        XCTAssertFalse(gateway.newestSegments.isEmpty)

        let initialization = try await get(listed[0])
        XCTAssertEqual(initialization.status, 200)
        XCTAssertEqual(initialization.body, DashFixture.clearInitialization)
        let segment = try await get(listed[5])
        XCTAssertEqual(segment.status, 200)
        XCTAssertEqual(segment.body, DashFixture.clearSegment)
        XCTAssertNil(gateway.failure)
        XCTAssertTrue(notes.failures.isEmpty, "\(notes.all)")
        // Debug notes tell how it is served, as counts and names only.
        try await eventually("the notes", within: 5) { notes.all.contains("INIT licensed d=0") }
        let plan = try XCTUnwrap(notes.all.first)
        XCTAssertTrue(plan.hasPrefix("PLAN periods=1 newest=0 after_stale=0 buffered=0 oldest_s="), plan)
        XCTAssertEqual(plan.components(separatedBy: "/0-0t2").count, 5, plan)
    }

    /// A segment asked for before its initialization waits for it.
    func testASegmentIsDecryptedBeforeItsInitializationIsAsked() async throws {
        try await start()
        let multivariant = try await text(entry)
        let picture = try XCTUnwrap(addresses(multivariant).last)
        let listed = addresses(try await text(picture))
        let segment = try await get(listed[3])
        XCTAssertEqual(segment.body, DashFixture.clearSegment)
        XCTAssertEqual(CDN.asked.filter { $0.hasSuffix("/init.mp4") }.count, 1)
        let initialization = try await get(listed[0])
        XCTAssertEqual(initialization.body, DashFixture.clearInitialization)
        XCTAssertEqual(CDN.asked.filter { $0.hasSuffix("/init.mp4") }.count, 1)
    }

    /// A clear period after the protected one (#1743): after a discontinuity,
    /// its initialization and segments pass to the player as they are.
    func testAClearPeriodPassesAsItIs() async throws {
        CDN.change { $0.manifest = DashFixture.document(first: Self.nowS - 40, count: 10, clearCount: 10) }
        try await start()
        let multivariant = try await text(entry)
        XCTAssertEqual(multivariant.components(separatedBy: "#EXT-X-STREAM-INF:").count, 3, multivariant)
        let picture = try XCTUnwrap(addresses(multivariant).last)
        let playlist = try await text(picture)
        XCTAssertEqual(playlist.components(separatedBy: "#EXT-X-DISCONTINUITY\n").count, 2, playlist)
        XCTAssertFalse(playlist.contains(DashFixture.host))
        // Six protected segments in the window, then the clear period's ten,
        // each period after its initialization.
        let listed = addresses(playlist)
        XCTAssertEqual(listed.count, 18)
        let protected = try await get(listed[3])
        XCTAssertEqual(protected.body, DashFixture.clearSegment)
        let clear = try await get(listed[9])
        XCTAssertEqual(clear.status, 200)
        XCTAssertEqual(clear.body, DashFixture.clearPeriodSegment)
        let clearInitialization = try await get(listed[7])
        XCTAssertEqual(clearInitialization.body, DashFixture.clearInitialization)
        let initialization = try await get(listed[0])
        XCTAssertEqual(initialization.body, DashFixture.clearInitialization)
        XCTAssertEqual(CDN.asked.filter { $0.hasSuffix("/init.mp4") }.count, 2)
        XCTAssertNil(gateway.failure)
        XCTAssertTrue(notes.failures.isEmpty, "\(notes.all)")
        XCTAssertEqual(notes.all.first?.hasPrefix("PLAN periods=2 newest=1 after_stale=0 buffered=0 oldest_s="), true, "\(notes.all)")
        XCTAssertTrue(notes.all.contains("INIT licensed d=0"), "\(notes.all)")
        XCTAssertTrue(notes.all.contains("INIT clear d=1"), "\(notes.all)")
    }

    func testTheManifestIsReadAgainAndItsNewSegmentsListed() async throws {
        try await start()
        let multivariant = try await text(entry)
        let picture = try XCTUnwrap(addresses(multivariant).last)
        let before = try await text(picture)
        wall.advance(6)
        CDN.change { $0.manifest = DashFixture.document(first: Self.nowS - 14, count: 10) }
        try await eventually("a refresh", within: 5) { CDN.asked.filter { $0.hasSuffix(".mpd") }.count >= 2 }
        var after = before
        let end = Date().addingTimeInterval(5)
        while after == before, Date() < end {
            try await Task.sleep(for: .milliseconds(20))
            after = try await text(picture)
        }
        XCTAssertNotEqual(after, before)
        // Each segment keeps its number: the window moved on by three.
        let sequence = { (text: String) in
            text.split(separator: "\n").first { $0.hasPrefix("#EXT-X-MEDIA-SEQUENCE:") }.flatMap { Int($0.dropFirst(22)) }
        }
        let first = try XCTUnwrap(sequence(before))
        XCTAssertEqual(sequence(after), first + 3)
        XCTAssertNil(gateway.failure)
    }

    /// The manifest its owner already read is planned first, not asked for
    /// again (#1749); a live one is read again on the plan's schedule.
    func testAManifestAlreadyReadIsNotAskedForAgain() async throws {
        try await start(first: (DashFixture.document(first: Self.nowS - 20, count: 10), wall.ms))
        XCTAssertTrue(CDN.asked.isEmpty, "\(CDN.asked)")
        let multivariant = try await text(entry)
        let picture = try XCTUnwrap(addresses(multivariant).last)
        let playlist = try await text(picture)
        XCTAssertEqual(addresses(playlist).count, 11)
        try await eventually("a refresh", within: 5) { CDN.asked.contains { $0.hasSuffix(".mpd") } }
        XCTAssertNil(gateway.failure)
    }

    /// The rewind buffer (#1745): what the player played stays listed, with
    /// its numbers, after the manifest dropped it, and is served from memory,
    /// decrypted as it is asked for.
    func testWhatLeftTheManifestIsServedFromTheRewindBuffer() async throws {
        try await start()
        let multivariant = try await text(entry)
        let picture = try XCTUnwrap(addresses(multivariant).last)
        let before = try await text(picture)
        let played = addresses(before).filter { $0.lastPathComponent.hasPrefix("s") }
        XCTAssertEqual(played.count, 10)
        for segment in played { _ = try await get(segment) }
        wall.advance(20)
        CDN.change { $0.manifest = DashFixture.document(first: Self.nowS, count: 10) }
        let segments = { (text: String) in self.addresses(text).filter { $0.lastPathComponent.hasPrefix("s") } }
        var after = before
        let end = Date().addingTimeInterval(5)
        while segments(after).count != 20, Date() < end {
            try await Task.sleep(for: .milliseconds(20))
            after = try await text(picture)
        }
        XCTAssertEqual(Array(segments(after).prefix(10)), played, after)
        let sequence = { (text: String) in
            text.split(separator: "\n").first { $0.hasPrefix("#EXT-X-MEDIA-SEQUENCE:") }.flatMap { Int($0.dropFirst(22)) }
        }
        XCTAssertEqual(sequence(after), sequence(before))
        // The provider no longer has it; the buffer does.
        CDN.change { $0.segmentStatus = 404 }
        let oldest = try await get(played[0])
        XCTAssertEqual(oldest.status, 200)
        XCTAssertEqual(oldest.body, DashFixture.clearSegment)
        XCTAssertNil(gateway.failure)
        XCTAssertGreaterThan(gateway.heldBytes, 0)
    }

    /// A broadcast's catch-up (#1747), a static manifest, is one whole
    /// presentation: read once, listed whole with its end, and served with no
    /// rewind buffer.
    func testAStaticManifestIsServedWhole() async throws {
        CDN.change {
            $0.manifest = DashFixture.document(first: 0, count: 10).replacingOccurrences(
                of: #"type="dynamic""#, with: #"type="static" mediaPresentationDuration="PT20S""#)
        }
        try await start(kind: .replay)
        let multivariant = try await text(entry)
        let picture = try XCTUnwrap(addresses(multivariant).last)
        let playlist = try await text(picture)
        XCTAssertTrue(playlist.contains("#EXT-X-PLAYLIST-TYPE:VOD"), playlist)
        XCTAssertTrue(playlist.hasSuffix("#EXT-X-ENDLIST\n"), playlist)
        XCTAssertFalse(playlist.contains("#EXT-X-PROGRAM-DATE-TIME:"))
        let segments = addresses(playlist).filter { $0.lastPathComponent.hasPrefix("s") }
        XCTAssertEqual(segments.count, 10)
        let segment = try await get(segments[9])
        XCTAssertEqual(segment.status, 200)
        XCTAssertEqual(segment.body, DashFixture.clearSegment)
        wall.advance(10)
        try await Task.sleep(for: .seconds(2))
        XCTAssertEqual(CDN.asked.filter { $0.hasSuffix(".mpd") }.count, 1)
        XCTAssertEqual(gateway.heldBytes, 0)
        XCTAssertNil(gateway.failure)
        XCTAssertTrue(notes.failures.isEmpty, "\(notes.all)")
    }

    /// One licence covers the stream: another key ID is not played.
    func testARefreshThatNamesAnotherKeyEndsTheFeed() async throws {
        try await start()
        _ = try await text(entry)
        wall.advance(6)
        CDN.change { $0.manifest = DashFixture.document(first: Self.nowS - 14, count: 10, keyId: DashFixture.otherKeyId) }
        try await eventually("the end of the feed", within: 5) { gateway.failure != nil }
        XCTAssertEqual(gateway.failure?.reason, .unsupportedMedia)
        XCTAssertEqual(notes.failures, ["MANIFEST_REFUSED"])
    }

    func testAnInitializationOfAKeyNotLicensedEndsTheFeed() async throws {
        try await start(keys: [DashFixture.otherKeyId: DashFixture.key])
        let multivariant = try await text(entry)
        let picture = try XCTUnwrap(addresses(multivariant).last)
        let listed = addresses(try await text(picture))
        // The feed ends with the request, whose connection may close first.
        let initialization = try? await get(listed[0])
        XCTAssertNotEqual(initialization?.status, 200)
        XCTAssertTrue(initialization?.body.isEmpty ?? true)
        XCTAssertEqual(gateway.failure?.reason, .unsupportedMedia)
        XCTAssertEqual(notes.failures, ["INIT_REFUSED encrypted"])
    }

    func testASegmentThatCannotBeDecryptedEndsTheFeed() async throws {
        CDN.change { $0.segment = Data("not a segment".utf8) }
        try await start()
        let multivariant = try await text(entry)
        let picture = try XCTUnwrap(addresses(multivariant).last)
        let listed = addresses(try await text(picture))
        let segment = try? await get(listed[2])
        XCTAssertNotEqual(segment?.status, 200)
        XCTAssertEqual(gateway.failure?.reason, .unsupportedMedia)
        XCTAssertEqual(notes.failures, ["SEGMENT_REFUSED unsupported"])
    }

    func testARefusedManifestEndsTheFeed() async throws {
        CDN.change { $0.manifestStatus = 403 }
        try await start()
        let multivariant = try? await get(entry)
        XCTAssertNotEqual(multivariant?.status, 200)
        try await eventually("the end of the feed", within: 5) { gateway.failure != nil }
        XCTAssertEqual(gateway.failure?.reason, .httpRejected)
        XCTAssertEqual(gateway.failure?.httpStatus, 403)
    }

    /// A manifest that declares a file on another host is not served.
    func testAManifestWhoseFilesAreNotAdmittedEndsTheFeed() async throws {
        CDN.change {
            $0.manifest = DashFixture.document(first: Self.nowS - 20, count: 10).replacingOccurrences(
                of: "initialization=\"$RepresentationID$/init.mp4\"",
                with: "initialization=\"https://example.com/$RepresentationID$/init.mp4\"")
        }
        try await start()
        _ = try? await get(entry)
        try await eventually("the end of the feed", within: 5) { gateway.failure != nil }
        XCTAssertEqual(gateway.failure?.reason, .mediaBlocked)
        XCTAssertEqual(notes.failures, ["PLAN_REFUSED notAdmitted notAdmitted"])
    }

    func testTheKeyIsNeverWritten() async throws {
        try await start(keys: [DashFixture.otherKeyId: DashFixture.key])
        let multivariant = try await text(entry)
        let picture = try XCTUnwrap(addresses(multivariant).last)
        let listed = addresses(try await text(picture))
        _ = try? await get(listed[0])
        let written = notes.all.joined()
        XCTAssertFalse(written.contains("CANARY"))
        XCTAssertFalse(written.contains(canaryToken))
        XCTAssertFalse(written.contains(DashFixture.keyId))
    }
}
#endif
