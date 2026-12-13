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
        player = AVFeedPlayer(FeedMedia(address: TestMedia.replay, kind: .replay))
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

    func testAStreamsVariantsAreItsQualityAlternatives() async throws {
        server = try LiveServer()
        _ = try await server.start()
        player = AVFeedPlayer(FeedMedia(address: server.variants, kind: .replay))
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

    // MARK: Live

    func testALiveStreamReadsAsTheCoreTakesIt() async throws {
        server = try LiveServer()
        player = AVFeedPlayer(FeedMedia(address: try await server.start(), kind: .live))
        try await wait("ready while paused") { sample?.ready == true && sample?.defaultPositionMs ?? 0 > 0 }
        log("live ready")

        // Its duration is indefinite. Its window starts at the playlist's
        // oldest segment and ends at the live point, where it starts.
        var now = try XCTUnwrap(sample)
        XCTAssertTrue(now.live && now.dynamic && now.canSeekDefault)
        XCTAssertEqual(
            Double(now.durationMs ?? 0), Double(LiveServer.window * 1_000) - Double(twitchLiveTargetOffsetMs()), accuracy: 100)
        XCTAssertEqual(now.defaultPositionMs, now.durationMs)
        XCTAssertEqual(Double(now.positionMs ?? 0), Double(now.durationMs ?? 0), accuracy: 100)
        XCTAssertEqual(Double(now.windowStartMs ?? 0) / 1_000, server.oldest.timeIntervalSince1970, accuracy: 2.5)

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
            player = AVFeedPlayer(FeedMedia(address: address, kind: .live))
            player.player.currentItem?.configuredTimeOffsetFromLive = CMTime(value: asked, timescale: 1)
            try await wait("ready") { sample?.ready == true && sample?.durationMs != nil }
            log("live \(asked) s from its end")
            XCTAssertEqual(Double(sample?.durationMs ?? 0), Double(LiveServer.window - kept) * 1_000, accuracy: 100)
        }
    }

    func testALiveStreamThatFinishesEnds() async throws {
        server = try LiveServer()
        player = AVFeedPlayer(FeedMedia(address: try await server.start(), kind: .live))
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

    /// AVPlayer plays what it has, keeps asking, and gives up after about half
    /// a minute.
    func testALiveStreamRefusedWhilePlayingFails() async throws {
        server = try LiveServer()
        player = AVFeedPlayer(FeedMedia(address: try await server.start(), kind: .live))
        try await wait("ready") { sample?.ready == true }
        let told = NotificationCenter.default.addObserver(
            forName: AVPlayerItem.failedToPlayToEndTimeNotification, object: nil, queue: nil
        ) { note in
            print("AVPLAYER gave up: \(Self.codes(note.userInfo?[AVPlayerItemFailedToPlayToEndTimeErrorKey] as? NSError))")
        }
        defer { NotificationCenter.default.removeObserver(told) }
        XCTAssertTrue(player.setPlaying(true))
        try await wait("playing") { sample?.playing == true }
        server.refuse(404)
        try await wait("running out") { player.reading.buffering }
        let end = Date().addingTimeInterval(60)
        while player.failure == nil, Date() < end { try await Task.sleep(for: .milliseconds(200)) }
        log("live refused")
        let failed = try XCTUnwrap(player.failure)
        XCTAssertNotEqual(failed.player?.category, .behindLiveWindow)
    }

    // MARK: Failures

    private func failure(of address: URL, _ kind: FeedPlaybackKind) async throws -> FeedFailure {
        _ = player?.close()
        player = AVFeedPlayer(FeedMedia(address: address, kind: kind))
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
