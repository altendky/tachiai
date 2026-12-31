import Foundation
import TachiaiCore
@testable import TachiaiHost
import XCTest

/// The viewer on a TV, driven with the remote as Android TV's is (#2039).
@MainActor
final class ViewerRemoteTests: XCTestCase {
    private let interaction = viewerInteraction()
    private let steps = timingConstants()

    /// A TV's feeds playing at the given samples.
    private func viewer(_ a: TimingSample?, _ b: TimingSample? = nil) -> FakeViewer {
        func stream(_ title: String, _ sample: TimingSample?) -> ChosenStream? {
            sample.map { .twitch(title: title, replay: !$0.live) }
        }
        let viewer = FakeViewer(a: stream("One", a), b: stream("Two", b), turns: false, television: true)
        for (title, session) in viewer.opened { session.player = FakePlayer(title == "One" ? a : b) }
        viewer.tick()
        // A live feed went to its live position first.
        viewer.tick()
        for (title, session) in viewer.opened {
            session.fake?.reading.sample?.positionMs = title == "One" ? a?.positionMs : b?.positionMs
            session.fake?.seeks = []
            session.fake?.liveSeeks = 0
        }
        viewer.tick(after: viewerNoticeTiming().shownMs)
        return viewer
    }

    /// Hides the controls with Back.
    private func hide(_ viewer: FakeViewer) {
        if !viewer.model.controlsShown { viewer.model.showControls() }
        XCTAssertEqual(viewer.model.back(), .handled)
        XCTAssertFalse(viewer.model.controlsShown)
    }

    func testATelevisionHasNoLayoutItemAndAndroidTVsSizes() {
        let viewer = viewer(.replay(positionMs: 30_000), .replay(positionMs: 20_000))
        XCTAssertEqual(
            viewer.model.controls.menu.map(\.title),
            ["Start over", "Playback status", "Quality", "Swap primary feed", "Stop both"])
        XCTAssertEqual(viewer.model.density, 2)
        XCTAssertEqual(FakeViewer.playingPair().model.density, 1)
    }

    func testHiddenLeftAndRightSkipAndLeaveTheControlsHidden() {
        let viewer = viewer(.replay(positionMs: 30_000))
        // Shown, the keys are the focused control's.
        viewer.model.showControls()
        XCTAssertNil(viewer.model.hiddenKey(.right))
        XCTAssertEqual(viewer.player("One").seeks, [])

        hide(viewer)
        XCTAssertEqual(viewer.model.hiddenKey(.right), .skipForward)
        XCTAssertEqual(viewer.player("One").seeks, [40_000])
        XCTAssertEqual(viewer.model.notice, "+10 s · 0:40 / 1:00")
        XCTAssertFalse(viewer.model.controlsShown)
        viewer.tick()
        XCTAssertEqual(viewer.model.hiddenKey(.left), .skipBack)
        XCTAssertEqual(viewer.player("One").seeks, [40_000, 30_000])
        XCTAssertFalse(viewer.model.controlsShown)

        // Select and the other keys show them.
        XCTAssertEqual(viewer.model.hiddenKey(.select), .revealOnPlay)
        XCTAssertTrue(viewer.model.controlsShown)
        hide(viewer)
        XCTAssertEqual(viewer.model.hiddenKey(.other), .reveal)
        XCTAssertTrue(viewer.model.controlsShown)
    }

    func testHiddenLeftAndRightRevealWhereNothingSkips() {
        let viewer = viewer(.live(positionMs: 4_000))
        XCTAssertNil(viewer.model.transport.position)
        hide(viewer)
        XCTAssertEqual(viewer.model.hiddenKey(.left), .reveal)
        XCTAssertTrue(viewer.model.controlsShown)
        hide(viewer)
        XCTAssertEqual(viewer.model.hiddenKey(.right), .reveal)
        XCTAssertTrue(viewer.model.controlsShown)
        XCTAssertEqual(viewer.player("One").seeks, [])
    }

    func testBackUnwindsTheViewerThenAsksToStop() {
        let viewer = viewer(.replay(positionMs: 30_000), .replay(positionMs: 20_000))
        viewer.model.showControls()
        viewer.model.toggle(.audio)
        viewer.model.scrubStep(forward: true, heldMs: 0)
        XCTAssertEqual(viewer.model.transport.position?.time, "→ 0:40 / 1:00")

        // A pending scrub is abandoned without moving the feeds.
        XCTAssertEqual(viewer.model.back(), .handled)
        XCTAssertEqual(viewer.model.transport.position?.time, "0:30 / 1:00")
        viewer.tick(after: steps.scrubCommitIdleMs)
        XCTAssertEqual(viewer.player("One").seeks, [])
        XCTAssertEqual(viewer.model.panel, .audio)
        // Then the panel, then the controls.
        XCTAssertEqual(viewer.model.back(), .handled)
        XCTAssertNil(viewer.model.panel)
        XCTAssertTrue(viewer.model.controlsShown)
        XCTAssertEqual(viewer.model.back(), .handled)
        XCTAssertFalse(viewer.model.controlsShown)

        // Then it asks, and Keep watching leaves them hidden, as Android TV's
        // dialog does.
        XCTAssertEqual(viewer.model.back(), .confirmStop)
        XCTAssertTrue(viewer.model.confirmsStop)
        XCTAssertNil(viewer.model.hiddenKey(.right))
        viewer.model.confirmsStop = false
        XCTAssertFalse(viewer.model.controlsShown)
        XCTAssertEqual(viewer.finished, [])
    }

    func testTheRemoteStepsTheBarFasterWhileHeldAndSelectCommits() {
        var long = TimingSample.replay(positionMs: 600_000)
        long.durationMs = 3_600_000
        let viewer = viewer(long)
        // 1% of the hour, then 5% once held for half a second.
        viewer.model.scrubStep(forward: true, heldMs: 0)
        XCTAssertEqual(viewer.model.transport.position?.seconds, 636)
        viewer.model.scrubStep(forward: true, heldMs: 600)
        XCTAssertEqual(viewer.model.transport.position?.seconds, 816)
        viewer.model.scrubStep(forward: false, heldMs: 0)
        XCTAssertEqual(viewer.model.transport.position?.seconds, 780)
        XCTAssertEqual(viewer.player("One").seeks, [])

        viewer.model.commitRemoteScrub()
        XCTAssertEqual(viewer.player("One").seeks, [780_000])
        // With nothing chosen, Select moves nothing.
        viewer.tick()
        viewer.model.commitRemoteScrub()
        XCTAssertEqual(viewer.player("One").seeks, [780_000])
    }

    func testAFocusedControlKeepsTheControlsShown() {
        let viewer = viewer(.replay(positionMs: 30_000), .replay(positionMs: 20_000))
        viewer.model.focusHeld = true
        viewer.model.showControls()
        viewer.tick(after: interaction.controlsHideMs * 2)
        XCTAssertTrue(viewer.model.controlsShown)

        // A feed's own Retry does not hold them.
        viewer.model.focusHeld = false
        viewer.model.showControls()
        viewer.tick(after: interaction.controlsHideMs)
        XCTAssertFalse(viewer.model.controlsShown)
    }
}
