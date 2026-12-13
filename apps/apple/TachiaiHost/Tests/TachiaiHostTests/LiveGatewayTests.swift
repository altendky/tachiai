#if canImport(Network)
import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
import TachiaiCore
@testable import TachiaiHost
import XCTest

/// What the gateway of #1624 serves and refuses, asked as a player asks it.
final class LiveGatewayTests: XCTestCase {
    /// A provider that answers with given texts, and what it was asked for.
    private final class Provider: @unchecked Sendable {
        private let queue = DispatchQueue(label: "provider")
        private var server: LoopbackServer!
        private var answers: [String: String] = [:]
        private var paths: [String] = []

        init() {
            server = LoopbackServer(queue: queue) { [weak self] path, answer in
                guard let self else { return }
                paths.append(path)
                if let text = answers[path] { answer.whole("text/plain", Data(text.utf8)) } else { answer.refuse(404) }
            }
        }

        func start() async throws -> URL {
            try await server.start()
            return URL(string: "http://127.0.0.1:\(server.port)/live.m3u8")!
        }

        var asked: [String] { queue.sync { paths } }
        func answer(_ path: String, _ text: String) { queue.sync { answers[path] = text } }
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
        gateway = LiveGateway(.clip(source))
        entry = try await gateway.start()
    }

    override func tearDown() async throws {
        gateway.close()
        provider.stop()
    }

    private func get(_ address: URL) async throws -> (status: Int, text: String) {
        let (body, answer) = try await requests.data(from: address)
        return ((answer as? HTTPURLResponse)?.statusCode ?? 0, String(decoding: body, as: UTF8.self))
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
        let first = addresses(try await get(entry).text)
        XCTAssertEqual(first.count, 4)
        for address in first {
            XCTAssertEqual(address.host, "127.0.0.1")
            XCTAssertEqual(address.port, entry.port)
        }
        let body = try await get(first[0])
        XCTAssertEqual(body.text, "segment 1")
        while !gateway.idle { try await Task.sleep(for: .milliseconds(5)) }

        provider.answer("/live.m3u8", playlist(from: 3))
        let later = try await get(entry).text
        XCTAssertTrue(later.contains("#EXT-X-MEDIA-SEQUENCE:1\n"), later)
        XCTAssertEqual(addresses(later).prefix(4), first[...])
        let again = try await get(first[0])
        XCTAssertEqual(again.text, "segment 1")
        XCTAssertEqual(provider.asked.filter { $0 == "/1.mpegts" }.count, 1)
        XCTAssertEqual(gateway.read.counts.fromMemory, 1)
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
            while !gateway.idle { try await Task.sleep(for: .milliseconds(5)) }
            return addresses(try await get(qualities[0]).text)
        }
        let first = try await refresh(from: 1)
        while !gateway.idle { try await Task.sleep(for: .milliseconds(5)) }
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

    /// Any key ends the gateway, whatever it is, and nothing else of the
    /// stream is asked for.
    func testAKeyedStreamEndsIt() async throws {
        for tag in [
            "#EXT-X-KEY:METHOD=AES-128,URI=\"key\"\n", "#EXT-X-KEY:METHOD=SAMPLE-AES,URI=\"skd://key\"\n",
            "#EXT-X-SESSION-KEY:METHOD=AES-128,URI=\"key\"\n", "#EXT-X-KEY:METHOD=NONE\n", "#EXT-X-MAP:URI=\"init.mp4\"\n",
        ] {
            let keyed = LiveGateway(.clip(source))
            let entry = try await keyed.start()
            provider.answer("/live.m3u8", playlist(from: 1))
            let before = try await get(entry)
            provider.answer("/live.m3u8", playlist(from: 2, tag: tag))
            let refused = try await get(entry)
            XCTAssertEqual(refused.status, 403, tag)
            XCTAssertEqual(refused.text, "", tag)
            XCTAssertNotNil(keyed.stopped, tag)
            // Also what it served before.
            let segment = try await get(addresses(before.text)[0])
            XCTAssertEqual(segment.status, 403, tag)
            keyed.close()
        }
        XCTAssertFalse(provider.asked.contains { $0.contains("key") || $0.contains("init") })
    }

    /// The core admits each address, also one a playlist names.
    func testOnlyAdmittedAddressesAreAskedFor() async throws {
        provider.answer("/live.m3u8", playlist(from: 1).replacingOccurrences(of: "1.mpegts", with: "http://localhost:9/1.mpegts"))
        let listed = addresses(try await get(entry).text)
        let segment = try await get(listed[0])
        XCTAssertEqual(segment.status, 502)
        XCTAssertGreaterThan(gateway.read.counts.refused, 0)

        for address in ["https://ds-linear-abematv.akamaized.net/a.m3u8", "http://usher.ttvnw.net/a.m3u8", "https://example.com/a.m3u8"] {
            let other = LiveGateway(.twitch(URL(string: address)!))
            let status = try await get(try await other.start()).status
            XCTAssertEqual(status, 502, address)
            XCTAssertEqual(other.read.counts.refused, 1)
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

    func testTheProvidersRefusalIsPassedOn() async throws {
        let status = try await get(entry).status
        XCTAssertEqual(status, 404)
        XCTAssertNil(gateway.stopped)
    }
}
#endif
