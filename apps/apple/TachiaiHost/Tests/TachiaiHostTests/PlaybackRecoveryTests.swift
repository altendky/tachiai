import TachiaiCore
@testable import TachiaiHost
import XCTest

/// What holds the next viewer after one ended.
@MainActor
final class PlaybackRecoveryTests: XCTestCase {
    private func blocked(by recovery: CleanupRecovery) -> TachiaiCore.Text {
        playbackNoticeText(notice: .playbackBlocked(code: cleanupRecoveryCode(recovery: recovery)))
    }

    func testAPlayerThatMayStillRunBlocksPlayback() async {
        let viewer = FakeViewer.playingPair()
        viewer.player("One").closesCleanly = false
        viewer.model.stop()
        let recovery = viewer.recovery
        XCTAssertEqual(recovery.block.line, blocked(by: .playbackCleanupUnconfirmed))
        XCTAssertFalse(recovery.block.playbackAvailable)
        XCTAssertTrue(recovery.asking)
        // Ignore keeps it blocked, and a later cause changes nothing.
        recovery.ignore()
        XCTAssertFalse(recovery.asking)
        recovery.ended(playersClosed: true, routes: [Task { false }])
        await eventually { recovery.block.line != playbackNoticeText(notice: .routeStoppingWait) }
        XCTAssertEqual(recovery.block.line, blocked(by: .playbackCleanupUnconfirmed))
        XCTAssertFalse(recovery.asking)
        recovery.ask()
        XCTAssertTrue(recovery.asking)
        XCTAssertTrue(recovery.explanation.hasPrefix(cleanupRecoveryText(recovery: .playbackCleanupUnconfirmed).render()))
    }

    func testAViewerThatEndedHoldsNothing() {
        let viewer = FakeViewer.playingPair()
        viewer.model.stop()
        XCTAssertTrue(viewer.recovery.block.playbackAvailable)
        viewer.recovery.ask()
        XCTAssertFalse(viewer.recovery.asking)
    }

    /// One that ends after the limit does not count as confirmed.
    func testARouteThatTakesTooLongBlocksPlayback() async {
        let recovery = PlaybackRecovery(limitMs: 20, stepMs: 10)
        let gate = Gate()
        recovery.ended(
            playersClosed: true,
            routes: [
                Task {
                    await gate.wait()
                    return true
                }
            ])
        XCTAssertEqual(recovery.block.line, playbackNoticeText(notice: .routeStoppingWait))
        await eventually { recovery.asking }
        gate.open()
        for _ in 0..<20 { await Task.yield() }
        XCTAssertEqual(recovery.block.line, blocked(by: .routeCleanupUnconfirmed))
    }

    func testWatchAndTheScreenFollowWhatHoldsPlayback() {
        let block = pickerPlaybackBlock(recoveryCode: "CODE", stopping: false, saving: false)
        let state = PickerState(PickerState.Setup(registry: providerRegistryUncommittedDefault(), ready: true), block: block)
        XCTAssertEqual(state.blocked, playbackNoticeText(notice: .playbackBlocked(code: "CODE")).render())
        XCTAssertTrue(state.recoveryOptions)
        XCTAssertFalse(state.watch)
    }
}
