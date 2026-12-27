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
        private var slow = false
        private var held: [String: LoopbackServer.Answer] = [:]
        private var holding: Set<String> = []

        init() {
            server = LoopbackServer(queue: queue) { [weak self] path, answer in
                guard let self else { return }
                paths.append(path)
                if holding.contains(path) {
                    held[path] = answer
                } else if slow, path.hasSuffix(".mpegts"), let text = answers[path] {
                    answer.begin("video/mp2t")
                    answer.send(Data(text.utf8))
                    queue.asyncAfter(deadline: .now() + .milliseconds(30)) {
                        answer.send(Data(text.utf8))
                        answer.finish()
                    }
                } else if let text = answers[path] { answer.whole("text/plain", Data(text.utf8)) } else { answer.refuse(status) }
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
        /// Takes its time over each segment from now on, and sends it twice.
        func slowDown() { queue.sync { slow = true } }
        /// Leaves this path without an answer until it is refused.
        func hold(_ path: String) { queue.sync { _ = holding.insert(path) } }
        func refuse(held path: String, _ status: Int) { queue.sync { held.removeValue(forKey: path)?.refuse(status) } }
        func stop() { queue.sync { server.stop() } }
    }

    private let requests = {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.timeoutIntervalForRequest = 10
        return URLSession(configuration: configuration)
    }()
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

    private func started(
        maxBytes: Int64 = liveCacheLimits().maxBytes, live: Bool = true, keys: HlsKeys = .refused
    ) async throws -> (LiveGateway, URL) {
        let port = source.port
        let gateway = LiveGateway(source, maxBytes: maxBytes, live: live, keys: keys) { address, request in
            address.host == "127.0.0.1" && address.port == port && (request == .key) == address.path.hasPrefix("/key")
        }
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
        try await eventually("the end of every request") { gateway.idle }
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

    /// A replay's 404 says nothing about a live channel, as on Android.
    func testOnlyALiveStreamIsSaidToBeMissing() async throws {
        provider.refuse(404)
        for (live, cause) in [(true, PlayerFailureCategory.liveStreamMissing), (false, .ioUnspecified)] {
            let (gateway, entry) = try await started(live: live)
            defer { gateway.close() }
            let gone = await refused(entry)
            XCTAssertTrue(gone)
            XCTAssertEqual(gateway.failure?.reason, .playerFailed)
            XCTAssertEqual(gateway.failure?.player?.category, cause)
        }
    }

    /// A replay keeps no history, and its initializations are the gateway's
    /// own addresses too.
    func testAReplayOfFragmentedMP4() async throws {
        let (replay, entry) = try await started(maxBytes: 0, live: false)
        defer { replay.close() }
        for name in ["init-a", "0", "init-b", "1"] { provider.answer("/\(name).mp4", name) }
        provider.answer("/live.m3u8", """
            #EXTM3U
            #EXT-X-TARGETDURATION:10
            #EXT-X-PLAYLIST-TYPE:VOD
            #EXT-X-MAP:URI="init-a.mp4"
            #EXTINF:10.000,
            0.mp4
            #EXT-X-DISCONTINUITY
            #EXT-X-MAP:URI="init-b.mp4"
            #EXTINF:4.500,
            1.mp4
            #EXT-X-ENDLIST

            """)
        let listing = try await get(entry).text
        let found = listing.split(separator: "\n").compactMap { line in
            URL(string: line.hasPrefix("#EXT-X-MAP:URI=") ? String(line.dropFirst(16).dropLast()) : String(line))
        }.filter { $0.port == entry.port }
        XCTAssertEqual(found.count, 4, listing)
        var bodies: [String] = []
        for address in found {
            let (body, answer) = try await requests.data(from: address)
            XCTAssertEqual((answer as? HTTPURLResponse)?.mimeType, "video/mp4")
            bodies.append(String(decoding: body, as: UTF8.self))
        }
        XCTAssertEqual(bodies, ["init-a", "0", "init-b", "1"])
        XCTAssertEqual(replay.heldBytes, 0)
        XCTAssertNil(replay.failure)
        let again = try await get(entry).text
        XCTAssertEqual(again, listing)
    }

    /// As for a Twitch replay: what may be asked for follows from the playlists
    /// read before, each with its own address.
    func testAPlaylistIsReadBeforeWhatItNamesIsAskedFor() async throws {
        provider.answer("/live.m3u8", "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nstored/index.m3u8\n")
        provider.answer("/stored/index.m3u8", "#EXTM3U\n#EXT-X-TARGETDURATION:10\n#EXTINF:10,\n0.ts\n#EXT-X-ENDLIST\n")
        provider.answer("/stored/0.ts", "stored")
        let lock = NSLock()
        nonisolated(unsafe) var named: Set<URL> = [source]
        let replay = LiveGateway(
            source, maxBytes: 0, live: false,
            reads: { playlist, text in
                let lines = text.split(separator: "\n").filter { !$0.hasPrefix("#") }
                lock.withLock { named.formUnion(lines.compactMap { URL(string: String($0), relativeTo: playlist)?.absoluteURL }) }
            }
        ) { address, _ in lock.withLock { named.contains(address) } }
        defer { replay.close() }
        let quality = addresses(try await get(try await replay.start()).text)
        XCTAssertEqual(quality.count, 1)
        let segments = addresses(try await get(quality[0]).text)
        XCTAssertEqual(segments.count, 1)
        let body = try await get(segments[0])
        XCTAssertEqual(body.text, "stored")
        XCTAssertNil(replay.failure)
    }

    private func asks(_ height: Int64?, of gateway: LiveGateway) async -> Bool {
        let track = gateway.renditions.map(\.track).first { $0.height == height }
        return await withCheckedContinuation { answer in
            gateway.request(QualityRequest(track: track)) { answer.resume(returning: $0) }
        }
    }

    /// Whichever variant the player takes, it gets the quality asked for, live
    /// and stored, also when it was asked for while another was on its way.
    func testOnlyTheQualityAskedForIsServed() async throws {
        provider.answer(
            "/live.m3u8",
            "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2,RESOLUTION=640x360,CODECS=\"avc1.4D401F,mp4a.40.2\"\nhigh/index.m3u8\n"
                + "#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=320x180,CODECS=\"avc1.4D401F,mp4a.40.2\"\nlow/index.m3u8\n")
        for quality in ["high", "low"] {
            provider.answer("/\(quality)/index.m3u8", playlist(from: 1, 2))
            for number in 1...3 { provider.answer("/\(quality)/\(number).mpegts", "\(quality) \(number)") }
        }
        for live in [true, false] {
            let (gateway, entry) = try await started(live: live)
            defer { gateway.close() }
            XCTAssertEqual(gateway.renditions, [])
            let variants = addresses(try await get(entry).text)
            XCTAssertEqual(gateway.renditions.map(\.track.height), [360, 180])
            XCTAssertEqual(gateway.renditions.map(\.track.bitrateBps), [2, 1])
            func first(_ variant: Int) async throws -> String {
                let segment = addresses(try await get(variants[variant]).text)[0]
                return try await get(segment).text
            }
            // Nothing was read yet that the player would have to read again.
            var again = await asks(180, of: gateway)
            XCTAssertFalse(again)
            for variant in 0...1 {
                let text = try await first(variant)
                XCTAssertEqual(text, "low 1")
            }
            again = await asks(360, of: gateway)
            XCTAssertTrue(again)
            for variant in 0...1 {
                let text = try await first(variant)
                XCTAssertEqual(text, "high 1")
            }
            again = await asks(360, of: gateway)
            XCTAssertFalse(again)
            // Auto is each variant's own again.
            again = await asks(nil, of: gateway)
            XCTAssertTrue(again)
            let own = try await [first(0), first(1)]
            XCTAssertEqual(own, ["high 1", "low 1"])
            XCTAssertNil(gateway.failure)
        }
    }

    /// The player may still take one that is larger than the screen by itself.
    func testAQualityLargerThanTheScreenIsNotOffered() async throws {
        provider.answer(
            "/live.m3u8",
            "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2,RESOLUTION=640x360,CODECS=\"avc1.4D401F\"\nhigh.m3u8\n"
                + "#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=320x180,CODECS=\"avc1.4D401F\"\nlow.m3u8\n")
        provider.answer("/high.m3u8", playlist(from: 1))
        // A phone is held upright or sideways.
        gateway.limit(to: CGSize(width: 180, height: 400))
        let variants = addresses(try await get(entry).text)
        XCTAssertEqual(variants.count, 2)
        XCTAssertEqual(gateway.renditions.map(\.track.height), [180])
        // One that was saved on a larger device is not available.
        let large = QualityTrack(
            kind: .video, codec: .avc, bitrateBps: 2, width: 640, height: 360, channelCount: nil, sampleRateHz: nil)
        let again = await withCheckedContinuation { answer in
            gateway.request(QualityRequest(track: large)) { answer.resume(returning: $0) }
        }
        XCTAssertFalse(again)
        _ = try await get(variants[0])
        XCTAssertTrue(provider.asked.contains("/high.m3u8"))
    }

    /// A stream's default is asked for before the stream names its qualities.
    func testAQualityAskedForEarlyIsServedFromTheFirstPlaylist() async throws {
        let track = QualityTrack(
            kind: .video, codec: .avc, bitrateBps: 1, width: 320, height: 180, channelCount: nil, sampleRateHz: nil)
        provider.answer(
            "/live.m3u8",
            "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2,RESOLUTION=640x360,CODECS=\"avc1.4D401F\"\nhigh.m3u8\n"
                + "#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=320x180,CODECS=\"avc1.4D401F\"\nlow.m3u8\n")
        provider.answer("/low.m3u8", playlist(from: 1))
        gateway.request(QualityRequest(track: track)) { XCTAssertFalse($0) }
        _ = try await get(addresses(try await get(entry).text)[0])
        XCTAssertFalse(provider.asked.contains("/high.m3u8"))
        XCTAssertTrue(provider.asked.contains("/low.m3u8"))
        // A player that opens it again does not need the provider for that.
        provider.refuse(403)
        let again = try await get(entry)
        XCTAssertEqual(addresses(again.text).count, 2)
        XCTAssertNil(gateway.failure)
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

    private func addresses(allOf listing: String) -> [URL] {
        listing.split(separator: "\n").compactMap { line in
            guard let start = line.range(of: "http://127.0.0.1") else { return nil }
            return URL(string: String(line[start.lowerBound...].prefix { $0 != "\"" }))
        }
    }

    /// Where a provider's keys are allowed, they pass through each time the
    /// player asks, in their own addresses, and are never kept.
    func testKeysPassThroughWhereTheyAreAllowed() async throws {
        let (keyed, entry) = try await started(keys: .aes128)
        defer { keyed.close() }
        let keys = ["first test key 1", "other test key 2"]
        for (number, key) in keys.enumerated() {
            provider.answer("/key\(number)", key)
            provider.answer("/\(number).mpegts", "segment \(number)")
        }
        provider.answer("/live.m3u8", """
            #EXTM3U
            #EXT-X-TARGETDURATION:2
            #EXT-X-KEY:METHOD=AES-128,URI="key0",IV=0x01
            #EXTINF:2.000,
            0.mpegts
            #EXT-X-KEY:METHOD=AES-128,URI="key1"
            #EXTINF:2.000,
            1.mpegts

            """)
        provider.slowDown()
        let listing = try await get(entry).text
        XCTAssertTrue(listing.contains(",IV=0x01\n"), listing)
        XCTAssertFalse(listing.contains("key0"), listing)
        let found = addresses(allOf: listing)
        XCTAssertEqual(found.count, 4, listing)
        var bodies: [String] = []
        for address in found { bodies.append(try await get(address).text) }
        XCTAssertEqual(bodies, [keys[0], "segment 0segment 0", keys[1], "segment 1segment 1"])
        let (_, answer) = try await requests.data(from: found[0])
        XCTAssertEqual((answer as? HTTPURLResponse)?.value(forHTTPHeaderField: "Cache-Control"), "no-store")
        XCTAssertEqual(provider.asked.filter { $0 == "/key0" }.count, 2)
        try await eventually("the end of every request") { keyed.idle }
        XCTAssertEqual(keyed.heldBytes, 0)
        XCTAssertEqual(keyed.speed.transfers.reduce(0) { $0 + $1.bytes }, 2 * 2 * 9, "only the segments")
        XCTAssertNil(keyed.failure)

    }

    /// What is not as long as a key is none, and a key that is gone does not say
    /// that its live channel is offline.
    func testAKeyThatIsNoneEndsTheFeed() async throws {
        for (key, reason) in [("no", .unsupportedMedia), ("longer than any key", .unsupportedMedia), (nil, .playerFailed)]
            as [(String?, FeedFailureReason)]
        {
            let (keyed, entry) = try await started(keys: .aes128)
            defer { keyed.close() }
            provider.answer("/live.m3u8", playlist(from: 1, 1, tag: "#EXT-X-KEY:METHOD=AES-128,URI=\"key\"\n"))
            if let key { provider.answer("/key", key) }
            let found = addresses(allOf: try await get(entry).text)
            if key == nil { provider.refuse(404) }
            let withheld = await refused(try XCTUnwrap(found.first))
            XCTAssertTrue(withheld)
            XCTAssertEqual(keyed.failure?.reason, reason, key ?? "missing")
            XCTAssertEqual(keyed.failure?.player?.category, key == nil ? .ioUnspecified : nil)
        }
    }

    /// However the provider writes it, the player is given no address but the
    /// gateway's.
    func testNoAddressOfTheProvidersIsServed() async throws {
        let (keyed, entry) = try await started(keys: .aes128)
        defer { keyed.close() }
        provider.answer("/key", "first test key 1")
        for tag in [
            "#EXT-X-KEY:METHOD=AES-128,URI = \"key\"", "#EXT-X-KEY: METHOD=AES-128 , URI =\"\(source.absoluteString)/../key\"",
            "#EXT-X-FUTURE:SERVER-URI=\"https://provider.example/\"", "#EXT-X-FUTURE:https://provider.example/", "# https://provider.example/",
        ] {
            provider.answer("/live.m3u8", playlist(from: 1, tag: tag + "\n"))
            let listing = try await get(entry).text
            XCTAssertTrue(listing.hasPrefix("#EXTM3U\n"), tag)
            XCTAssertFalse(listing.contains("provider.example") || listing.contains("/key\""), listing)
            for part in listing.components(separatedBy: "http").dropFirst() {
                XCTAssertTrue(part.hasPrefix("://127.0.0.1:\(entry.port ?? 0)/"), listing)
            }
        }
        XCTAssertNil(keyed.failure)
    }

    /// Beside separate sound nothing has history, since the sound would not
    /// reach as far back, and only the picture tells the live timeline.
    func testSeparateSoundAndSubtitles() async throws {
        func dated(_ name: String) -> String {
            playlist(from: 1, tag: "#EXT-X-PROGRAM-DATE-TIME:2026-11-25T12:00:00Z\n", name: "\(name)-")
        }
        for name in ["picture", "sound", "words"] {
            for number in 1..<5 { provider.answer("/\(name)-\(number).mpegts", "\(name) \(number)") }
        }
        let sound = "#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"a\",NAME=\"a\",URI=\"sound.m3u8\"\n"
        for separate in [true, false] {
            let (gateway, entry) = try await started()
            defer { gateway.close() }
            provider.answer("/live.m3u8", """
                #EXTM3U
                #EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="s",NAME="s",URI="words.m3u8"
                \(separate ? sound : "")#EXT-X-STREAM-INF:BANDWIDTH=1000000,SUBTITLES="s"
                picture.m3u8

                """)
            let renditions = addresses(allOf: try await get(entry).text)
            let names = separate ? ["words", "sound", "picture"] : ["words", "picture"]
            XCTAssertEqual(renditions.count, names.count)
            for (rendition, name) in zip(renditions, names) {
                provider.answer("/\(name).m3u8", dated(name))
                let segments = addresses(try await get(rendition).text)
                XCTAssertEqual(segments.count, 4)
                let (body, answer) = try await requests.data(from: segments[0])
                XCTAssertEqual(String(decoding: body, as: UTF8.self), "\(name) 1")
                XCTAssertEqual((answer as? HTTPURLResponse)?.mimeType, name == "words" ? "text/vtt" : "video/mp2t")
                try await eventually("the end of every request") { gateway.idle }
                XCTAssertEqual(gateway.newestSegments.count, name == "picture" ? 4 : 0, name)
                XCTAssertEqual(gateway.heldBytes > 0, name == "picture" && !separate, name)
            }
            XCTAssertNil(gateway.failure)
        }
    }

    func testOtherEncryptionEndsTheFeedWhereKeysAreAllowed() async throws {
        let (keyed, entry) = try await started(keys: .aes128)
        defer { keyed.close() }
        provider.answer("/live.m3u8", playlist(from: 1, tag: "#EXT-X-KEY:METHOD=SAMPLE-AES,URI=\"skd://key\"\n"))
        let withheld = await refused(entry)
        XCTAssertTrue(withheld)
        XCTAssertEqual(keyed.failure?.reason, .unsupportedMedia)
    }

    /// Any key ends a Twitch feed, and nothing else of the stream is asked for or
    /// served, also what was before.
    func testAKeyedStreamEndsTheFeed() async throws {
        for tag in [
            "#EXT-X-KEY:METHOD=AES-128,URI=\"key\"\n", "#EXT-X-KEY:METHOD=SAMPLE-AES,URI=\"skd://key\"\n",
            "#EXT-X-SESSION-KEY:METHOD=AES-128,URI=\"key\"\n", "#EXT-X-MAP:URI=\"init.mp4\",BYTERANGE=\"800@0\"\n",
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
            let other = LiveGateway(URL(string: address)!, kind: .live)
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
        try await eventually("the end of every request") { small.idle }
        provider.refuse(404)
        let before = provider.asked.count
        let gone = await refused(first[0])
        XCTAssertTrue(gone)
        XCTAssertEqual(provider.asked.dropFirst(before), ["/1.mpegts"])
        XCTAssertNil(small.failure)
    }

    /// A segment nobody waits for any more is not loaded on, and its refusal
    /// is no failure of the stream.
    func testARequestThePlayerAbandonsIsDropped() async throws {
        let (gateway, entry) = try await started(maxBytes: 0)
        defer { gateway.close() }
        provider.answer("/live.m3u8", playlist(from: 1))
        provider.hold("/1.mpegts")
        let segment = addresses(try await get(entry).text)[0]
        let request = Task { [requests] in try? await requests.data(from: segment) }
        try await eventually("the request") { provider.asked.contains("/1.mpegts") }
        XCTAssertFalse(gateway.idle)
        request.cancel()
        try await eventually("the request to the provider to end") { gateway.idle }
        provider.refuse(held: "/1.mpegts", 404)
        let again = try await get(entry).status
        XCTAssertEqual(again, 200)
        XCTAssertNil(gateway.failure)
    }

    /// Whatever is under way, nothing is asked for once it is closed.
    func testClosingWhileThePlayerLoads() async throws {
        provider.answer("/live.m3u8", playlist(from: 1))
        for number in 1..<5 { provider.hold("/\(number).mpegts") }
        for round in 0..<20 {
            let (closing, entry) = try await started()
            let listed = addresses(try await get(entry).text)
            let loads = (listed + [entry, entry]).map { address in Task { [requests] in try? await requests.data(from: address) } }
            if round.isMultiple(of: 2) { try await Task.sleep(for: .milliseconds(round)) }
            closing.close()
            XCTAssertTrue(closing.idle)
            for load in loads { _ = await load.value }
            let withheld = await refused(entry)
            XCTAssertTrue(withheld)
            XCTAssertTrue(closing.idle)
            XCTAssertNil(closing.failure)
        }
    }

    func testAnEmptySegmentIsAnswered() async throws {
        provider.answer("/live.m3u8", playlist(from: 1))
        provider.answer("/1.mpegts", "")
        let segment = try await get(addresses(try await get(entry).text)[0])
        XCTAssertEqual(segment.status, 200)
        XCTAssertEqual(segment.text, "")
        XCTAssertNil(gateway.failure)
    }

    /// What is still being produced arrives no faster than that, and tells
    /// nothing of the network.
    func testOnlyFinishedSegmentsAreMeasured() async throws {
        for number in 1..<4 { provider.answer("/\(number).mpegts", "segment \(number)") }
        provider.answer("/live.m3u8", playlist(from: 1, 2) + "#EXT-X-TWITCH-PREFETCH:3.mpegts\n")
        provider.slowDown()
        let listed = addresses(try await get(entry).text)
        XCTAssertEqual(listed.count, 3)
        try await rest()
        _ = try await get(listed[2])
        XCTAssertTrue(provider.asked.contains("/3.mpegts"))
        XCTAssertFalse(gateway.speed.transfers.isEmpty)
        XCTAssertEqual(gateway.speed.transfers.reduce(0) { $0 + $1.bytes }, 2 * 2 * 9)
    }

    func testAMemoryWarningDropsTheOldest() async throws {
        let size = 22 << 20
        for number in 1..<5 { provider.answer("/\(number).mpegts", String(repeating: "\(number)", count: size)) }
        provider.answer("/live.m3u8", playlist(from: 1))
        let listed = addresses(try await get(entry).text)
        try await rest()
        // All but the newest, which the player itself is about to ask for.
        XCTAssertEqual(gateway.heldBytes, 3 * size)
        gateway.warnOfMemory()
        XCTAssertEqual(gateway.heldBytes, size)
        // The newest is still there, and the rest is not recorded again.
        let before = provider.asked.count
        _ = try await get(entry)
        try await rest()
        _ = try await get(listed[2])
        XCTAssertEqual(provider.asked.dropFirst(before), ["/live.m3u8"])
    }
}
#endif
