#if canImport(AVFoundation)
import AVFoundation
@testable import TachiaiHost
import XCTest

/// What a shared start leaves to each feed (#1637). How evenly a pair starts
/// is in `PairStartTrialTests`.
@MainActor
final class JointStartTests: XCTestCase {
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

    private func plays(_ feed: AVFeedPlayer) -> Bool { feed.reading.sample?.positionMs ?? 0 > 300 }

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
        feed.start(at: CMClock.hostTimeClock.time)
        XCTAssertFalse(feed.player.automaticallyWaitsToMinimizeStalling)
        feed.player.rate = 0
        try await wait("it plays on") { plays(feed) }
        XCTAssertTrue(feed.player.automaticallyWaitsToMinimizeStalling)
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
