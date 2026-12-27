#if canImport(AVFoundation)
import AVFoundation
@testable import TachiaiHost
import XCTest

/// What a shared start leaves to each AVPlayer (#1637). How evenly a pair
/// starts is in `PairStartTrialTests`.
@MainActor
final class AVJointStartTests: XCTestCase {
    private var feeds: [AVFeedPlayer] = []

    override func tearDown() async throws {
        feeds.forEach { _ = $0.close() }
        feeds = []
    }

    private func open(_ joint: JointStart) -> AVFeedPlayer {
        let feed = AVFeedPlayer(FeedMedia(address: TestMedia.replay, kind: .replay), joint: joint)
        _ = feed.setVolume(0)
        feeds.append(feed)
        return feed
    }

    private func wait(_ what: String, until condition: () -> Bool) async throws {
        let end = Date().addingTimeInterval(20)
        while !condition() {
            guard Date() < end else {
                XCTFail(what)
                throw CancellationError()
            }
            try await Task.sleep(for: .milliseconds(50))
        }
    }

    /// Whether it played on for a while from `fromMs`.
    private func plays(_ feed: AVFeedPlayer, fromMs: Int64 = 0) -> Bool {
        feed.reading.sample?.positionMs ?? 0 > fromMs + 300
    }

    func testAFeedPausedMeanwhileStaysPaused() async throws {
        let joint = JointStart()
        let (a, b) = (open(joint), open(joint))
        try await wait("ready") { feeds.allSatisfy { $0.reading.sample?.ready == true } }
        XCTAssertTrue(a.setPlaying(true))
        XCTAssertTrue(b.setPlaying(true))
        XCTAssertEqual(a.reading.sample?.playRequested, true)
        XCTAssertTrue(a.setPlaying(false))
        XCTAssertEqual(a.reading.sample?.playRequested, false)
        try await wait("B plays") { plays(b) }
        XCTAssertEqual(a.reading.sample?.positionMs, 0)
        XCTAssertEqual(a.player.rate, 0)
    }

    /// AVPlayer stops a feed that runs out while it may not wait, which is done
    /// for it here.
    func testAFeedThatStopsRightAfterTheStartPlaysOn() async throws {
        let feed = open(JointStart())
        try await wait("ready") { feed.reading.sample?.ready == true }
        feed.start(atS: feed.hostNowS)
        XCTAssertFalse(feed.player.automaticallyWaitsToMinimizeStalling)
        feed.player.rate = 0
        XCTAssertEqual(feed.player.rate, 0)
        XCTAssertEqual(feed.reading.sample?.playRequested, true)
        // It played until the stop for as long as the test was held up
        // between the two, which a loaded machine can make longer than the
        // while that counts as playing (#1873); it plays on from where it stopped.
        let stoppedMs = try XCTUnwrap(feed.reading.sample?.positionMs)
        try await wait("it plays on") { plays(feed, fromMs: stoppedMs) }
        XCTAssertTrue(feed.player.automaticallyWaitsToMinimizeStalling)
    }

    /// As Play on a live pair that was paused past its oldest footage, which
    /// moves both and plays them at once.
    func testFeedsThatAreStillMovingStartTogether() async throws {
        let joint = JointStart()
        let (a, b) = (open(joint), open(joint))
        try await wait("ready") { feeds.allSatisfy { $0.reading.sample?.ready == true } }
        XCTAssertNotNil(a.seek(toMs: 20_000).movesToMs)
        XCTAssertNotNil(b.seek(toMs: 10_000).movesToMs)
        XCTAssertTrue(a.setPlaying(true))
        XCTAssertTrue(b.setPlaying(true))
        try await wait("both play") { a.reading.sample?.positionMs ?? 0 > 20_300 && b.reading.sample?.positionMs ?? 0 > 10_300 }
        XCTAssertNotNil(a.sharedStartS)
        XCTAssertEqual(a.sharedStartS, b.sharedStartS)
    }

    func testAFeedClosedMeanwhileLeavesTheOtherPlaying() async throws {
        let joint = JointStart()
        let (a, b) = (open(joint), open(joint))
        try await wait("ready") { feeds.allSatisfy { $0.reading.sample?.ready == true } }
        XCTAssertNotNil(a.seek(toMs: 20_000).movesToMs)
        XCTAssertTrue(a.setPlaying(true))
        XCTAssertTrue(b.setPlaying(true))
        await Task.yield()
        XCTAssertTrue(a.close())
        try await wait("B plays") { plays(b) }
        XCTAssertNil(b.sharedStartS)
        XCTAssertEqual(a.player.rate, 0)
    }

    /// Neither has loaded anything when they are told to play.
    func testFeedsThatAreNotReadyStartByThemselves() async throws {
        let joint = JointStart()
        let (a, b) = (open(joint), open(joint))
        XCTAssertTrue(a.setPlaying(true))
        XCTAssertTrue(b.setPlaying(true))
        try await wait("both play") { plays(a) && plays(b) }
        XCTAssertTrue(feeds.allSatisfy { $0.player.automaticallyWaitsToMinimizeStalling })
    }
}
#endif
