import TachiaiCore
@testable import TachiaiHost
import XCTest

/// Failed feeds that are opened again by themselves, and offline channels.
@MainActor
final class WatchRecoveryTests: XCTestCase {
    private let shortly = "Retrying automatically shortly…"
    private let stopped = "Automatic recovery stopped after repeated failures. Retry when ready."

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
        let (plays, seeks, volume) = (other.plays, other.seeks, other.volumes.last)
        XCTAssertEqual(plays, [true])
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
        XCTAssertEqual(other.plays, plays)
        XCTAssertEqual(other.volumes.last, volume)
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
        XCTAssertTrue(message(viewer).hasSuffix(stopped))
        viewer.tick(after: 60_000)
        XCTAssertEqual(viewer.opened.count, 5)
        XCTAssertTrue(viewer.player("Two").asked)

        viewer.model.recover(.a)
        XCTAssertEqual(viewer.opened.count, 6)
        XCTAssertEqual(message(viewer), "Retrying this feed…")
        // It may be tried by itself again once it has played.
        viewer.session("One").player = FakePlayer()
        for _ in 0..<3 { viewer.tick(after: 1_000) }
        fail(viewer, "One")
        XCTAssertTrue(message(viewer).hasSuffix(shortly), message(viewer))
    }

    /// The feed that plays first is not touched when the other joins it.
    func testBothFeedsMayFail() {
        let viewer = playing()
        fail(viewer, "One")
        fail(viewer, "Two")
        XCTAssertFalse(viewer.audio.held)
        XCTAssertTrue(viewer.finished.isEmpty)
        viewer.tick(after: 1_000)
        XCTAssertEqual(viewer.opened.map(\.title), ["One", "Two", "One", "Two"])
        viewer.session("Two").player = FakePlayer()
        viewer.tick()
        viewer.tick()
        let two = viewer.player("Two")
        XCTAssertTrue(two.asked && viewer.audio.held)
        let plays = two.plays
        viewer.session("One").player = FakePlayer()
        viewer.tick()
        viewer.tick()
        XCTAssertTrue(viewer.player("One").asked)
        XCTAssertEqual(two.plays, plays)
        XCTAssertEqual(viewer.opened.count, 4)
    }

    func testPauseHoldsAnAttemptThatIsAlreadyOpening() {
        let viewer = playing()
        fail(viewer, "One")
        viewer.tick(after: 1_000)
        XCTAssertEqual(viewer.opened.count, 3)
        viewer.model.playOrPause()
        viewer.session("One").player = FakePlayer()
        for _ in 0..<3 { viewer.tick(after: 1_000) }
        XCTAssertEqual(message(viewer), "")
        XCTAssertFalse(viewer.player("One").plays.contains(true))
        XCTAssertFalse(viewer.player("Two").asked)
        viewer.model.playOrPause()
        viewer.tick()
        XCTAssertTrue(viewer.player("One").asked && viewer.player("Two").asked)
    }

    /// Plays the feed, whose clock moves, for a little over a minute.
    private func playAMinute(_ viewer: FakeViewer, _ title: String) {
        viewer.session(title).player = FakePlayer()
        for _ in 0..<130 {
            viewer.player(title).reading.sample?.positionMs? += 400
            viewer.tick(after: 500)
        }
    }

    func testOnlySixAttemptsAreMadeInTenMinutes() {
        let viewer = FakeViewer(a: .twitch(title: "One", replay: true), b: nil)
        playAMinute(viewer, "One")
        for attempt in 1...6 {
            fail(viewer, "One")
            viewer.tick(after: 1_000)
            XCTAssertEqual(message(viewer), "Retrying automatically (attempt 1 of 3)…", "\(attempt)")
            playAMinute(viewer, "One")
        }
        fail(viewer, "One")
        XCTAssertTrue(message(viewer).hasSuffix(stopped), message(viewer))
        viewer.tick(after: 600_000)
        XCTAssertEqual(viewer.opened.count, 7)
    }

    /// A server's trouble may pass; a replay's missing media stays missing.
    func testRefusedRequestsAreTriedAgainByTheirStatus() {
        for (status, reason, replay, retried) in [
            (503, .httpRejected, true, true), (503, .httpRejected, false, true), (404, .mediaNotFound, false, true),
            (404, .mediaNotFound, true, false), (403, .httpRejected, false, false),
        ] as [(Int32, FeedFailureReason, Bool, Bool)] {
            let viewer = FakeViewer(a: .twitch(title: "One", replay: replay), b: nil)
            let session = viewer.session("One")
            session.player = FakePlayer(replay ? .replay() : .live(positionMs: 24_000))
            for _ in 0..<3 { viewer.tick(after: 1_000) }
            session.evidence = RequestEvidence(httpStatus: status)
            session.failure = .reason(reason, httpStatus: status)
            viewer.tick()
            XCTAssertEqual(message(viewer).hasSuffix(shortly), retried, "\(status) \(replay)")
            viewer.tick(after: 1_000)
            XCTAssertEqual(viewer.opened.count, retried ? 2 : 1, "\(status) \(replay)")
        }
    }

    /// Only a live feed, and only once the provider's answer began.
    func testABrokenConnectionOpensALiveFeedAgain() {
        for (live, stage, cancelled, retried) in [
            (true, .requestRead, false, true), (false, .requestRead, false, false), (true, .requestOpen, false, false),
            (true, .requestRead, true, false),
        ] as [(Bool, MediaFailureStage, Bool, Bool)] {
            let viewer = FakeViewer(a: .twitch(title: "One", replay: !live), b: nil)
            let session = viewer.session("One")
            session.player = FakePlayer(live ? .live(positionMs: 24_000) : .replay())
            for _ in 0..<3 { viewer.tick(after: 1_000) }
            var transport = transportErrorRecord(kind: .socket)
            transport.localCancellation = cancelled
            session.evidence = RequestEvidence(transport: transport, stage: stage)
            session.failure = .reason(.networkFailed)
            viewer.tick()
            XCTAssertEqual(message(viewer).hasSuffix(shortly), retried, "\(live) \(stage) \(cancelled)")
        }
    }

    /// The core's healthy minute needs the feed's clock to move.
    func testAMinuteOfPlaybackGivesEveryAttemptAgain() {
        let viewer = FakeViewer(a: .twitch(title: "One", replay: true), b: nil)
        viewer.session("One").player = FakePlayer()
        viewer.tick()
        for attempt in 1...2 {
            viewer.tick(after: 1_000)
            fail(viewer, "One")
            viewer.tick(after: 1_000)
            XCTAssertEqual(message(viewer), "Retrying automatically (attempt 1 of 3)…", "\(attempt)")
            playAMinute(viewer, "One")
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
