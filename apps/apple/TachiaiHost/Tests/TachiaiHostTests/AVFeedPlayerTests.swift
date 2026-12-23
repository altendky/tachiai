#if canImport(AVFoundation)
import AVFoundation
import TachiaiCore
@testable import TachiaiHost
import XCTest

/// AVPlayer itself, on clips of this repository's own: what the core's
/// reading of it (`avPlayerSample`, `avPlayerFailure`) relies on. A phone may
/// differ from the Simulator these run in.
@MainActor
final class AVFeedPlayerTests: XCTestCase {
    private var player: AVFeedPlayer!
    private var server: LiveServer!

    override func tearDown() async throws {
        _ = player?.close()
        player = nil
        server?.stop()
        server = nil
    }

    /// Waits until `condition`, reading the player as the viewer's tick does.
    private func wait(
        _ what: String, for seconds: Double = 20, file: StaticString = #filePath, line: UInt = #line,
        until condition: () -> Bool
    ) async throws {
        let end = Date().addingTimeInterval(seconds)
        while !condition() {
            guard Date() < end, player.failure == nil else {
                XCTFail("\(what): \(describe())", file: file, line: line)
                throw CancellationError()
            }
            try await Task.sleep(for: .milliseconds(100))
        }
    }

    /// The readings, for the test log.
    private func describe() -> String {
        func shown(_ value: Double?) -> String { value.map { String(format: "%.2f", $0) } ?? "nil" }
        func spans(_ ranges: [AvPlayerRange]) -> String {
            ranges.map { "\(shown($0.startS))-\(shown($0.endS))" }.joined(separator: ",")
        }
        let raw = player.raw
        return "\(raw.status) \(raw.control) time \(shown(raw.currentTimeS)) duration \(shown(raw.durationS)) seekable "
            + "[\(spans(raw.seekable))] loaded [\(spans(raw.loaded))] date "
            + "\(raw.currentDateMs.map { String($0) } ?? "nil") keepUp \(raw.likelyToKeepUp) full \(raw.bufferFull) rate \(raw.rate) "
            + "seeking \(raw.seeking) ended \(raw.ended) errors \(Self.codes(player.player.currentItem?.error as NSError?)) "
            + "failure \(player.failure.map { "\($0.reason) \(String(describing: $0.player))" } ?? "nil")"
    }

    private nonisolated static func codes(_ error: NSError?) -> String {
        var found: [String] = []
        var next = error
        while let error = next {
            found.append("\(error.domain) \(error.code)")
            next = error.userInfo[NSUnderlyingErrorKey] as? NSError
        }
        return found.joined(separator: " < ")
    }

    private func log(_ step: String) { print("AVPLAYER \(step): \(describe())") }

    private var sample: TimingSample? { player.reading.sample }

    // MARK: Replay

    func testAReplayLoadsPlaysSeeksAndEnds() async throws {
        player = AVFeedPlayer(FeedMedia(address: TestMedia.replay, kind: .replay), joint: nil)
        XCTAssertNil(sample)
        try await wait("ready while paused") { sample?.ready == true }
        log("replay ready")
        let ready = try XCTUnwrap(sample)
        XCTAssertFalse(ready.live || ready.dynamic || ready.playRequested)
        XCTAssertTrue(ready.seekable)
        XCTAssertEqual(ready.positionMs, 0)
        XCTAssertEqual(Double(ready.durationMs ?? 0), 60_000, accuracy: 200)
        try await wait("its size") { player.reading.aspect != nil }
        XCTAssertEqual(player.reading.aspect ?? 0, 16.0 / 9, accuracy: 0.01)

        XCTAssertTrue(player.setVolume(0.25))
        XCTAssertEqual(player.player.volume, 0.25)
        XCTAssertTrue(player.setPlaying(true))
        XCTAssertEqual(sample?.playRequested, true)
        try await wait("playing") { sample?.playing == true && sample?.positionMs ?? 0 > 500 }
        try await wait("its formats") { player.quality?.video != nil && player.quality?.audio != nil }
        let quality = try XCTUnwrap(player.quality)
        print("AVPLAYER replay quality: \(qualityDetailsText(details: qualityDetails(input: quality)).render())")
        XCTAssertEqual(quality.video?.codec, .avc)
        XCTAssertEqual(Double(quality.video?.width ?? 0) / Double(quality.video?.height ?? 1), 16.0 / 9, accuracy: 0.01)
        XCTAssertEqual(quality.audio?.codec, .aac)
        XCTAssertEqual(quality.audio?.sampleRateHz, 22_050)

        XCTAssertEqual(player.seek(toMs: 30_000), .requested(targetMs: 30_000))
        XCTAssertEqual(sample?.ready, false)
        try await wait("the seek") { sample?.ready == true }
        XCTAssertEqual(Double(sample?.positionMs ?? 0), 30_000, accuracy: 1_000)

        XCTAssertEqual(player.seek(toMs: 58_500), .requested(targetMs: 58_500))
        try await wait("its end") { player.reading.ended }
        log("replay ended")
        XCTAssertEqual(sample?.ready, false)
        XCTAssertNil(player.failure)

        XCTAssertTrue(player.close())
        XCTAssertNil(sample)
        XCTAssertFalse(player.setPlaying(true))
    }

    /// As the app plays replays: through the gateway, which keeps nothing.
    func testAReplayThroughTheGateway() async throws {
        server = try LiveServer()
        let source = try await server.start()
        let gateway = LiveGateway(server.recording, maxBytes: 0, live: false) { address, _ in address.host == source.host && address.port == source.port }
        player = AVFeedPlayer(FeedMedia(address: try await gateway.start(), kind: .replay, gateway: gateway), joint: nil)
        try await wait("ready") { sample?.ready == true && sample?.durationMs != nil }
        log("gateway replay ready")
        XCTAssertEqual(sample?.live, false)
        XCTAssertEqual(Double(sample?.durationMs ?? 0), 48_000, accuracy: 500)
        XCTAssertTrue(player.setPlaying(true))
        try await wait("playing") { sample?.playing == true }
        XCTAssertNotNil(player.seek(toMs: 45_000).movesToMs)
        try await wait("playing near its end") { sample?.playing == true && sample?.positionMs ?? 0 > 45_000 }
        try await wait("its end") { player.reading.ended }
        XCTAssertEqual(gateway.heldBytes, 0)
        XCTAssertNil(player.failure)
    }

    /// AVPlayer decrypts with the keys the gateway passes, also after they
    /// change.
    func testAnEncryptedReplayThroughTheGateway() async throws {
        server = try LiveServer()
        let source = try await server.start()
        let gateway = LiveGateway(server.serveEncrypted(), maxBytes: 0, live: false, keys: .aes128) { address, request in
            address.host == source.host && address.port == source.port && (request == .key) == address.path.hasPrefix("/key")
        }
        player = AVFeedPlayer(FeedMedia(address: try await gateway.start(), kind: .replay, gateway: gateway), joint: nil)
        try await wait("ready") { sample?.ready == true && sample?.durationMs != nil }
        XCTAssertTrue(player.setPlaying(true))
        try await wait("playing") { sample?.playing == true && sample?.positionMs ?? 0 > 500 }
        log("gateway encrypted replay playing")
        XCTAssertNotNil(player.seek(toMs: 40_000).movesToMs)
        try await wait("playing under the other key") { sample?.playing == true && sample?.positionMs ?? 0 > 41_000 }
        XCTAssertEqual(gateway.heldBytes, 0)
        XCTAssertNil(player.failure)
    }

    func testAStreamsVariantsAreItsQualityAlternatives() async throws {
        server = try LiveServer()
        _ = try await server.start()
        player = AVFeedPlayer(FeedMedia(address: server.variants, kind: .replay), joint: nil)
        try await wait("ready") { sample?.ready == true }
        XCTAssertTrue(player.setPlaying(true))
        try await wait("its variants and formats") {
            let quality = player.quality
            return quality?.controls.first?.options.count == 2 && quality?.video != nil
        }
        let quality = try XCTUnwrap(player.quality)
        print("AVPLAYER variants quality: \(qualityDetailsText(details: qualityDetails(input: quality)).render())")
        let options = quality.controls.first?.options ?? []
        XCTAssertEqual(Set(options.map(\.height)), [1_080, 90])
        XCTAssertEqual(Set(options.map(\.bitrateBps)), [1_200_000, 600_000])
        XCTAssertTrue(options.allSatisfy { $0.codec == .avc })
        XCTAssertEqual(quality.video?.height, 90)
    }

    /// The gateway gives AVPlayer exactly the quality asked for, from where it
    /// plays.
    func testAnotherQualityPlaysOnFromTheSamePlace() async throws {
        server = try LiveServer()
        let source = try await server.start()
        let gateway = LiveGateway(try server.serveQualities(), maxBytes: 0, live: false) { address, _ in
            address.host == source.host && address.port == source.port
        }
        player = AVFeedPlayer(FeedMedia(address: try await gateway.start(), kind: .replay, gateway: gateway), joint: nil)
        try await wait("ready") { sample?.ready == true && sample?.durationMs != nil }
        XCTAssertTrue(player.setPlaying(true))
        XCTAssertNotNil(player.seek(toMs: 10_000).movesToMs)
        try await wait("playing") { sample?.playing == true && sample?.positionMs ?? 0 > 10_500 }
        for height in [90, 180, 90] as [Int64] {
            let track = try XCTUnwrap(player.quality?.controls.first?.options.first { $0.height == height })
            let beforeMs = try XCTUnwrap(sample?.positionMs)
            let began = Date()
            XCTAssertTrue(player.setQuality(video: QualityRequest(track: track), audio: QualityRequest(track: nil)))
            XCTAssertEqual(player.quality?.controls.first?.outcome, .requested)
            try await wait("the picture of \(height) lines") { sample?.playing == true && player.quality?.video?.height == height }
            let (tookMs, movedMs) = (Date().timeIntervalSince(began) * 1_000, (sample?.positionMs ?? 0) - beforeMs)
            print("AVPLAYER quality \(height) after \(Int(tookMs)) ms, moved \(movedMs) ms")
            XCTAssertGreaterThan(movedMs, -500)
            XCTAssertLessThan(Double(movedMs), tookMs + 500)
            XCTAssertEqual(player.quality?.video?.bitrateBps, track.bitrateBps)
            try await Task.sleep(for: .seconds(1))
        }
        // While it opens again, it takes what is asked of it.
        XCTAssertTrue(player.setQuality(video: QualityRequest(track: nil), audio: QualityRequest(track: nil)))
        try await wait("opening again") { sample?.ready == false }
        XCTAssertTrue(player.setPlaying(false))
        XCTAssertNotNil(player.seek(toMs: 30_000).movesToMs)
        try await wait("ready and paused") { sample?.ready == true }
        XCTAssertEqual(Double(sample?.positionMs ?? 0), 30_000, accuracy: 200)
        XCTAssertEqual(sample?.playRequested, false)
        XCTAssertNil(player.failure)
    }

    // MARK: Live

    func testAnotherQualityKeepsTheLivePosition() async throws {
        server = try LiveServer()
        let source = try await server.start()
        let gateway = LiveGateway(try server.serveQualities(live: true)) { address, _ in
            address.host == source.host && address.port == source.port
        }
        player = AVFeedPlayer(FeedMedia(address: try await gateway.start(), kind: .live, gateway: gateway), joint: nil)
        try await wait("ready") { sample?.ready == true }
        XCTAssertTrue(player.setPlaying(true))
        func clock() -> Int64? { sample?.windowStartMs.flatMap { start in sample?.positionMs.map { start + $0 } } }
        try await wait("playing") { sample?.playing == true && clock() != nil }
        let options = try XCTUnwrap(player.quality?.controls.first?.options)
        XCTAssertEqual(options.count, 2)
        for track in options {
            let before = try XCTUnwrap(clock())
            let began = Date()
            XCTAssertTrue(player.setQuality(video: QualityRequest(track: track), audio: QualityRequest(track: nil)))
            try await wait("the live picture of \(track.height ?? 0) lines") {
                sample?.playing == true && clock() != nil && player.quality?.video?.height == track.height
            }
            let (tookMs, movedMs) = (Date().timeIntervalSince(began) * 1_000, (clock() ?? 0) - before)
            print("AVPLAYER live quality \(track.height ?? 0) after \(Int(tookMs)) ms, moved \(movedMs) ms")
            XCTAssertGreaterThan(movedMs, -1_000)
            XCTAssertLessThan(Double(movedMs), tookMs + 1_000)
            try await Task.sleep(for: .seconds(1))
        }
        XCTAssertNil(player.failure)
    }

    func testALiveStreamReadsAsTheCoreTakesIt() async throws {
        server = try LiveServer()
        player = AVFeedPlayer(FeedMedia(address: try await server.start(), kind: .live), joint: nil)
        try await wait("ready while paused") { sample?.ready == true && sample?.defaultPositionMs ?? 0 > 0 }
        log("live ready")

        // Its duration is indefinite. Its window starts at the playlist's
        // oldest segment and ends at the live point. It starts at the live
        // point of the playlist it read first, and stays there, paused, while
        // the window moves on until it is ready (#1962).
        var now = try XCTUnwrap(sample)
        let (oldest, listed) = (server.oldest, try XCTUnwrap(server.firstListed))
        XCTAssertTrue(now.live && now.dynamic && now.canSeekDefault)
        XCTAssertEqual(
            Double(now.durationMs ?? 0), Double(LiveServer.window * 1_000) - Double(twitchLiveTargetOffsetMs()), accuracy: 100)
        XCTAssertEqual(now.defaultPositionMs, now.durationMs)
        let movedMs = Double(now.windowStartMs ?? 0) - listed.timeIntervalSince1970 * 1_000
        XCTAssertEqual(Double(now.positionMs ?? 0), Double(now.durationMs ?? 0) - movedMs, accuracy: 100)
        XCTAssertEqual(Double(now.windowStartMs ?? 0) / 1_000, oldest.timeIntervalSince1970, accuracy: 2.5)

        XCTAssertNotNil(player.seek(toMs: 4_000).movesToMs)
        try await wait("a seek back") { sample?.ready == true }
        XCTAssertNotNil(player.seekLiveDefault().movesToMs)
        try await wait("the live position") { sample?.ready == true }
        log("live at its live position")
        now = try XCTUnwrap(sample)
        XCTAssertEqual(Double(now.positionMs ?? 0), Double(now.defaultPositionMs ?? 0), accuracy: 2_500)
        XCTAssertTrue(player.setPlaying(true))
        try await wait("playing") { sample?.playing == true }
        // Its clock moves on as it plays.
        func clock() -> Int64? { sample?.windowStartMs.flatMap { start in sample?.positionMs.map { start + $0 } } }
        let began = try XCTUnwrap(clock())
        try await wait("its clock moving on") { sample?.playing == true && clock() ?? 0 > began + 1_000 }
        log("live playing")

        // Paused near the window's start, the window leaves it behind.
        // What it plays is read from its tracks; a playlist of one stream has
        // no variants.
        XCTAssertNotNil(player.quality)
        let until = Date().addingTimeInterval(10)
        while player.quality?.video == nil, Date() < until { try await Task.sleep(for: .milliseconds(200)) }
        print("AVPLAYER live quality: \(player.quality.map { qualityDetailsText(details: qualityDetails(input: $0)).render() } ?? "nil")")

        XCTAssertNotNil(player.seek(toMs: 2_000).movesToMs)
        try await wait("the seek back") { sample?.ready == true }
        XCTAssertTrue(player.setPlaying(false))
        log("live paused near its start")
        try await wait("falling behind the window") { sample?.positionMs ?? 0 < 0 }
        log("live behind its window")
        XCTAssertNil(player.failure)
        XCTAssertTrue(player.setPlaying(true))
        try await Task.sleep(for: .seconds(3))
        log("live played from behind its window")
        XCTAssertNotNil(player.seek(toMs: 1_000).movesToMs)
        try await wait("a seek back into the window") { sample?.playing == true && sample?.positionMs ?? -1 >= 0 }
        log("live back in its window")
    }

    /// The live point follows the offset asked for, which AVPlayer raises to
    /// three of the playlist's target durations.
    func testTheWindowEndsAtTheOffsetFromLive() async throws {
        server = try LiveServer()
        let address = try await server.start()
        for (asked, kept) in [(1, 3), (10, 10)] as [(Int64, Int)] {
            _ = player?.close()
            player = AVFeedPlayer(FeedMedia(address: address, kind: .live), joint: nil)
            player.player.currentItem?.configuredTimeOffsetFromLive = CMTime(value: asked, timescale: 1)
            try await wait("ready") { sample?.ready == true && sample?.durationMs != nil }
            log("live \(asked) s from its end")
            XCTAssertEqual(Double(sample?.durationMs ?? 0), Double(LiveServer.window - kept) * 1_000, accuracy: 100)
        }
    }

    func testALiveStreamThatFinishesEnds() async throws {
        server = try LiveServer()
        player = AVFeedPlayer(FeedMedia(address: try await server.start(), kind: .live), joint: nil)
        try await wait("ready") { sample?.ready == true }
        XCTAssertTrue(player.setPlaying(true))
        try await wait("playing") { sample?.playing == true }
        server.finish()
        try await wait("its end") { player.reading.ended }
        log("live finished")
        XCTAssertEqual(sample?.live, true)
        XCTAssertEqual(sample?.ready, false)
        XCTAssertNil(player.failure)
    }

    /// As the app plays live feeds: through the gateway, which keeps what the
    /// provider drops, and fails the feed as soon as it is refused where
    /// AVPlayer alone gives up after about half a minute.
    func testALiveStreamThroughTheGateway() async throws {
        server = try LiveServer(longer: 17, forgets: true)
        let source = try await server.start()
        let gateway = LiveGateway(source) { address, _ in address.host == source.host && address.port == source.port }
        player = AVFeedPlayer(FeedMedia(address: try await gateway.start(), kind: .live, gateway: gateway), joint: nil)
        try await wait("ready") { sample?.ready == true }
        log("gateway ready")
        XCTAssertTrue(player.setPlaying(true))
        // Longer than the provider's own playlist, also past the segment that
        // raises the target duration.
        try await wait("more than the provider lists", for: 30) {
            sample?.playing == true && sample?.durationMs ?? 0 > Int64(LiveServer.window) * 1_000
        }
        log("gateway window grown")
        let segments = player.reading.liveSegments
        XCTAssertEqual(segments.count, Int(timingConstants().maxTimelineSamples))
        XCTAssertEqual(
            compareTimelineEvidence(saved: .hls(samples: segments), current: .hls(samples: player.reading.liveSegments)), .consistent)
        XCTAssertNotNil(player.seek(toMs: 1_000).movesToMs)
        // Playing on from there, which the provider's playlist no longer has.
        try await wait("a seek to the oldest") { sample?.playing == true && (1_500..<6_000).contains(sample?.positionMs ?? 0) }
        log("gateway playing the oldest")
        let oldest = try XCTUnwrap(sample)
        let played = try Double(XCTUnwrap(oldest.windowStartMs) + XCTUnwrap(oldest.positionMs)) / 1_000
        XCTAssertLessThan(played, server.oldest.timeIntervalSince1970)
        XCTAssertNotNil(player.seekLiveDefault().movesToMs)
        try await wait("live again") {
            guard let now = sample, now.playing, let position = now.positionMs, let live = now.defaultPositionMs else { return false }
            return abs(position - live) < 3_000
        }
        log("gateway live again")

        server.refuse(403)
        let began = Date()
        while player.failure == nil, Date().timeIntervalSince(began) < 20 { try await Task.sleep(for: .milliseconds(100)) }
        print("AVPLAYER gateway refused after \(Date().timeIntervalSince(began)) s")
        XCTAssertEqual(player.failure?.reason, .httpRejected)
        XCTAssertEqual(player.failure?.httpStatus, 403)
        XCTAssertLessThan(Date().timeIntervalSince(began), 8)
    }

    /// Says what Android's feed does when a live playlist is gone (#1639).
    /// A delay may take minutes to build, with the feed held at its oldest
    /// footage: AVPlayer goes on reading the playlist, from which the gateway
    /// learns what to keep.
    func testTheHistoryOfAHeldFeedGrows() async throws {
        server = try LiveServer(forgets: true, loops: true)
        let source = try await server.start()
        let gateway = LiveGateway(source) { address, _ in address.host == source.host && address.port == source.port }
        player = AVFeedPlayer(FeedMedia(address: try await gateway.start(), kind: .live, gateway: gateway), joint: nil)
        try await wait("ready") { sample?.ready == true }
        XCTAssertTrue(player.setPlaying(true))
        try await wait("playing") { sample?.playing == true }
        XCTAssertNotNil(player.seek(toMs: 2_000).movesToMs)
        XCTAssertTrue(player.setPlaying(false))
        try await wait("held") { sample?.ready == true }
        let before = try XCTUnwrap(sample)
        log("held at the oldest")
        for _ in 0..<9 {
            try await Task.sleep(for: .seconds(10))
            log("still held")
        }
        let after = try XCTUnwrap(sample)
        XCTAssertGreaterThan(try XCTUnwrap(after.durationMs) - XCTUnwrap(before.durationMs), 80_000)
        XCTAssertEqual(after.positionMs ?? 0, before.positionMs ?? 0, "its frame is still in the history")
        XCTAssertTrue(player.setPlaying(true))
        try await wait("playing on") { sample?.playing == true && sample?.positionMs ?? 0 > (after.positionMs ?? 0) + 2_000 }
        log("playing on")
        XCTAssertNil(player.failure)
    }

    func testAMissingLiveStreamThroughTheGateway() async throws {
        server = try LiveServer()
        let source = try await server.start()
        server.refuse(404)
        let gateway = LiveGateway(source) { address, _ in address.host == source.host && address.port == source.port }
        player = AVFeedPlayer(FeedMedia(address: try await gateway.start(), kind: .live, gateway: gateway), joint: nil)
        let end = Date().addingTimeInterval(20)
        while player.failure == nil, Date() < end { try await Task.sleep(for: .milliseconds(100)) }
        let failure = try XCTUnwrap(player.failure)
        XCTAssertEqual(
            feedFailureText(message: feedFailureMessage(failure: failure, viewer: true, checkedAtEpochMs: nil)).render(),
            "The stream could not be found. A live channel may be offline. HTTP 404.")
        XCTAssertEqual(feedRecoveryAction(failure: failure), .retry)
    }

    /// AVPlayer may report its own error before anybody asks for the reason.
    func testTheGatewaysReasonComesBeforeAVPlayersError() async throws {
        server = try LiveServer()
        let source = try await server.start()
        server.refuse(403)
        let gateway = LiveGateway(source) { address, _ in address.host == source.host && address.port == source.port }
        player = AVFeedPlayer(FeedMedia(address: try await gateway.start(), kind: .live, gateway: gateway), joint: nil)
        let end = Date().addingTimeInterval(20)
        while gateway.failure == nil, Date() < end { try await Task.sleep(for: .milliseconds(20)) }
        NotificationCenter.default.post(
            name: AVPlayerItem.failedToPlayToEndTimeNotification, object: player.player.currentItem,
            userInfo: [AVPlayerItemFailedToPlayToEndTimeErrorKey: NSError(domain: AVFoundationErrorDomain, code: AVError.Code.unknown.rawValue)])
        XCTAssertEqual(player.failure, try XCTUnwrap(gateway.failure))
        XCTAssertEqual(player.failure?.httpStatus, 403)
    }

    // MARK: Failures

    private func failure(of address: URL, _ kind: FeedPlaybackKind) async throws -> FeedFailure {
        _ = player?.close()
        player = AVFeedPlayer(FeedMedia(address: address, kind: kind), joint: nil)
        let end = Date().addingTimeInterval(30)
        while player.failure == nil, Date() < end { try await Task.sleep(for: .milliseconds(100)) }
        log("failed")
        return try XCTUnwrap(player.failure, describe())
    }

    func testFailuresNameWhatTheCoreNeeds() async throws {
        server = try LiveServer()
        let live = try await server.start()
        for (path, reason, status) in [
            ("401.m3u8", .httpRejected, 401), ("403.m3u8", .httpRejected, 403), ("404.m3u8", .mediaNotFound, 404),
            ("503.m3u8", .httpRejected, nil), ("empty.m3u8", .playerFailed, nil),
        ] as [(String, FeedFailureReason, Int32?)] {
            let failed = try await failure(of: live.deletingLastPathComponent().appending(path: path), .live)
            XCTAssertEqual(failed.reason, reason, path)
            XCTAssertEqual(failed.httpStatus, status, path)
        }
        let missing = try await failure(of: TestMedia.directory.appending(path: "missing.mp4"), .replay)
        XCTAssertEqual(missing.reason, .playerFailed)
        server.stop()
        let unreachable = try await failure(of: live, .live)
        XCTAssertEqual(unreachable.player?.category, .ioConnectionFailed)
        XCTAssertNil(sample)
    }
}
#endif
