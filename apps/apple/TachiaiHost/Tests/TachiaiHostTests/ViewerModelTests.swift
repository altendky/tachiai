import TachiaiCore
@testable import TachiaiHost
import XCTest

@MainActor
final class ViewerModelTests: XCTestCase {
    private let interaction = viewerInteraction()

    // MARK: Preparing and playing

    func testEachFeedPlaysOnceItIsReady() {
        let viewer = FakeViewer(a: .twitch(title: "One", replay: true), b: .twitch(title: "Two", replay: true))
        XCTAssertEqual(viewer.opened.map(\.session.prepared), [1, 1])
        XCTAssertEqual(viewer.model.panes[.a]?.message, "Preparing this feed…")
        XCTAssertFalse(viewer.model.controls.playEnabled)

        viewer.session("One").player = FakePlayer()
        viewer.tick()
        XCTAssertTrue(viewer.player("One").asked)
        XCTAssertNil(viewer.model.panes[.a]?.message)
        XCTAssertEqual(viewer.model.panes[.b]?.message, "Preparing this feed…")
        XCTAssertEqual(viewer.model.controls.play, "Pause")
        XCTAssertTrue(viewer.audio.held)

        viewer.session("Two").player = FakePlayer()
        viewer.tick()
        XCTAssertTrue(viewer.player("One").asked && viewer.player("Two").asked)
    }

    func testAReadingMayArriveLater() {
        let viewer = FakeViewer(a: .twitch(title: "One", replay: true), b: nil)
        let player = FakePlayer(nil)
        viewer.session("One").player = player
        viewer.tick()
        XCTAssertEqual(viewer.model.panes[.a]?.message, "Preparing this feed…")
        player.reading = FeedReading(sample: .replay(), aspect: 4.0 / 3)
        viewer.session("One").changed?()
        XCTAssertNil(viewer.model.panes[.a]?.message)
        XCTAssertTrue(player.asked)
    }

    func testALiveFeedMovesToItsLivePositionFirst() {
        let viewer = FakeViewer(a: .twitch(title: "One"), b: nil)
        let player = FakePlayer(.live(positionMs: 0))
        viewer.session("One").player = player
        viewer.tick()
        XCTAssertEqual(player.liveSeeks, 1)
        XCTAssertFalse(player.asked)
        viewer.tick()
        XCTAssertTrue(player.asked)
        XCTAssertEqual(player.reading.sample?.positionMs, 24_000)
    }

    func testAFeedThatNeverLoadsTimesOut() {
        let viewer = FakeViewer(a: .twitch(title: "One"), b: nil)
        viewer.tick(after: Int64(playbackLimits().preparationMs) - 1)
        XCTAssertEqual(viewer.model.panes[.a]?.message, "Preparing this feed…")
        viewer.tick(after: 1)
        XCTAssertNotEqual(viewer.model.panes[.a]?.message, "Preparing this feed…")
        XCTAssertEqual(viewer.model.panes[.a]?.action?.title, "Retry")
    }

    /// ABEMA's page has more time than Twitch's requests.
    func testAnAbemaFeedHasItsOwnTimeToLoad() {
        let viewer = FakeViewer(a: .abemaEpisode(title: "One"), b: nil)
        viewer.tick(after: abemaPreparationLimits().readinessMs + abemaPreparationLimits().sourceSelectionMs - 1)
        XCTAssertEqual(viewer.model.panes[.a]?.message, "Preparing this feed…")
        viewer.tick(after: 1)
        XCTAssertNotEqual(viewer.model.panes[.a]?.message, "Preparing this feed…")
    }

    func testPauseHoldsTheFeedsAndPlayResumesThem() {
        let viewer = FakeViewer.playingPair()
        viewer.model.playOrPause()
        XCTAssertFalse(viewer.player("One").asked || viewer.player("Two").asked)
        XCTAssertEqual(viewer.model.controls.play, "Play")
        viewer.tick(after: 1_000)
        XCTAssertFalse(viewer.player("One").asked)
        viewer.model.playOrPause()
        XCTAssertTrue(viewer.player("One").asked && viewer.player("Two").asked)
    }

    func testAPausedLiveFeedBehindItsWindowResumesAtItsOldestPoint() {
        let viewer = FakeViewer(a: .twitch(title: "One"), b: nil)
        let player = FakePlayer(.live(positionMs: 24_000))
        viewer.session("One").player = player
        viewer.tick()
        viewer.tick()
        viewer.model.playOrPause()
        player.reading.sample?.positionMs = -5_000
        viewer.model.playOrPause()
        XCTAssertEqual(player.seeks.count, 1)
        XCTAssertGreaterThanOrEqual(player.seeks.first ?? -1, 0)
        XCTAssertTrue(player.asked)
    }

    func testLosingTheAudioPausesUntilPlay() {
        let viewer = FakeViewer.playingPair()
        viewer.audio.lost?()
        XCTAssertFalse(viewer.player("One").asked || viewer.player("Two").asked)
        viewer.tick(after: 1_000)
        XCTAssertEqual(viewer.model.controls.play, "Play")
        viewer.audio.grants = false
        viewer.model.playOrPause()
        XCTAssertFalse(viewer.player("One").asked)
    }

    func testLosingTheAudioOutputPausesBothUntilPlay() {
        let viewer = FakeViewer.playingPair()
        viewer.audio.outputChanged?(.connected)
        XCTAssertTrue(viewer.player("One").asked && viewer.player("Two").asked)
        viewer.audio.outputChanged?(.lost)
        XCTAssertFalse(viewer.player("One").asked || viewer.player("Two").asked)
        XCTAssertEqual(viewer.model.controls.play, "Play")
        // Not by itself, nor when the headphones are back.
        viewer.audio.outputChanged?(.connected)
        viewer.tick(after: 60_000)
        XCTAssertFalse(viewer.player("One").asked || viewer.player("Two").asked)
        viewer.model.playOrPause()
        XCTAssertTrue(viewer.player("One").asked && viewer.player("Two").asked)
    }

    func testFeedsThatLoadAfterTheOutputIsLostStayPaused() {
        let viewer = FakeViewer(a: .twitch(title: "One", replay: true), b: .twitch(title: "Two", replay: true))
        viewer.session("One").player = FakePlayer()
        viewer.tick()
        XCTAssertTrue(viewer.player("One").asked)
        viewer.audio.outputChanged?(.lost)
        viewer.session("Two").player = FakePlayer()
        viewer.tick()
        viewer.tick(after: 1_000)
        XCTAssertFalse(viewer.player("One").asked || viewer.player("Two").asked)
    }

    // MARK: Failures

    func testAFailedFeedLeavesTheOtherPlayingAndRetryRejoinsIt() {
        let viewer = FakeViewer.playingPair()
        let failed = viewer.session("One")
        failed.fake?.failure = .reason(.playerFailed)
        failed.failure = .reason(.playerFailed)
        viewer.tick()
        XCTAssertTrue(failed.closed && failed.fake!.closed)
        XCTAssertTrue(viewer.player("Two").asked)
        XCTAssertNotNil(viewer.model.panes[.a]?.message)
        XCTAssertEqual(viewer.model.panes[.a]?.action?.title, "Retry")
        XCTAssertEqual(viewer.model.panes[.a]?.action?.spoken, "A · Twitch · One · Retry")

        viewer.model.recover(.a)
        XCTAssertEqual(viewer.model.panes[.a]?.message, "Retrying this feed…")
        XCTAssertEqual(viewer.model.panes[.a]?.action?.enabled, false)
        viewer.session("One").player = FakePlayer()
        viewer.tick()
        // It goes to where it was first.
        viewer.tick()
        XCTAssertTrue(viewer.player("One").asked && viewer.player("Two").asked)
        XCTAssertEqual(viewer.opened.count, 3)
    }

    func testAnEndedReplaySaysSo() {
        let viewer = FakeViewer.playingPair()
        viewer.player("Two").reading.ended = true
        viewer.tick()
        XCTAssertEqual(viewer.model.panes[.b]?.action?.title, "Play again")
        XCTAssertTrue(viewer.player("One").asked)
    }

    func testAnAccountLostWhilePlayingEndsItsFeed() async {
        let viewer = FakeViewer.playingPair()
        viewer.session("One").isAuthorized = false
        viewer.tick(after: Int64(playbackLimits().authorizationPollMs))
        for _ in 0..<50 where viewer.model.panes[.a]?.message == nil { await Task.yield() }
        XCTAssertNotNil(viewer.model.panes[.a]?.message)
        XCTAssertNil(viewer.model.panes[.b]?.message)
    }

    func testAnUnconfirmedCleanupStopsPlayback() {
        let viewer = FakeViewer.playingPair()
        viewer.player("One").closesCleanly = false
        viewer.session("One").failure = .reason(.playerFailed)
        viewer.tick()
        XCTAssertEqual(
            viewer.finished,
            ["Playback stopped because cleanup could not be confirmed. Playback cleanup reported a failure."])
        XCTAssertTrue(viewer.recovery.asking)
        XCTAssertTrue(viewer.session("Two").closed)
    }

    // MARK: Stopping

    func testStopAsksFirstAndLeavesNoLine() {
        let viewer = FakeViewer.playingPair()
        viewer.model.choose(.stop)
        XCTAssertTrue(viewer.model.confirmsStop)
        XCTAssertTrue(viewer.player("One").asked)
        viewer.model.stop()
        XCTAssertEqual(viewer.finished, [nil])
        XCTAssertTrue(viewer.session("One").closed && viewer.session("Two").closed)
        XCTAssertFalse(viewer.audio.held)
        viewer.model.background()
        XCTAssertEqual(viewer.finished.count, 1)
    }

    func testTheBackgroundStopsPlayback() {
        let viewer = FakeViewer.playingPair()
        viewer.model.background()
        XCTAssertEqual(viewer.finished, ["Playback stopped while the app was in the background."])
        XCTAssertTrue(viewer.session("One").closed && viewer.session("Two").closed)
    }

    // MARK: Controls

    func testTheControlsHideWhilePlaying() {
        let viewer = FakeViewer.playingPair()
        viewer.tick(after: interaction.controlsHideMs - 1)
        XCTAssertTrue(viewer.model.controlsShown)
        viewer.tick(after: 1)
        XCTAssertFalse(viewer.model.controlsShown)
        viewer.model.tap(.a)
        XCTAssertTrue(viewer.model.controlsShown)
        // A panel and an open menu keep them.
        viewer.model.toggle(.audio)
        viewer.tick(after: interaction.controlsHideMs * 2)
        XCTAssertTrue(viewer.model.controlsShown)
        viewer.model.toggle(.audio)
        viewer.model.menuOpen = true
        viewer.tick(after: interaction.controlsHideMs)
        XCTAssertTrue(viewer.model.controlsShown)
        viewer.model.menuOpen = false
        viewer.tick(after: interaction.controlsHideMs)
        XCTAssertFalse(viewer.model.controlsShown)
        // Pausing shows them, and they stay.
        viewer.model.playOrPause()
        viewer.tick(after: interaction.controlsHideMs * 2)
        XCTAssertTrue(viewer.model.controlsShown)
    }

    func testTheMenuIsAndroids() {
        let viewer = FakeViewer.playingPair()
        XCTAssertEqual(
            viewer.model.controls.menu.map(\.title),
            ["Start over", "Playback status", "Quality", "Portrait / stacked layout", "Swap primary feed", "Stop both"])
        XCTAssertEqual(viewer.model.controls.menu.map(\.enabled), [true, true, true, true, true, true])

        let single = FakeViewer(a: nil, b: .twitch(title: "One"))
        XCTAssertEqual(single.model.controls.menu.map(\.title),
            ["Playback status", "Quality", "Portrait layout", "Stop playback"])
        XCTAssertEqual(single.model.sides, [.b])
    }

    /// As Android's popup menu, an open ⋯ More keeps the items it opened
    /// with while the controls change, and takes theirs once it closes
    /// (#2068).
    func testAnOpenMenuKeepsItsItems() {
        let viewer = FakeViewer.playingPair()
        let opened = viewer.model.controls.menu
        XCTAssertTrue(opened.contains { $0.title == "Portrait / stacked layout" })
        viewer.model.menuOpen = true
        viewer.model.measured(width: 393, height: 852)
        viewer.model.playOrPause()
        viewer.tick()
        XCTAssertEqual(viewer.model.controls.menu, opened)
        XCTAssertEqual(viewer.model.controls.play, "Play")
        viewer.model.menuOpen = false
        XCTAssertTrue(viewer.model.controls.menu.contains { $0.title == "Landscape / PiP layout" })
        XCTAssertFalse(viewer.model.controls.menu.contains { $0.title == "Portrait / stacked layout" })
    }

    func testTheMixReachesBothPlayers() {
        let viewer = FakeViewer.playingPair()
        XCTAssertEqual(viewer.player("One").volumes.last, 0.5)
        viewer.model.setMix(ViewerMix(overall: 100, balance: 75, muteA: false, muteB: false))
        XCTAssertEqual(viewer.player("One").volumes.last ?? 0, 0.5, accuracy: 0.001)
        XCTAssertEqual(viewer.player("Two").volumes.last, 1)
        var muted = viewer.model.mix
        muted.muteB = true
        viewer.model.setMix(muted)
        XCTAssertEqual(viewer.player("Two").volumes.last, 0)
        // A feed prepared later takes the same mix before it plays.
        viewer.session("Two").failure = .reason(.playerFailed)
        viewer.tick()
        viewer.model.recover(.b)
        viewer.session("Two").player = FakePlayer()
        viewer.tick()
        viewer.tick()
        XCTAssertEqual(viewer.player("Two").volumes.first, 0)
    }

    func testChangesShowAsBriefNotices() {
        let viewer = FakeViewer(a: .twitch(title: "One", replay: true), b: nil)
        XCTAssertNil(viewer.model.notice)
        viewer.session("One").player = FakePlayer()
        viewer.tick()
        XCTAssertTrue(viewer.model.notice?.contains("A ready") ?? false, viewer.model.notice ?? "none")
        viewer.tick(after: viewerNoticeTiming().shownMs)
        XCTAssertNil(viewer.model.notice)
    }

    // MARK: Layout

    private let phone = ViewerModel.Measures(width: 852, height: 393, topBar: 64, bottomBar: 64)
    private let upright = ViewerModel.Measures(width: 393, height: 852, topBar: 64, bottomBar: 64)

    func testLandscapeFloatsTheOtherFeedAndATapSwapsThem() {
        let viewer = FakeViewer.playingPair()
        var layout = viewer.model.layout(phone)
        XCTAssertTrue(layout.landscape)
        XCTAssertEqual(layout.feeds[.a], ViewerRect(left: 0, top: 0, width: 852, height: 393))
        let floating = layout.feeds[.b]!
        XCTAssertEqual(floating.left + floating.width, 852)
        XCTAssertEqual(floating.top, 64)
        XCTAssertTrue(viewer.model.floats(.b))

        viewer.model.tap(.b)
        XCTAssertEqual(viewer.model.primary, .b)
        layout = viewer.model.layout(phone)
        XCTAssertEqual(layout.feeds[.b]?.width, 852)

        // Dragged to the bottom left, above the bar.
        viewer.model.drag(.a, left: -50, top: 1_000, in: layout)
        let dragged = viewer.model.layout(phone).feeds[.a]!
        XCTAssertEqual(dragged.left, 0)
        XCTAssertEqual(dragged.top + dragged.height, 393 - 64)
    }

    func testPortraitStacksTheFeeds() {
        let viewer = FakeViewer.playingPair()
        viewer.model.measured(width: 393, height: 852)
        let layout = viewer.model.layout(upright)
        XCTAssertFalse(layout.landscape)
        XCTAssertEqual(layout.feeds[.a]?.top, 0)
        XCTAssertEqual(layout.feeds[.b]?.top, layout.feeds[.a]?.height)
        XCTAssertFalse(viewer.model.floats(.b))
        XCTAssertTrue(viewer.model.controls.menu.contains { $0.title == "Landscape / PiP layout" })
        viewer.model.tap(.b)
        XCTAssertEqual(viewer.model.primary, .a)
    }

    func testAWindowThatKeepsItsShapeTakesTheLayoutAskedFor() {
        let viewer = FakeViewer.playingPair(turns: false)
        viewer.model.measured(width: 393, height: 852)
        XCTAssertTrue(viewer.model.layout(upright).landscape)
        viewer.model.choose(.layout)
        XCTAssertFalse(viewer.model.wantsLandscape)
        XCTAssertFalse(viewer.model.layout(upright).landscape)
        viewer.model.choose(.layout)
        XCTAssertTrue(viewer.model.layout(upright).landscape)
    }

    func testTheAudioPanelFloatsOverTheVideo() {
        let viewer = FakeViewer.playingPair()
        viewer.model.toggle(.audio)
        var measures = phone
        measures.sheet = 500
        let layout = viewer.model.layout(measures)
        let sheet = layout.plan.sheet!
        XCTAssertEqual(sheet.left + sheet.width, 852)
        XCTAssertEqual(sheet.width, viewer.model.sheetWidth(852, 393))
        XCTAssertLessThanOrEqual(sheet.top + sheet.height, 393 - 64)
        XCTAssertEqual(layout.feeds[.a]?.width, 852)
        // The floating feed keeps clear of it.
        let floating = layout.feeds[.b]!
        XCTAssertLessThanOrEqual(floating.left + floating.width, sheet.left)
    }

    func testTheTimingPanelKeepsItsSpaceUnlessItMayCoverTheVideo() {
        let viewer = FakeViewer.playingPair()
        viewer.model.toggle(.timing)
        var measures = phone
        measures.sheet = 500
        let beside = viewer.model.layout(measures)
        XCTAssertEqual(beside.feeds[.a]!.width, beside.plan.sheet!.left)

        viewer.model.toggleFit()
        let over = viewer.model.layout(measures)
        XCTAssertEqual(over.feeds[.a]?.width, 852)
        XCTAssertEqual(over.plan.sheet, beside.plan.sheet)
        // The choice outlasts the panel.
        viewer.model.toggle(.timing)
        viewer.model.toggle(.timing)
        XCTAssertFalse(viewer.model.fitsVideo)
    }
}
