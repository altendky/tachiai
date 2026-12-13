import TachiaiCore
@testable import TachiaiHost
import XCTest

/// Failed feeds that are opened again by themselves, and offline channels.
@MainActor
final class WatchRecoveryTests: XCTestCase {
    private let shortly = "Retrying automatically shortly…"

    /// Two replays that have played for a moment.
    private func playing() -> FakeViewer {
        let viewer = FakeViewer.playingPair()
        viewer.tick(after: 1_000)
        return viewer
    }

    /// The feed's connection fails.
    private func fail(_ viewer: FakeViewer, _ title: String, _ reason: FeedFailureReason = .networkFailed) {
        let session = viewer.session(title)
        session.evidence = RequestEvidence(transport: transportErrorRecord(kind: .dns))
        session.failure = .reason(reason)
        viewer.tick()
    }

    private func message(_ viewer: FakeViewer) -> String { viewer.model.panes[.a]?.message ?? "" }

    func testAFailedFeedIsOpenedAgainWithoutDisturbingTheOther() {
        let viewer = playing()
        viewer.player("One").reading.sample?.positionMs = 20_000
        viewer.tick(after: 1_000)
        let other = viewer.player("Two")
        let (volumes, seeks) = (other.volumes.count, other.seeks)
        fail(viewer, "One")
        XCTAssertTrue(message(viewer).hasSuffix(shortly), message(viewer))
        XCTAssertEqual(viewer.model.panes[.a]?.action?.title, "Retry")
        viewer.tick(after: 999)
        XCTAssertEqual(viewer.opened.count, 2)
        viewer.tick(after: 1)
        XCTAssertEqual(viewer.opened.count, 3)
        XCTAssertEqual(message(viewer), "Retrying automatically (attempt 1 of 3)…")
        XCTAssertEqual(viewer.model.panes[.a]?.action?.enabled, false)

        viewer.session("One").player = FakePlayer()
        viewer.tick()
        viewer.tick()
        XCTAssertEqual(viewer.player("One").seeks, [20_000])
        XCTAssertTrue(viewer.player("One").asked)
        XCTAssertEqual(message(viewer), "")
        XCTAssertTrue(other.asked && !other.closed)
        XCTAssertEqual(other.seeks, seeks)
        XCTAssertGreaterThanOrEqual(other.volumes.count, volumes)
    }

    func testTheAttemptsWaitLongerAndThenStop() {
        let viewer = playing()
        fail(viewer, "One")
        for (attempt, wait) in [(1, 1_000), (2, 3_000), (3, 10_000)] as [(Int, Int64)] {
            viewer.tick(after: wait - 1)
            XCTAssertEqual(viewer.opened.count, 1 + attempt)
            viewer.tick(after: 1)
            XCTAssertEqual(viewer.opened.count, 2 + attempt)
            XCTAssertEqual(message(viewer), "Retrying automatically (attempt \(attempt) of 3)…")
            fail(viewer, "One")
        }
        XCTAssertTrue(message(viewer).hasSuffix("Automatic recovery stopped after repeated failures. Retry when ready."))
        viewer.tick(after: 60_000)
        XCTAssertEqual(viewer.opened.count, 5)
        XCTAssertTrue(viewer.player("Two").asked)

        viewer.model.recover(.a)
        XCTAssertEqual(viewer.opened.count, 6)
        XCTAssertEqual(message(viewer), "Retrying this feed…")
    }

    /// The core's healthy minute needs the feed's clock to move.
    func testAMinuteOfPlaybackGivesEveryAttemptAgain() {
        let viewer = FakeViewer(a: .twitch(title: "One", replay: true), b: nil)
        viewer.session("One").player = FakePlayer()
        viewer.tick()
        for attempt in 1...2 {
            viewer.tick()
            fail(viewer, "One")
            viewer.tick(after: 1_000)
            XCTAssertEqual(message(viewer), "Retrying automatically (attempt 1 of 3)…", "\(attempt)")
            viewer.session("One").player = FakePlayer()
            for _ in 0..<130 {
                viewer.player("One").reading.sample?.positionMs? += 400
                viewer.tick(after: 500)
            }
        }
        XCTAssertEqual(viewer.opened.count, 3)
    }

    func testPauseLosingTheAudioAndLeavingEndTheAttempts() {
        for leave in [
            { $0.model.playOrPause() }, { $0.audio.lost?() }, { $0.audio.outputChanged?(.lost) }, { $0.model.background() },
            { $0.model.stop() },
        ] as [(FakeViewer) -> Void] {
            let viewer = playing()
            fail(viewer, "One")
            XCTAssertTrue(message(viewer).hasSuffix(shortly))
            leave(viewer)
            viewer.tick(after: 60_000)
            XCTAssertEqual(viewer.opened.count, 2)
        }
    }

    /// Only what may pass by itself is tried again.
    func testOtherFailuresWaitForRetry() {
        for reason in [FeedFailureReason.loginRejected, .unsupportedMedia, .playerFailed, .playbackLimit] {
            let viewer = playing()
            fail(viewer, "One", reason)
            XCTAssertFalse(message(viewer).hasSuffix(shortly))
            viewer.tick(after: 60_000)
            XCTAssertEqual(viewer.opened.count, 2)
        }
        let viewer = playing()
        viewer.session("One").evidence = RequestEvidence(httpStatus: 403)
        viewer.session("One").failure = .reason(.httpRejected, httpStatus: 403)
        viewer.tick()
        XCTAssertFalse(message(viewer).hasSuffix(shortly))
    }

    // MARK: Waiting

    private func offline(_ viewer: FakeViewer, startEpochMs: Int64? = nil) {
        var failure = FeedFailure.reason(.notLiveYet)
        failure.scheduledStartEpochMs = startEpochMs
        viewer.session("One").failure = failure
        viewer.tick()
    }

    func testAnOfflineChannelIsCheckedUntilItIsLive() {
        let viewer = FakeViewer(a: .twitch(title: "One"), b: .twitch(title: "Two", replay: true))
        viewer.session("Two").player = FakePlayer()
        viewer.tick()
        XCTAssertTrue(viewer.session("One").asksStart)
        offline(viewer)
        let waiting = message(viewer)
        XCTAssertFalse(waiting.isEmpty)
        XCTAssertEqual(viewer.model.panes[.a]?.action?.title, "Check now")
        XCTAssertTrue(viewer.player("Two").asked)

        // It is checked once a minute, and its schedule is asked for once.
        viewer.tick(after: 59_999)
        XCTAssertEqual(viewer.opened.count, 2)
        viewer.tick(after: 1)
        XCTAssertEqual(viewer.opened.count, 3)
        XCTAssertFalse(viewer.session("One").asksStart)
        XCTAssertEqual(viewer.model.panes[.a]?.action?.enabled, false)
        offline(viewer)
        viewer.model.recover(.a)
        viewer.tick()
        XCTAssertEqual(viewer.opened.count, 4)

        // A show that goes live plays, even after Pause.
        viewer.model.playOrPause()
        XCTAssertFalse(viewer.player("Two").asked)
        viewer.session("One").player = FakePlayer(.live(positionMs: 24_000))
        viewer.tick()
        viewer.tick()
        XCTAssertEqual(message(viewer), "")
        XCTAssertTrue(viewer.player("One").asked && viewer.player("Two").asked)
    }

    /// Not even a show that goes live, whether or not it was paused before.
    func testNothingPlaysByItselfAfterTheOutputIsLost() {
        for paused in [false, true] {
            let viewer = FakeViewer(a: .twitch(title: "One"), b: .twitch(title: "Two", replay: true))
            viewer.session("Two").player = FakePlayer()
            viewer.tick()
            offline(viewer)
            if paused { viewer.model.playOrPause() }
            viewer.audio.outputChanged?(.lost)
            viewer.tick(after: 60_000)
            XCTAssertEqual(viewer.opened.count, 3)
            viewer.session("One").player = FakePlayer(.live(positionMs: 24_000))
            viewer.tick()
            viewer.tick()
            XCTAssertFalse(viewer.player("One").asked || viewer.player("Two").asked)
            viewer.model.playOrPause()
            XCTAssertTrue(viewer.player("One").asked && viewer.player("Two").asked)
        }
    }

    func testAnAttemptUnderWayStaysPausedAfterTheOutputIsLost() {
        let viewer = playing()
        fail(viewer, "One")
        viewer.tick(after: 1_000)
        XCTAssertEqual(viewer.opened.count, 3)
        viewer.audio.outputChanged?(.lost)
        viewer.session("One").player = FakePlayer()
        viewer.tick()
        viewer.tick(after: 1_000)
        XCTAssertFalse(viewer.player("One").asked || viewer.player("Two").asked)
    }

    func testAKnownStartIsShownAndCheckedAround() {
        let viewer = FakeViewer(a: .twitch(title: "One"), b: nil)
        let start = viewer.epochMs + viewer.nowMs + 30 * 60_000
        offline(viewer, startEpochMs: start)
        XCTAssertTrue(message(viewer).contains("30 min"), message(viewer))
        viewer.tick(after: 1_000)
        XCTAssertEqual(viewer.opened.count, 1)
        viewer.model.stop()
        viewer.tick(after: 3_600_000)
        XCTAssertEqual(viewer.opened.count, 1)
    }
}
