#if canImport(Network)
import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
import TachiaiCore
@testable import TachiaiHost
import XCTest

/// What the live gateway serves and refuses, asked as a player asks it.
final class LiveGatewayTests: XCTestCase {
    /// A provider that answers with given texts, and what it was asked for.
    private final class Provider: @unchecked Sendable {
        private let queue = DispatchQueue(label: "provider")
        private var server: LoopbackServer!
        private var answers: [String: String] = [:]
        private var status = 404
        private var paths: [String] = []

        init() {
            server = LoopbackServer(queue: queue) { [weak self] path, answer in
                guard let self else { return }
                paths.append(path)
                if let text = answers[path] { answer.whole("text/plain", Data(text.utf8)) } else { answer.refuse(status) }
            }
        }

        func start() async throws -> URL {
            try await server.start()
            return URL(string: "http://127.0.0.1:\(server.port)/live.m3u8")!
        }

        var asked: [String] { queue.sync { paths } }
        func answer(_ path: String, _ text: String) { queue.sync { answers[path] = text } }
        /// Answers everything with this status from now on.
        func refuse(_ status: Int) {
            queue.sync {
                answers = [:]
                self.status = status
            }
        }
        func stop() { queue.sync { server.stop() } }
    }

    private let requests = URLSession(configuration: .ephemeral)
    private var provider: Provider!
    private var gateway: LiveGateway!
    private var entry: URL!
    private var source: URL!

    override func setUp() async throws {
        provider = Provider()
        source = try await provider.start()
        (gateway, entry) = try await started()
    }

    override func tearDown() async throws {
        gateway.close()
        provider.stop()
    }

    private func started(maxBytes: Int64 = liveCacheLimits().maxBytes) async throws -> (LiveGateway, URL) {
        let port = source.port
        let gateway = LiveGateway(source, maxBytes: maxBytes) { $0.host == "127.0.0.1" && $0.port == port }
        return (gateway, try await gateway.start())
    }

    private func get(_ address: URL) async throws -> (status: Int, text: String) {
        let (body, answer) = try await requests.data(from: address)
        return ((answer as? HTTPURLResponse)?.statusCode ?? 0, String(decoding: body, as: UTF8.self))
    }

    /// Asks for what is refused, which may also end the connection.
    private func refused(_ address: URL) async -> Bool {
        guard let answer = try? await get(address) else { return true }
        return answer.status != 200 && answer.text.isEmpty
    }

    private func rest() async throws {
        while !gateway.idle { try await Task.sleep(for: .milliseconds(5)) }
    }

    private func playlist(from first: Int, _ count: Int = 4, tag: String = "", name: String = "") -> String {
        let segments = (first..<first + count).map { "\(tag)#EXTINF:2.000,live\n\(name)\($0).mpegts\n" }.joined()
        return "#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXT-X-MEDIA-SEQUENCE:\(first)\n\(segments)"
    }

    private func addresses(_ text: String) -> [URL] {
        text.split(separator: "\n").filter { !$0.hasPrefix("#") }.compactMap { URL(string: String($0)) }
    }

    func testSegmentsTheProviderDroppedAreListedAndServedFromMemory() async throws {
        for number in 1..<20 { provider.answer("/\(number).mpegts", "segment \(number)") }
        provider.answer("/live.m3u8", playlist(from: 1))
        let listing = try await get(entry).text
        XCTAssertTrue(listing.contains("#EXT-X-TARGETDURATION:2\n"), listing)
        let first = addresses(listing)
        XCTAssertEqual(first.count, 4)
        for address in first {
            XCTAssertEqual(address.host, "127.0.0.1")
            XCTAssertEqual(address.port, entry.port)
        }
        try await rest()
        XCTAssertGreaterThan(gateway.heldBytes, 0)
        let body = try await get(first[0])
        XCTAssertEqual(body.text, "segment 1")

        provider.answer("/live.m3u8", playlist(from: 3))
        let later = try await get(entry).text
        XCTAssertTrue(later.contains("#EXT-X-MEDIA-SEQUENCE:1\n"), later)
        XCTAssertEqual(addresses(later).prefix(4), first[...])
        let again = try await get(first[0])
        XCTAssertEqual(again.text, "segment 1")
        XCTAssertEqual(provider.asked.filter { $0 == "/1.mpegts" }.count, 1)
        XCTAssertNil(gateway.failure)

        gateway.close()
        XCTAssertEqual(gateway.heldBytes, 0)
        let gone = await refused(first[0])
        XCTAssertTrue(gone)
    }

    /// AVPlayer refuses a playlist in which a sequence number changes its
    /// address, also when a recording in another quality now stands in.
    func testASegmentKeepsItsAddressWhenAnotherQualityStandsIn() async throws {
        provider.answer("/live.m3u8", """
            #EXTM3U
            #EXT-X-STREAM-INF:BANDWIDTH=2000000
            high.m3u8
            #EXT-X-STREAM-INF:BANDWIDTH=1000000
            low.m3u8

            """)
        let qualities = addresses(try await get(entry).text)
        for number in 1..<20 { provider.answer("/low\(number).mpegts", "low \(number)") }
        func refresh(from first: Int) async throws -> [URL] {
            for name in ["low", "high"] {
                provider.answer("/\(name).m3u8", playlist(from: first, name: name))
            }
            _ = try await get(qualities[1])
            try await rest()
            return addresses(try await get(qualities[0]).text)
        }
        let first = try await refresh(from: 1)
        try await rest()
        let later = try await refresh(from: 3)
        XCTAssertEqual(later.prefix(4), first[...])
        // The high quality's own segments were never to be had.
        let body = try await get(later[0])
        XCTAssertEqual(body.text, "low 1")
    }

    /// A stream that ended is the provider's own playlist, without history.
    func testTheEndIsServed() async throws {
        provider.answer("/live.m3u8", playlist(from: 1))
        let first = addresses(try await get(entry).text)
        provider.answer("/live.m3u8", playlist(from: 2, 3) + "#EXT-X-ENDLIST\n")
        let ended = try await get(entry)
        XCTAssertEqual(ended.status, 200)
        XCTAssertTrue(ended.text.contains("#EXT-X-ENDLIST"))
        XCTAssertEqual(addresses(ended.text)[...], first[1...])
    }

    /// Any key ends the feed, and nothing else of the stream is asked for or
    /// served, also what was before.
    func testAKeyedStreamEndsTheFeed() async throws {
        for tag in [
            "#EXT-X-KEY:METHOD=AES-128,URI=\"key\"\n", "#EXT-X-KEY:METHOD=SAMPLE-AES,URI=\"skd://key\"\n",
            "#EXT-X-SESSION-KEY:METHOD=AES-128,URI=\"key\"\n", "#EXT-X-MAP:URI=\"init.mp4\"\n",
        ] {
            let (keyed, entry) = try await started()
            provider.answer("/live.m3u8", playlist(from: 1))
            let before = try await get(entry)
            provider.answer("/live.m3u8", playlist(from: 2, tag: tag))
            let withheld = await refused(entry)
            XCTAssertTrue(withheld, tag)
            XCTAssertEqual(keyed.failure?.reason, .unsupportedMedia, tag)
            let segment = await refused(addresses(before.text)[0])
            XCTAssertTrue(segment, tag)
            XCTAssertEqual(keyed.heldBytes, 0)
            keyed.close()
        }
        XCTAssertFalse(provider.asked.contains { $0.contains("key") || $0.contains("init") })
    }

    /// The core admits each address, also one a playlist names.
    func testOnlyAdmittedAddressesAreAskedFor() async throws {
        provider.answer("/live.m3u8", playlist(from: 1).replacingOccurrences(of: "1.mpegts", with: "http://localhost:9/1.mpegts"))
        let listed = addresses(try await get(entry).text)
        let withheld = await refused(listed[0])
        XCTAssertTrue(withheld)
        XCTAssertEqual(gateway.failure?.reason, .mediaBlocked)

        for address in [
            "https://ds-linear-abematv.akamaized.net/a.m3u8", "http://usher.ttvnw.net/a.m3u8", "https://example.com/a.m3u8",
        ] {
            let other = LiveGateway(URL(string: address)!)
            let withheld = await refused(try await other.start())
            XCTAssertTrue(withheld, address)
            XCTAssertEqual(other.failure?.reason, .mediaBlocked, address)
            other.close()
        }
        XCTAssertTrue(twitchMediaAdmitted(kind: .live, url: "https://usher.ttvnw.net/a.m3u8"))
    }

    func testOnlyThePathGivenIsAnswered() async throws {
        provider.answer("/live.m3u8", playlist(from: 1))
        let parts = URLComponents(url: entry, resolvingAgainstBaseURL: false)!
        for path in ["/", "/p0.m3u8", "/wrong/p0.m3u8", String(parts.path.dropLast()), entry.deletingLastPathComponent().path + "/p1.m3u8"] {
            var other = parts
            other.path = path
            let status = try await get(other.url!).status
            XCTAssertEqual(status, 404, path)
        }
        var named = parts
        named.host = "localhost"
        let status = try? await get(named.url!).status
        XCTAssertNotEqual(status, 200)
        XCTAssertEqual(provider.asked, [])
    }

    /// A refusal ends the feed at once, with the status Android names.
    func testARefusalFailsTheFeed() async throws {
        provider.answer("/live.m3u8", playlist(from: 1))
        _ = try await get(entry)
        try await rest()
        XCTAssertNil(gateway.failure)
        provider.refuse(403)
        let withheld = await refused(entry)
        XCTAssertTrue(withheld)
        XCTAssertEqual(gateway.failure?.reason, .httpRejected)
        XCTAssertEqual(gateway.failure?.httpStatus, 403)
        XCTAssertEqual(provider.asked.filter { $0 == "/live.m3u8" }.count, 2)
    }

    /// A server error is asked again while the player waits.
    func testAServerErrorIsAskedAgain() async throws {
        provider.refuse(503)
        let answer = Task { [requests, entry] in try await requests.data(from: entry!).1 as? HTTPURLResponse }
        while provider.asked.count < 2 { try await Task.sleep(for: .milliseconds(5)) }
        provider.answer("/live.m3u8", playlist(from: 1))
        let status = try await answer.value?.statusCode
        XCTAssertEqual(status, 200)
        XCTAssertNil(gateway.failure)
    }

    /// What only the rewind buffer lists may be gone by the time it is asked
    /// for, which is no failure of the stream.
    func testAnEvictedSegmentFailsOnlyItsRequest() async throws {
        let (small, entry) = try await started(maxBytes: 20)
        defer { small.close() }
        for number in 1..<20 { provider.answer("/\(number).mpegts", "segment \(number)") }
        provider.answer("/live.m3u8", playlist(from: 1))
        let first = addresses(try await get(entry).text)
        _ = try await get(first[0])
        provider.answer("/live.m3u8", playlist(from: 3))
        let later = addresses(try await get(entry).text)
        for address in later.suffix(4) { _ = try await get(address) }
        while !small.idle { try await Task.sleep(for: .milliseconds(5)) }
        provider.refuse(404)
        let gone = await refused(first[0])
        XCTAssertTrue(gone)
        XCTAssertNil(small.failure)
    }
}
#endif
