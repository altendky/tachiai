import Foundation
import TachiaiCore
@testable import TachiaiHost
import XCTest

@MainActor
final class ViewerTransportTests: XCTestCase {
    private let interaction = viewerInteraction()
    private let steps = timingConstants()

    /// Feeds playing at the given samples.
    private func viewer(
        _ a: TimingSample?, _ b: TimingSample? = nil, previews: ScrubPreviewLoader? = nil
    ) -> FakeViewer {
        func stream(_ title: String, _ sample: TimingSample?) -> ChosenStream? {
            sample.map { .twitch(title: title, replay: !$0.live) }
        }
        let viewer = FakeViewer(a: stream("One", a), b: stream("Two", b), previews: previews)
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

    private func skip(_ deltaMs: Int64) -> ViewerModel.Skip {
        (ViewerModel.skips.back + ViewerModel.skips.forward).first { $0.deltaMs == deltaMs }!
    }

    // MARK: The position row

    func testTheRowFollowsThePrimaryFeed() {
        let early = FakeViewer(a: .twitch(replay: true), b: nil)
        XCTAssertNil(early.model.transport.position)

        let viewer = viewer(.replay(positionMs: 30_000), .replay(positionMs: 20_000))
        var row = viewer.model.transport.position
        XCTAssertEqual(row?.title, "A · Twitch · One")
        XCTAssertEqual(row?.time, "0:30 / 1:00")
        XCTAssertEqual(row?.spokenTime, "0:30 of 1:00")
        XCTAssertEqual(row?.seconds, 30)
        XCTAssertEqual(row?.end, 60)
        XCTAssertFalse(viewer.model.transport.liveShown)
        viewer.model.choose(.swap)
        row = viewer.model.transport.position
        XCTAssertEqual(row?.title, "B · Twitch · Two")
        XCTAssertEqual(row?.time, "0:20 / 1:00")
    }

    func testTheButtonsAreAndroids() {
        XCTAssertEqual(ViewerModel.skips.back.map(\.title), ["1 min", "10 s"])
        XCTAssertEqual(ViewerModel.skips.forward.map(\.title), ["10 s", "1 min"])
        XCTAssertEqual(ViewerModel.skips.back.map(\.back), [true, true])
        XCTAssertEqual(ViewerModel.skips.forward.map(\.back), [false, false])
    }

    // MARK: Skips

    func testASkipHoldsAPairAndPlaysItOnTogether() {
        let viewer = viewer(.replay(positionMs: 30_000), .replay(positionMs: 20_000))
        let (one, two) = (viewer.player("One"), viewer.player("Two"))
        one.loadsAfterSeeks = true
        viewer.model.skip(skip(steps.skipShortMs))
        XCTAssertEqual(one.seeks, [40_000])
        XCTAssertEqual(two.seeks, [30_000])
        XCTAssertFalse(one.asked || two.asked)
        // The hold does not show: the button still pauses, the row is there.
        XCTAssertEqual(viewer.model.controls.play, "Pause")
        XCTAssertEqual(viewer.model.transport.position?.time, "0:40 / 1:00")
        viewer.tick(after: 200)
        XCTAssertFalse(one.asked || two.asked)
        one.reading.sample?.ready = true
        viewer.tick(after: 200)
        XCTAssertTrue(one.asked && two.asked)
        XCTAssertNil(viewer.model.notice)
    }

    func testPressesWhileASkipSettlesRunAsOne() {
        let viewer = viewer(.replay(positionMs: 30_000), .replay(positionMs: 30_000))
        let one = viewer.player("One")
        one.loadsAfterSeeks = true
        viewer.model.skip(skip(steps.skipShortMs))
        viewer.model.skip(skip(-steps.skipShortMs))
        viewer.model.skip(skip(-steps.skipShortMs))
        XCTAssertEqual(one.seeks, [40_000])
        one.loadsAfterSeeks = false
        one.reading.sample?.ready = true
        viewer.tick(after: 200)
        viewer.tick()
        XCTAssertEqual(one.seeks, [40_000, 20_000])
        XCTAssertEqual(viewer.player("Two").seeks, [40_000, 20_000])
    }

    func testPauseDropsASettlingSkip() {
        let viewer = viewer(.replay(positionMs: 30_000), .replay(positionMs: 30_000))
        let one = viewer.player("One")
        one.loadsAfterSeeks = true
        viewer.model.skip(skip(steps.skipShortMs))
        viewer.model.skip(skip(steps.skipShortMs))
        viewer.model.playOrPause()
        one.reading.sample?.ready = true
        viewer.tick(after: 200)
        viewer.tick(after: 200)
        XCTAssertFalse(one.asked || viewer.player("Two").asked)
        XCTAssertEqual(one.seeks, [40_000])
        XCTAssertEqual(viewer.model.controls.play, "Play")
    }

    func testAFailureWhileASkipSettlesLeavesTheOtherFeed() {
        let viewer = viewer(.replay(positionMs: 30_000), .replay(positionMs: 30_000))
        viewer.player("One").loadsAfterSeeks = true
        viewer.model.skip(skip(steps.skipShortMs))
        viewer.session("One").failure = .reason(.playerFailed)
        viewer.tick(after: 200)
        XCTAssertTrue(viewer.player("Two").asked)
        XCTAssertEqual(viewer.model.transport.position?.title, "B · Twitch · Two")
        // Alone, it does not move without its pair.
        viewer.model.skip(skip(steps.skipShortMs))
        XCTAssertEqual(viewer.player("Two").seeks, [40_000])
        XCTAssertEqual(viewer.model.notice, "Skipping waits for A; neither feed moved.")
    }

    func testASingleFeedSkipsWithoutAHold() {
        let viewer = viewer(.replay(positionMs: 5_000))
        let player = viewer.player("One")
        viewer.model.skip(skip(steps.skipShortMs))
        XCTAssertEqual(player.seeks, [15_000])
        XCTAssertTrue(player.asked)
        viewer.tick()
        viewer.model.skip(skip(-steps.skipLongMs))
        XCTAssertEqual(player.seeks, [15_000, 0])
        viewer.tick()
        viewer.model.skip(skip(-steps.skipShortMs))
        XCTAssertEqual(player.seeks, [15_000, 0])
        XCTAssertEqual(viewer.model.notice, "At the start.")
    }

    // MARK: Taps

    func testADoubleTapSkipsAndASingleOneWaits() {
        let viewer = viewer(.replay(positionMs: 30_000))
        viewer.model.tap(.a, at: 800)
        XCTAssertTrue(viewer.model.controlsShown)
        viewer.tick(after: interaction.doubleTapMs)
        XCTAssertFalse(viewer.model.controlsShown)

        viewer.model.tap(.a, at: 800)
        viewer.nowMs += 100
        viewer.model.tap(.a, at: 800)
        XCTAssertEqual(viewer.player("One").seeks, [40_000])
        XCTAssertEqual(viewer.model.notice, "+10 s · 0:40 / 1:00")
        viewer.tick(after: interaction.doubleTapMs * 2)
        XCTAssertFalse(viewer.model.controlsShown)

        viewer.model.tap(.a, at: 100)
        viewer.nowMs += 100
        viewer.model.tap(.a, at: 100)
        XCTAssertEqual(viewer.player("One").seeks, [40_000, 30_000])
    }

    // MARK: Scrubbing

    func testADragMovesTheFeedsWhenItEnds() {
        let viewer = viewer(.replay(positionMs: 30_000), .replay(positionMs: 20_000))
        viewer.model.scrub(held: true)
        viewer.model.scrub(to: 45)
        XCTAssertEqual(viewer.model.transport.position?.time, "→ 0:45 / 1:00")
        XCTAssertEqual(viewer.model.transport.position?.seconds, 45)
        viewer.tick(after: interaction.controlsHideMs * 2)
        XCTAssertTrue(viewer.model.controlsShown)
        XCTAssertEqual(viewer.player("One").seeks, [])
        viewer.model.scrub(held: false)
        XCTAssertEqual(viewer.player("One").seeks, [45_000])
        XCTAssertEqual(viewer.player("Two").seeks, [35_000])
    }

    /// What SwiftUI's slider said on iOS 26 when a finger let it go.
    func testTheSlidersOwnHoldAfterAReleaseIsNoScrub() {
        let viewer = viewer(.replay(positionMs: 30_000))
        viewer.model.scrub(held: true)
        viewer.model.scrub(to: 45.2)
        viewer.model.scrub(held: false)
        viewer.tick(after: 16)
        viewer.model.scrub(held: true)
        viewer.model.scrub(to: 45.2)
        viewer.tick(after: steps.scrubCommitIdleMs)
        XCTAssertEqual(viewer.model.transport.position?.time, "0:45 / 1:00")
        XCTAssertEqual(viewer.player("One").seeks, [45_000])
        viewer.tick(after: interaction.controlsHideMs)
        XCTAssertFalse(viewer.model.controlsShown)

        // The next drag may come without a hold of its own.
        viewer.model.tap(.a)
        viewer.model.scrub(to: 20.4)
        viewer.tick(after: steps.scrubCommitIdleMs * 2)
        XCTAssertEqual(viewer.model.transport.position?.time, "→ 0:20 / 1:00")
        viewer.model.scrub(held: false)
        XCTAssertEqual(viewer.player("One").seeks, [45_000, 20_000])
    }

    func testAStepOnTheBarMovesTheFeedAfterAPause() {
        let viewer = viewer(.replay(positionMs: 30_000))
        viewer.model.scrub(forward: true)
        viewer.model.scrub(forward: false)
        viewer.model.scrub(forward: false)
        XCTAssertEqual(viewer.model.transport.position?.time, "→ 0:20 / 1:00")
        viewer.tick(after: steps.scrubCommitIdleMs - 1)
        XCTAssertEqual(viewer.player("One").seeks, [])
        viewer.tick(after: 1)
        XCTAssertEqual(viewer.player("One").seeks, [20_000])
    }

    func testHidingTheControlsAbandonsAScrub() {
        let viewer = viewer(.replay(positionMs: 30_000))
        viewer.model.scrub(forward: true)
        viewer.model.tap(.a)
        XCTAssertFalse(viewer.model.controlsShown)
        viewer.tick(after: steps.scrubCommitIdleMs)
        XCTAssertEqual(viewer.player("One").seeks, [])
        XCTAssertEqual(viewer.model.transport.position?.time, "0:30 / 1:00")
    }

    // MARK: Live

    func testLiveReturnsAPairTogether() {
        let viewer = viewer(
            .live(positionMs: 4_000, windowStartMs: 1_000_000), .live(positionMs: 14_000, windowStartMs: 1_000_000))
        XCTAssertTrue(viewer.model.transport.liveShown)
        XCTAssertFalse(viewer.model.transport.atLive)
        XCTAssertEqual(viewer.model.transport.position?.time, "−0:20")
        viewer.model.goLive()
        // As far as the nearer feed can go, so their offset stays.
        XCTAssertEqual(viewer.player("One").seeks, [14_000])
        XCTAssertEqual(viewer.player("Two").seeks, [24_000])
        viewer.tick(after: 200)
        XCTAssertTrue(viewer.player("One").asked && viewer.player("Two").asked)
        XCTAssertTrue(viewer.model.transport.atLive)
        viewer.model.goLive()
        XCTAssertEqual(viewer.model.notice, "Already live.")
    }

    func testBackToLiveMovesOneFeedAndPlaysBothOn() {
        let viewer = viewer(
            .live(positionMs: 4_000, windowStartMs: 1_000_000), .live(positionMs: 14_000, windowStartMs: 1_000_000))
        XCTAssertTrue(viewer.model.controls.menu.contains { $0.action == .backToLive(.b) && $0.enabled })
        let (one, two) = (viewer.player("One"), viewer.player("Two"))
        one.loadsAfterSeeks = true
        viewer.model.choose(.backToLive(.a))
        XCTAssertEqual(one.liveSeeks, 1)
        XCTAssertEqual(two.liveSeeks, 0)
        XCTAssertFalse(two.asked)
        viewer.tick(after: 200)
        XCTAssertFalse(two.asked)
        one.reading.sample?.ready = true
        for _ in 0..<3 { viewer.tick(after: 200) }
        XCTAssertTrue(one.asked && two.asked)

        // A feed that fails later still joins the one that plays.
        viewer.session("One").failure = .reason(.playerFailed)
        viewer.tick()
        viewer.model.recover(.a)
        viewer.session("One").player = FakePlayer(.live(positionMs: 24_000, windowStartMs: 1_000_000))
        for _ in 0..<3 { viewer.tick(after: 200) }
        XCTAssertTrue(viewer.player("One").asked && two.asked)
    }

    func testASingleLiveFeedWithoutAClockStillReturnsToLive() {
        let viewer = viewer(.live(positionMs: 4_000))
        XCTAssertNil(viewer.model.transport.position)
        XCTAssertTrue(viewer.model.transport.liveShown)
        viewer.model.goLive()
        XCTAssertEqual(viewer.player("One").liveSeeks, 1)
        for _ in 0..<3 { viewer.tick(after: 200) }
        XCTAssertTrue(viewer.player("One").asked)
    }

    // MARK: Start over

    func testStartOverKeepsAPairsOffset() {
        let viewer = viewer(.replay(positionMs: 30_000), .replay(positionMs: 20_000))
        viewer.model.choose(.startOver)
        XCTAssertEqual(viewer.player("One").seeks, [10_000])
        XCTAssertEqual(viewer.player("Two").seeks, [0])
        XCTAssertEqual(viewer.model.notice, "Started over · 0:10 / 1:00")
    }

    func testStartOverLeavesALiveFeed() {
        let viewer = viewer(.replay(positionMs: 30_000), .live(positionMs: 4_000, windowStartMs: 1_000_000))
        viewer.model.choose(.startOver)
        XCTAssertEqual(viewer.player("One").seeks, [0])
        XCTAssertEqual(viewer.player("Two").seeks, [])
        viewer.tick(after: 200)
        XCTAssertTrue(viewer.player("One").asked && viewer.player("Two").asked)
    }

    // MARK: Previews

    func testPreviewsLoadTheTargetFirstAndForgetFailuresAfterTheScrub() async {
        let source = FakePreviews()
        let viewer = viewer(
            .replay(positionMs: 30_000), previews: ScrubPreviewLoader([.a: source]) { file, _ in FakeSheet(file) })
        viewer.model.scrub(held: true)
        viewer.model.scrub(to: 25)
        XCTAssertNil(viewer.model.preview)
        // One second a tile and ten a sheet: the target's, the next, the last.
        await until { await source.asked == [2, 3, 1] }
        XCTAssertEqual(viewer.model.preview?.bounds, ScrubTileBounds(left: 50, top: 0, width: 10, height: 10))
        // The fourth fails, and is asked for again only by the next scrub.
        await source.fail(4)
        viewer.model.scrub(to: 45)
        XCTAssertNil(viewer.model.preview)
        await until { await source.asked == [2, 3, 1, 4, 5] }
        viewer.model.scrub(to: 46)
        viewer.model.scrub(to: 26)
        XCTAssertEqual(viewer.model.preview?.bounds.left, 60)
        viewer.model.scrub(held: false)
        XCTAssertNil(viewer.model.preview)
        let asked = await source.asked
        XCTAssertEqual(asked, [2, 3, 1, 4, 5])
        viewer.model.scrub(held: true)
        viewer.model.scrub(to: 45)
        await until { await source.asked == [2, 3, 1, 4, 5, 4] }
    }

    func testThePreviewSitsAboveTheThumb() {
        let viewer = viewer(.replay())
        let layout = viewer.model.layout(ViewerModel.Measures(width: 852, height: 393, topBar: 64, bottomBar: 140))
        let place = viewer.model.previewPlace(in: layout, rowTop: 8, thumb: 426)
        XCTAssertEqual(place.width, 192 + ViewerModel.previewPadding)
        XCTAssertEqual(place.left + place.width / 2, 426)
        XCTAssertEqual(place.top + place.height, 393 - 140 + 8 - 4)
    }

    func testATwitchVideosPreviewsCarryNoToken() async {
        let info = "https://d1m7jfoe9zdc1j.cloudfront.net/abc_def_1/storyboards/123-info.json"
        let board = #"[{"quality":"high","count":60,"interval":1,"cols":5,"rows":2,"width":220,"height":124,"images":["123-high-0.jpg"]}]"#
        let twitch = FakeTwitch([.answer(200, #"{"data":{"video":{"seekPreviewsURL":"\#(info)"}}}"#)])
        let files = FakeFiles([info: Data(board.utf8), info.replacingOccurrences(of: "info.json", with: "high-0.jpg"): Data([1])])
        let previews = TwitchScrubPreviews(.twitch("123", replay: true), exchange: twitch, files: files)!
        let layout = await previews.layout()
        XCTAssertEqual(layout?.columns, 5)
        let sheet = await previews.sheet(0)
        XCTAssertEqual(sheet, Data([1]))
        let none = await previews.sheet(1)
        XCTAssertNil(none)
        let sent = await twitch.sent
        XCTAssertEqual(sent.map(\.authorization), [nil])
        XCTAssertNil(TwitchScrubPreviews(.twitch("123"), exchange: twitch, files: files))
    }

    private func until(_ done: () async -> Bool, line: UInt = #line) async {
        for _ in 0..<500 {
            if await done() {
                // What it delivered reaches the main actor.
                for _ in 0..<20 { await Task.yield() }
                return
            }
            try? await Task.sleep(for: .milliseconds(2))
        }
        XCTFail("It did not happen", line: line)
    }
}

/// Sheets of ten tiles of one second, 10 by 10 pixels each, in one row.
private actor FakePreviews: ScrubPreviewSource {
    private(set) var asked: [Int] = []
    private var failing: Set<Int> = []

    func fail(_ index: Int) { failing.insert(index) }

    func layout() async -> ScrubSheetGeometry? {
        ScrubSheetGeometry(intervalMs: 1_000, columns: 10, rows: 1, tileWidth: 10, tileHeight: 10, tileCount: 60)
    }

    func sheet(_ index: Int) async -> Data? {
        asked.append(index)
        return failing.contains(index) ? nil : Data(count: 100 * 10 * 4)
    }
}

private final class FakeSheet: ScrubSheet {
    let width = 100
    let height = 10
    let bytes: Int

    init(_ file: Data) { bytes = file.count }
}

private struct FakeFiles: PublicFiles {
    let files: [String: Data]

    init(_ files: [String: Data]) { self.files = files }

    func read(_ url: String, limit: Int, accept: String) async -> Data? { files[url].flatMap { $0.count <= limit ? $0 : nil } }
}
