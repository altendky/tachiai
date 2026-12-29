#if canImport(AVFoundation)
import CoreGraphics
import Foundation
import ImageIO
import TachiaiCore
@testable import TachiaiHost
import XCTest

/// Skips, Live and Back to live with AVPlayer itself, on clips of this
/// repository's own. A phone may differ from the Simulator these run in.
@MainActor
final class AVFeedTransportTests: XCTestCase {
    private var players: [FeedSide: AVFeedPlayer] = [:]
    private var transport: FeedTransport!
    private var server: LiveServer!

    override func tearDown() async throws {
        for player in players.values { _ = player.close() }
        players = [:]
        transport = nil
        server?.stop()
        server = nil
    }

    private func wait(
        _ what: String, for seconds: Double = 20, file: StaticString = #filePath, line: UInt = #line,
        until condition: () -> Bool
    ) async throws {
        let end = Date().addingTimeInterval(seconds)
        while !condition() {
            guard Date() < end, players.values.allSatisfy({ $0.failure == nil }) else {
                XCTFail("\(what): \(describe())", file: file, line: line)
                throw CancellationError()
            }
            try await Task.sleep(for: .milliseconds(100))
            transport.poll()
        }
    }

    private func describe() -> String {
        func feed(_ side: FeedSide) -> String {
            guard let sample = sample(side) else { return "\(side.letter) unread" }
            return "\(side.letter) \(sample.positionMs ?? -1)/\(sample.durationMs ?? -1) clock \(clock(side) ?? -1) "
                + "ready \(sample.ready) playing \(sample.playing) asked \(sample.playRequested)"
        }
        return (FeedSide.both.filter { players[$0] != nil }.map(feed) + ["busy \(transport.busy)", "\(transport.status)"])
            .joined(separator: ", ")
    }

    private func log(_ step: String) { print("AVTRANSPORT \(step): \(describe())") }

    private func sample(_ side: FeedSide) -> TimingSample? { players[side]?.reading.sample }

    /// Its position on the content's own clock.
    private func clock(_ side: FeedSide) -> Int64? {
        sample(side).flatMap { sample in sample.positionMs.map { $0 + (sample.windowStartMs ?? 0) } }
    }

    /// How far apart the feeds are. It is compared only between holding them
    /// and playing them on: AVPlayer may say it plays up to 0.4 s before its
    /// clock runs, each feed's on its own.
    private var offset: Int64 { (clock(.a) ?? 0) - (clock(.b) ?? 0) }

    /// Prepares the feeds, moved to where each should start, and plays them.
    private func play(_ feeds: [FeedSide: (FeedMedia, Int64?)]) async throws {
        let start = ContinuousClock.now
        transport = FeedTransport(
            paired: feeds.count == 2, nowMs: { Int64((ContinuousClock.now - start) / .milliseconds(1)) }, allowed: { true },
            acquireFocus: { true })
        for (side, feed) in feeds { players[side] = AVFeedPlayer(feed.0, joint: nil) }
        try await wait("ready") { feeds.keys.allSatisfy { sample($0)?.ready == true } }
        for (side, feed) in feeds { if let at = feed.1 { XCTAssertNotNil(players[side]?.seek(toMs: at).movesToMs) } }
        try await wait("their starts") { feeds.keys.allSatisfy { sample($0)?.ready == true } }
        for side in feeds.keys { transport.set(players[side], for: side) }
        XCTAssertTrue(transport.play { _ in false })
        try await wait("playing") { feeds.keys.allSatisfy { sample($0)?.playing == true } }
    }

    private func both(_ ready: (TimingSample) -> Bool) -> Bool {
        FeedSide.both.allSatisfy { sample($0).map(ready) ?? false }
    }

    func testAPairOfReplaysKeepsItsOffsetThroughSkips() async throws {
        let replay = FeedMedia(address: TestMedia.replay, kind: .replay)
        try await play([.a: (replay, 10_000), .b: (replay, 4_000)])
        let before = offset
        log("replays playing")
        let position = sample(.a)?.positionMs ?? 0
        let move = transport.move(.skip(deltaMs: 20_000))
        log("replays held")
        XCTAssertTrue(move.moved)
        XCTAssertTrue(transport.busy)
        XCTAssertTrue(both { !$0.playRequested })
        try await wait("the skip") { !transport.busy }
        log("replays resumed")
        XCTAssertTrue(both(\.playRequested))
        XCTAssertEqual(Double(offset), Double(before), accuracy: 250)
        try await wait("playing on") { both(\.playing) }
        XCTAssertGreaterThanOrEqual(sample(.a)?.positionMs ?? 0, position + 19_900)

        // Further back than both can go, they stop where the first one starts.
        let running = offset
        XCTAssertTrue(transport.move(.skip(deltaMs: -.max)).moved)
        try await wait("the start") { !transport.busy }
        log("replays started over")
        XCTAssertLessThan(sample(.b)?.positionMs ?? .max, 1_500)
        XCTAssertEqual(Double(offset), Double(running), accuracy: 250)

        // Held while paused, they stay paused.
        XCTAssertTrue(transport.pause())
        XCTAssertTrue(transport.move(.skip(deltaMs: 10_000)).moved)
        try await wait("the paused skip") { !transport.busy }
        XCTAssertTrue(both { !$0.playRequested && $0.ready })
    }

    /// Timing's steps, and an alignment as two marks ask for it.
    func testTimingMovesTheFeedsApart() async throws {
        let replay = FeedMedia(address: TestMedia.replay, kind: .replay)
        try await play([.a: (replay, 10_000), .b: (replay, 10_000)])
        XCTAssertTrue(transport.pause())
        var expected = offset
        for (step, kind) in [
            (250, TimingStepKind.nudge(deltaMs: 250)), (5_000, .nudge(deltaMs: 5_000)), (-1_000, .nudge(deltaMs: -1_000)),
            (-3_000, .align(deltaMs: -3_000, requestedDeltaMs: -3_000)),
        ] {
            XCTAssertEqual(transport.adjust(kind), .requested)
            try await wait("a step of \(step) ms") { !transport.busy }
            log("a step of \(step) ms")
            expected += Int64(step)
            XCTAssertEqual(transport.pair?.settlement?.deltaMs, Int64(step))
            XCTAssertTrue(both { !$0.playRequested })
            XCTAssertEqual(Double(offset), Double(expected), accuracy: 50, "\(step)")
        }
        XCTAssertEqual(transport.pair?.requestedMs, 1_250)
        XCTAssertTrue(transport.play { _ in false })
        try await wait("playing") { both(\.playing) }

        // Feeds that play are held for a step, and play on by themselves.
        XCTAssertEqual(transport.adjust(.nudge(deltaMs: 1_000)), .requested)
        XCTAssertTrue(both { !$0.playRequested })
        try await wait("a step while playing") { !transport.busy }
        try await wait("playing on") { both(\.playing) }
    }

    func testALivePairMovesOnItsContentsClock() async throws {
        // A skip stays 5 s inside the window, so it needs a longer one.
        server = try LiveServer(window: 30)
        let live = FeedMedia(address: try await server.start(), kind: .live)
        try await play([.a: (live, nil), .b: (live, 16_000)])
        let before = offset
        log("live pair playing")
        XCTAssertGreaterThan(before, 1_000)
        let from = clock(.a) ?? 0
        let movement = transport.move(.skip(deltaMs: -6_000))
        log("live pair held")
        XCTAssertEqual(movement.plan.outcome, .requested, "\(movement.plan)")
        try await wait("the skip") { !transport.busy }
        log("live pair resumed")
        XCTAssertEqual(Double(clock(.a) ?? 0), Double(from) - 6_000, accuracy: 300)
        XCTAssertEqual(Double(offset), Double(before), accuracy: 300)
        try await wait("playing on") { both(\.playing) }

        // To live together, as far as the nearer feed can go.
        let running = offset
        let live2 = transport.move(.live)
        XCTAssertTrue(live2.moved && live2.plan.keepsOffset, "\(live2.plan)")
        try await wait("live") { !transport.busy }
        log("live pair at live")
        XCTAssertEqual(Double(offset), Double(running), accuracy: 300)
        try await wait("playing on") { both(\.playing) }
        XCTAssertTrue(atLive(.a) && !atLive(.b))

        // Back to live moves the other alone. A stays where it was, held
        // until B is at live, so it is checked right after Live: each moment
        // A does not play, such as a paused step's, leaves it further behind
        // its live point (#2010).
        transport.catchUp(.b)
        try await wait("Back to live") { !transport.busy }
        log("live pair after Back to live")
        try await wait("playing on") { both(\.playing) }
        // Its live point may be a playlist reload or two old when it is sent
        // there.
        XCTAssertTrue(atLive(.a))
        XCTAssertLessThan(abs(offset), 4_000)

        // A step holds a live feed back within its window.
        XCTAssertTrue(transport.pause())
        let apart = offset
        XCTAssertEqual(transport.adjust(.nudge(deltaMs: -1_000)), .requested)
        try await wait("a step") { !transport.busy }
        log("live pair after a step, \(apart) to \(offset) ms apart")
        XCTAssertEqual(Double(offset), Double(apart) - 1_000, accuracy: 50)
        XCTAssertTrue(transport.play { _ in false })
        try await wait("playing on") { both(\.playing) }
    }

    /// A step further back than the history there is: the feed is held while
    /// the other plays on, and then plays as far behind as asked.
    func testADelayBeyondTheHistoryIsBuilt() async throws {
        server = try LiveServer(forgets: true, loops: true)
        let source = try await server.start()
        func media() async throws -> FeedMedia {
            let gateway = LiveGateway(source) { address, _ in address.host == source.host && address.port == source.port }
            return FeedMedia(address: try await gateway.start(), kind: .live, gateway: gateway)
        }
        try await play([.a: (media(), nil), .b: (media(), 2_000)])
        let before = offset
        log("live pair playing")
        XCTAssertEqual(transport.adjust(.nudge(deltaMs: 5_000)), .requested)
        XCTAssertEqual(transport.delayBuild?.side, .b)
        XCTAssertTrue(sample(.a)?.playRequested == true && sample(.b)?.playRequested == false)
        let held = try XCTUnwrap(clock(.b))
        try await wait("half of it") { transport.delayBuild?.remainingMs ?? 0 < 2_500 }
        log("building")
        XCTAssertEqual(Double(clock(.b) ?? 0), Double(held), accuracy: 50)
        XCTAssertEqual(sample(.a)?.playing, true)
        // The held feed is sought to where it belongs against A's clock of that
        // poll, read here right after it. A then plays on while B's player
        // seeks and starts again, which a busy runner stretches past half a
        // second, so the offset reached is larger by that wait (#1928).
        var resumed: (a: Int64, at: Int64)?
        try await wait("the delay") {
            if resumed == nil, let build = transport.delayBuild, build.resuming != nil, let a = clock(.a) {
                resumed = (a, build.resumeClockMs)
            }
            return !transport.busy
        }
        log("built")
        XCTAssertEqual(transport.takeDelayEnd()?.completed, true)
        XCTAssertEqual(transport.pair?.settlement?.deltaMs, 5_000)
        XCTAssertEqual(transport.pair?.requestedMs, 5_000)
        let resume = try XCTUnwrap(resumed)
        XCTAssertEqual(Double(resume.a - resume.at), Double(before) + 5_000, accuracy: 600)
        XCTAssertGreaterThan(Double(offset), Double(before) + 5_000 - 600)
        try await wait("playing on") { both(\.playing) }
    }

    /// Whether the position row would show it at live.
    private func atLive(_ side: FeedSide) -> Bool {
        sample(side).flatMap { behindLivePointMs(sample: $0) }.map { $0 <= timingConstants().liveEdgeMs } ?? false
    }

    /// A recording is loaded where it is sought, and only the last of two
    /// seeks counts.
    func testARecordingSeeksToWhereNothingIsLoaded() async throws {
        server = try LiveServer()
        _ = try await server.start()
        try await play([.a: (FeedMedia(address: server.recording, kind: .replay), nil)])
        log("recording playing")
        XCTAssertEqual(Double(sample(.a)?.durationMs ?? 0), 48_000, accuracy: 200)
        XCTAssertTrue(sample(.a)?.seekable == true && sample(.a)?.live == false)
        XCTAssertTrue(transport.move(.skip(deltaMs: 30_000)).moved)
        XCTAssertEqual(sample(.a)?.ready, false)
        XCTAssertEqual(sample(.a)?.playRequested, true)
        XCTAssertNotNil(players[.a]?.seek(toMs: 20_000).movesToMs)
        log("recording sought twice")
        try await wait("the seek") { sample(.a)?.playing == true }
        log("recording playing on")
        XCTAssertEqual(Double(sample(.a)?.positionMs ?? 0), 20_300, accuracy: 700)
    }

    func testASheetDecodesAndGivesItsPictures() throws {
        let context = try XCTUnwrap(
            CGContext(
                data: nil, width: 40, height: 10, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(),
                bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
        let file = NSMutableData()
        let image = try XCTUnwrap(CGImageDestinationCreateWithData(file, "public.png" as CFString, 1, nil))
        CGImageDestinationAddImage(image, try XCTUnwrap(context.makeImage()), nil)
        XCTAssertTrue(CGImageDestinationFinalize(image))
        let sheet = try XCTUnwrap(ScrubSheetImage(file as Data, largest: 40))
        XCTAssertEqual(sheet.width, 40)
        let picture = ScrubPreview(sheet: sheet, bounds: ScrubTileBounds(left: 20, top: 0, width: 20, height: 10)).picture
        XCTAssertEqual(picture?.width, 20)
        XCTAssertNil(ScrubSheetImage(file as Data, largest: 39))
        XCTAssertNil(ScrubSheetImage(Data("nothing".utf8), largest: 40))
    }
}
#endif
