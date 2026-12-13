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
            + "[\(spans(raw.seekable))] loaded [\(spans(raw.loaded))] offset \(shown(raw.liveOffsetS)) date "
            + "\(raw.currentDateMs.map { String($0) } ?? "nil") keepUp \(raw.likelyToKeepUp) full \(raw.bufferFull) rate \(raw.rate) "
            + "seeking \(raw.seeking) ended \(raw.ended) errors \(codes(player.player.currentItem?.error)) "
            + "failure \(player.failure.map { "\($0.reason) \(String(describing: $0.player))" } ?? "nil")"
    }

    private func codes(_ error: (any Error)?) -> String {
        var found: [String] = []
        var next = error as NSError?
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

    // MARK: Live

    func testALiveStreamReadsAsTheCoreTakesIt() async throws {
        server = try LiveServer()
        player = AVFeedPlayer(FeedMedia(address: try await server.start(), kind: .live))
        try await wait("ready while paused") { sample?.ready == true && sample?.defaultPositionMs ?? 0 > 0 }
        log("live ready")

        // Its duration stays indefinite, and its positions count from the
        // oldest segment of the playlist.
        var now = try XCTUnwrap(sample)
        XCTAssertTrue(now.live && now.dynamic && now.canSeekDefault)
        XCTAssertFalse(player.raw.durationS?.isFinite ?? false)
        let date = try XCTUnwrap(player.raw.currentDateMs)
        let time = try XCTUnwrap(player.raw.currentTimeS)
        func shownAt(_ seconds: Double) -> Double { Double(date) / 1000 + seconds - time }
        let span = try XCTUnwrap(player.raw.seekable.first)
        let start = shownAt(span.startS) - server.oldest.timeIntervalSince1970
        let end = server.newest.timeIntervalSince1970 - shownAt(span.endS)
        print("AVPLAYER live window: starts \(start) s after the oldest segment, ends \(end) s before the newest's end")
        XCTAssertEqual(start, 0, accuracy: 2.5)
        // A seek to the live position is the configured offset before that end.
        XCTAssertEqual(
            Double((now.durationMs ?? 0) - (now.defaultPositionMs ?? 0)), Double(twitchLiveTargetOffsetMs()), accuracy: 100)

        XCTAssertNotNil(player.seekLiveDefault().movesToMs)
        try await wait("the live position") { sample?.ready == true }
        log("live at its live position")
        now = try XCTUnwrap(sample)
        XCTAssertEqual(Double(now.positionMs ?? 0), Double(now.defaultPositionMs ?? 0), accuracy: 2_500)
        XCTAssertTrue(player.setPlaying(true))
        try await wait("playing") { sample?.playing == true }
        let began = try XCTUnwrap(sample?.windowStartMs.flatMap { start in sample?.positionMs.map { start + $0 } })
        try await Task.sleep(for: .seconds(2))
        log("live playing")
        now = try XCTUnwrap(sample)
        // Playing keeps its distance behind live, and its clock moves on.
        XCTAssertGreaterThan((now.windowStartMs ?? 0) + (now.positionMs ?? 0), began + 1_000)
        XCTAssertTrue(now.playing)

        // Paused near the window's start, the window leaves it behind.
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

    func testWhereTheSeekableRangeEnds() async throws {
        server = try LiveServer()
        let address = try await server.start()
        for offset in [nil, 1, 3, 6, 10, 20] as [Double?] {
            _ = player?.close()
            player = AVFeedPlayer(FeedMedia(address: address, kind: .live))
            let item = try XCTUnwrap(player.player.currentItem)
            item.configuredTimeOffsetFromLive = offset.map { CMTime(seconds: $0, preferredTimescale: 1000) } ?? .invalid
            try await wait("ready") { sample?.ready == true && player.raw.currentDateMs != nil }
            let raw = player.raw
            let end = Double(raw.currentDateMs!) / 1000 + (raw.seekable.first?.endS ?? .nan) - (raw.currentTimeS ?? .nan)
            print("AVPLAYER offset \(String(describing: offset)) recommended \(item.recommendedTimeOffsetFromLive.seconds): "
                + "range ends \(server.newest.timeIntervalSince1970 - end) s before the newest's end; \(describe())")
        }
    }

    func testALiveStreamThatFinishes() async throws {
        server = try LiveServer()
        player = AVFeedPlayer(FeedMedia(address: try await server.start(), kind: .live))
        try await wait("ready") { sample?.ready == true }
        XCTAssertTrue(player.setPlaying(true))
        try await wait("playing") { sample?.playing == true }
        server.finish()
        for _ in 0..<18 where !player.reading.ended && player.failure == nil {
            try await Task.sleep(for: .seconds(1))
            log("live finishing")
        }
    }

    func testALiveStreamThatIsRefused() async throws {
        server = try LiveServer()
        player = AVFeedPlayer(FeedMedia(address: try await server.start(), kind: .live))
        try await wait("ready") { sample?.ready == true }
        XCTAssertTrue(player.setPlaying(true))
        try await wait("playing") { sample?.playing == true }
        server.refuse(404)
        for _ in 0..<25 where !player.reading.ended && player.failure == nil {
            try await Task.sleep(for: .seconds(1))
            log("live refused")
        }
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
        for path in ["400.m3u8", "401.m3u8", "403.m3u8", "404.m3u8", "410.m3u8", "429.m3u8", "500.m3u8", "503.m3u8", "empty.m3u8"] {
            let failed = try await failure(of: live.deletingLastPathComponent().appending(path: path), .live)
            XCTAssertEqual(failed.reason, .playerFailed, path)
            print("AVPLAYER \(path) log \((player.player.currentItem?.errorLog()?.events ?? []).map { "\($0.errorDomain) \($0.errorStatusCode)" })")
        }
        let missing = try await failure(of: TestMedia.directory.appending(path: "missing.mp4"), .replay)
        XCTAssertEqual(missing.reason, .playerFailed)
        server.stop()
        let unreachable = try await failure(of: live, .live)
        XCTAssertEqual(unreachable.reason, .playerFailed)
        XCTAssertNil(sample)
    }
}
#endif
