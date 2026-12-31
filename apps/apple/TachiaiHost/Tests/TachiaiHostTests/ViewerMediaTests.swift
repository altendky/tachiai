import Foundation
import TachiaiCore
@testable import TachiaiHost
import XCTest

/// The system's media controls, as Android TV's media session (#2043).
@MainActor
final class ViewerMediaTests: XCTestCase {
    /// A pair of replays playing at 0:30, with the system's media controls
    /// taken.
    private func pair() -> (FakeViewer, FakeMediaControls) {
        let viewer = FakeViewer(a: .twitch(title: "One", replay: true), b: .twitch(title: "Two", replay: true))
        for (_, session) in viewer.opened { session.player = FakePlayer(.replay(positionMs: 30_000)) }
        viewer.tick()
        for (_, session) in viewer.opened { session.fake?.seeks = [] }
        viewer.tick(after: viewerNoticeTiming().shownMs)
        let media = FakeMediaControls()
        viewer.model.media = media
        viewer.model.openMedia()
        return (viewer, media)
    }

    func testTheCommandsAreTakenOnlyWhileTheViewerIsOpen() throws {
        let (viewer, media) = pair()
        XCTAssertEqual(media.opens, 1)
        // The core's skip, which Now Playing's skip buttons show.
        XCTAssertEqual(media.skipSeconds, 10)
        XCTAssertEqual(media.published, [.playing])
        // Opening again takes nothing more.
        viewer.model.openMedia()
        XCTAssertEqual(media.opens, 1)

        let command = try XCTUnwrap(media.command)
        viewer.model.stop()
        XCTAssertEqual(media.closes, 1)
        XCTAssertNil(media.command)
        // A command that arrives after it closed does nothing.
        let player = viewer.player("One")
        let (plays, seeks) = (player.plays, player.seeks)
        command(.pause)
        command(.fastForward)
        XCTAssertEqual(player.plays, plays)
        XCTAssertEqual(player.seeks, seeks)
        // Nor is anything published once closed.
        viewer.tick()
        XCTAssertEqual(media.published, [.playing])
    }

    func testAViewerWithoutMediaControlsTakesNone() {
        let viewer = FakeViewer(a: .twitch(title: "One", replay: true), b: nil)
        viewer.model.openMedia()
        viewer.model.mediaCommand(.pause)
        XCTAssertFalse(viewer.model.mediaOpen)
    }

    func testPlayAndPauseActOnBothFeeds() {
        let (viewer, media) = pair()
        let (one, two) = (viewer.player("One"), viewer.player("Two"))
        XCTAssertTrue(one.asked && two.asked)
        media.send(.pause)
        XCTAssertFalse(one.asked || two.asked)
        XCTAssertEqual(viewer.model.controls.play, "Play")
        XCTAssertEqual(media.published.last, .paused)
        // Pause again leaves it paused.
        media.send(.pause)
        XCTAssertFalse(one.asked || two.asked)

        media.send(.play)
        XCTAssertTrue(one.asked && two.asked)
        XCTAssertEqual(viewer.model.controls.play, "Pause")
        XCTAssertEqual(media.published.last, .playing)
    }

    func testPlayPauseTogglesFromWhetherPlayIsWanted() {
        let (viewer, media) = pair()
        let (one, two) = (viewer.player("One"), viewer.player("Two"))
        media.send(.togglePlayPause)
        XCTAssertFalse(one.asked || two.asked)
        media.send(.togglePlayPause)
        XCTAssertTrue(one.asked && two.asked)

        // While play is requested but neither feed plays yet, it pauses.
        one.reading.sample?.playing = false
        two.reading.sample?.playing = false
        viewer.tick()
        XCTAssertEqual(media.published.last, .buffering)
        media.send(.togglePlayPause)
        XCTAssertFalse(one.asked || two.asked)
        XCTAssertEqual(viewer.model.controls.play, "Play")
        XCTAssertEqual(media.published.last, .paused)
    }

    func testFastForwardAndRewindAreTheViewersSkip() {
        let (viewer, media) = pair()
        let (one, two) = (viewer.player("One"), viewer.player("Two"))
        // Hidden controls stay hidden, and the position flashes.
        viewer.model.hideControls()
        media.send(.fastForward)
        XCTAssertEqual(one.seeks, [40_000])
        XCTAssertEqual(two.seeks, [40_000])
        XCTAssertEqual(viewer.model.notice, "+10 s · 0:40 / 1:00")
        XCTAssertFalse(viewer.model.controlsShown)
        // Once the pair's skip has settled.
        viewer.tick(after: 200)
        viewer.tick(after: viewerNoticeTiming().shownMs)
        viewer.tick()

        // Shown, the position row shows where it went instead.
        viewer.model.showControls()
        media.send(.rewind)
        XCTAssertEqual(one.seeks, [40_000, 30_000])
        XCTAssertEqual(two.seeks, [40_000, 30_000])
        XCTAssertNotEqual(viewer.model.notice, "−10 s · 0:30 / 1:00")
        XCTAssertEqual(viewer.model.transport.position?.time, "0:30 / 1:00")
        XCTAssertTrue(viewer.model.controlsShown)
    }

    func testNowPlayingIsToldPlayingBufferingOrPaused() {
        let (viewer, media) = pair()
        let (one, two) = (viewer.player("One"), viewer.player("Two"))
        // Play wanted and requested, but neither feed plays: buffering.
        one.reading.sample?.playing = false
        two.reading.sample?.playing = false
        viewer.tick()
        XCTAssertEqual(media.published, [.playing, .buffering])
        // Either feed playing is playing.
        two.reading.sample?.playing = true
        viewer.tick()
        XCTAssertEqual(media.published, [.playing, .buffering, .playing])
        // Nothing changed, nothing is told again.
        viewer.tick()
        XCTAssertEqual(media.published.count, 3)
        media.send(.pause)
        XCTAssertEqual(media.published, [.playing, .buffering, .playing, .paused])
    }
}

/// The system's media controls, which a test drives.
@MainActor
final class FakeMediaControls: MediaControls {
    private(set) var opens = 0
    private(set) var closes = 0
    private(set) var skipSeconds: Double?
    private(set) var command: (@MainActor @Sendable (MediaCommand) -> Void)?
    private(set) var published: [MediaSessionState] = []

    func open(skipSeconds: Double, command: @escaping @MainActor @Sendable (MediaCommand) -> Void) {
        opens += 1
        self.skipSeconds = skipSeconds
        self.command = command
    }

    func publish(_ state: MediaSessionState) { published.append(state) }

    func close() {
        closes += 1
        command = nil
    }

    func send(_ command: MediaCommand) { self.command?(command) }
}
