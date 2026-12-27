import Foundation
import TachiaiCore
@testable import TachiaiHost
import XCTest

@MainActor
final class ViewerTimingTests: XCTestCase {
    private static let streams = (
        a: ChosenStream.twitch("1", title: "One", replay: true), b: ChosenStream.twitch("2", title: "Two", replay: true)
    )

    /// Two replays at the given positions that play once what was saved is
    /// read, with the Timing panel open.
    private func viewer(_ a: Int64 = 30_000, _ b: Int64 = 30_000, memory: FakeMemory? = nil) async -> FakeViewer {
        let viewer = FakeViewer(a: Self.streams.a, b: Self.streams.b, memory: memory ?? FakeMemory())
        viewer.session("One").player = FakePlayer(.replay(positionMs: a))
        viewer.session("Two").player = FakePlayer(.replay(positionMs: b))
        await settle(viewer)
        viewer.model.toggle(.timing)
        viewer.tick()
        return viewer
    }

    /// Lets what is read and saved arrive, and the feeds settle.
    private func settle(_ viewer: FakeViewer) async {
        for _ in 0..<6 {
            for _ in 0..<40 { await Task.yield() }
            viewer.tick(after: 100)
        }
    }

    private func position(_ viewer: FakeViewer, _ title: String) -> Int64 { viewer.player(title).reading.sample!.positionMs! }

    /// How far A is ahead of B.
    private func lead(_ viewer: FakeViewer) -> Int64 { position(viewer, "One") - position(viewer, "Two") }

    private func timing(_ viewer: FakeViewer, file: StaticString = #filePath, line: UInt = #line) throws -> ViewerModel.Timing {
        try XCTUnwrap(viewer.model.timing, file: file, line: line)
    }

    private func press(_ viewer: FakeViewer, _ side: FeedSide, _ title: String) throws {
        let row = try XCTUnwrap(timing(viewer).rows.first { $0.side == side })
        viewer.model.adjust(try XCTUnwrap(row.steps.first { $0.title == title }))
    }

    // MARK: Steps

    func testThePanelReadsAsAndroids() async throws {
        let viewer = await viewer()
        let timing = try timing(viewer)
        XCTAssertEqual(timing.rows.map(\.title), ["Advance A · Twitch · One", "Advance B · Twitch · Two"])
        for row in timing.rows { XCTAssertEqual(row.steps.map(\.title), ["0.1 s", "0.25 s", "0.5 s", "1 s", "5 s"]) }
        XCTAssertEqual(
            timing.rows[1].steps[3].spoken, "Advance B · Twitch · Two by 1 s relative to A · Twitch · One")
        XCTAssertEqual(timing.rows.map(\.mark.title), ["Mark", "Mark"])
        XCTAssertEqual(timing.rows[0].mark.spoken, "Mark matching event in feed A · Twitch · One")
        XCTAssertTrue(timing.rows.allSatisfy { $0.enabled && !$0.dimmed && $0.mark.enabled })
        XCTAssertTrue(timing.marks.text.hasPrefix("Press Mark in each row"))
        XCTAssertFalse(timing.offset.enabled)
        XCTAssertEqual(timing.readback.text.split(separator: "\n").first, "No offset value to apply.")

        let single = FakeViewer(a: Self.streams.a, b: nil)
        XCTAssertNil(single.model.timing)
    }

    func testAStepMovesTheFeedsApartAndTheyPlayOn() async throws {
        let memory = FakeMemory()
        let viewer = await viewer(memory: memory)
        try press(viewer, .a, "1 s")
        XCTAssertEqual(lead(viewer), 1_000)
        XCTAssertTrue(viewer.model.panel == .timing)
        await settle(viewer)
        XCTAssertEqual(lead(viewer), 1_000)
        XCTAssertTrue(viewer.player("One").asked && viewer.player("Two").asked)
        try press(viewer, .b, "0.25 s")
        XCTAssertEqual(lead(viewer), 750)
        await settle(viewer)
        let timing = try timing(viewer)
        XCTAssertTrue(timing.offset.on && timing.offset.enabled)
        XCTAssertTrue(timing.readback.text.contains("0.75 s"), timing.readback.text)
        let saved = await memory.offset
        XCTAssertEqual(saved, PairOffsetPreference(offsetMs: 750, enabled: true, correspondence: nil))
    }

    func testAStepWaitsForTheLastOne() async throws {
        let viewer = await viewer()
        for title in ["One", "Two"] { viewer.player(title).loadsAfterSeeks = true }
        try press(viewer, .a, "1 s")
        let row = try timing(viewer).rows[0]
        XCTAssertTrue(row.enabled && row.dimmed)
        XCTAssertFalse(row.state.isEmpty)
        try press(viewer, .a, "1 s")
        XCTAssertEqual(lead(viewer), 1_000)
        XCTAssertFalse(viewer.player("One").asked || viewer.player("Two").asked)
        for title in ["One", "Two"] { viewer.player(title).reading.sample?.ready = true }
        await settle(viewer)
        XCTAssertFalse(try timing(viewer).rows[0].dimmed)
        XCTAssertTrue(viewer.player("One").asked && viewer.player("Two").asked)
    }

    func testAStepKeepsPausedFeedsPaused() async throws {
        let viewer = await viewer()
        viewer.model.playOrPause()
        try press(viewer, .b, "5 s")
        await settle(viewer)
        XCTAssertEqual(lead(viewer), -5_000)
        XCTAssertFalse(viewer.player("One").asked || viewer.player("Two").asked)
    }

    // MARK: Marks

    func testTwoMarksOfOneEventAlignTheFeeds() async throws {
        let memory = FakeMemory()
        let viewer = await viewer(30_000, 20_000, memory: memory)
        viewer.model.mark(.a)
        var timing = try timing(viewer)
        XCTAssertEqual(timing.rows.map(\.mark.title), ["Marked", "Mark"])
        XCTAssertTrue(timing.rows[0].mark.on)
        XCTAssertEqual(timing.marks.text, "A marked. Mark B at the same event to align automatically.")
        // B shows the event 2 s later than A did.
        for title in ["One", "Two"] { viewer.player(title).reading.sample?.positionMs! += 2_000 }
        viewer.model.mark(.b)
        XCTAssertEqual(lead(viewer), 8_000)
        await settle(viewer)
        timing = try self.timing(viewer)
        XCTAssertEqual(timing.rows.map(\.mark.title), ["Mark", "Mark"])
        XCTAssertFalse(timing.marks.text.hasPrefix("Press Mark"), timing.marks.text)
        XCTAssertTrue(viewer.player("One").asked && viewer.player("Two").asked)
        let saved = await memory.offset
        XCTAssertEqual(saved?.enabled, true)
        XCTAssertEqual(saved?.correspondence?.aMs, 30_000)
        XCTAssertEqual(saved?.correspondence?.bMs, 22_000)
        XCTAssertEqual(saved?.correspondence?.aTimeline, .replay(durationMs: 60_000))
    }

    func testAMarkedButtonClearsTheMarks() async throws {
        let viewer = await viewer()
        viewer.model.mark(.b)
        XCTAssertTrue(try timing(viewer).rows[1].mark.on)
        viewer.model.mark(.b)
        XCTAssertFalse(try timing(viewer).rows[1].mark.on)
        XCTAssertEqual(viewer.player("One").seeks + viewer.player("Two").seeks, [])
    }

    func testAFailedFeedsMarksAreGone() async throws {
        let viewer = await viewer()
        viewer.model.mark(.a)
        viewer.session("Two").failure = .reason(.playerFailed)
        viewer.tick()
        XCTAssertFalse(try timing(viewer).rows[0].mark.on)
        XCTAssertFalse(try timing(viewer).rows[0].enabled)
    }

    /// Two live feeds whose playlists' newest segments are `newest`, `startMs`
    /// into their footage.
    private func live(_ memory: FakeMemory, _ a: Int64, _ b: Int64, newest: ClosedRange<Int64>) async -> FakeViewer {
        let viewer = FakeViewer(a: .twitch("1", title: "One"), b: .twitch("2", title: "Two"), memory: memory)
        for (title, at) in [("One", a), ("Two", b)] {
            let player = FakePlayer(.live(positionMs: 24_000, windowStartMs: newest.lowerBound * 2_000))
            player.reading.liveSegments = newest.map {
                HlsTimelineSample(sequence: $0, startTimeMs: $0 * 2_000, durationMs: 2_000, discontinuity: 0)
            }
            viewer.session(title).player = player
            viewer.tick()
            player.reading.sample?.positionMs = at
        }
        await settle(viewer)
        return viewer
    }

    /// The marked times apply again while a later viewer still finds a segment
    /// of then, and only the seconds after that.
    func testMarksOnLiveFeedsAreFoundAgain() async throws {
        let memory = FakeMemory()
        let first = await live(memory, 20_000, 15_000, newest: 100...107)
        first.model.toggle(.timing)
        first.tick()
        first.model.mark(.a)
        // B shows the event 2 s later than A did.
        for title in ["One", "Two"] { first.player(title).reading.sample?.positionMs! += 2_000 }
        first.model.mark(.b)
        await settle(first)
        XCTAssertEqual(lead(first), 3_000)
        let saved = await memory.offset
        XCTAssertEqual(saved?.correspondence?.aLive, true)
        guard case .hls(let samples) = saved?.correspondence?.aTimeline else { return XCTFail("\(String(describing: saved))") }
        XCTAssertEqual(samples.map(\.sequence), Array(100...107))

        XCTAssertEqual(saved?.offsetMs, -2_000)

        for (newest, apart) in [(Int64(104)...111, Int64(3_000)), (200...207, 0)] {
            let later = await live(FakeMemory(offset: saved), 20_000, 18_000, newest: newest)
            XCTAssertEqual(lead(later), apart, "\(newest)")
            XCTAssertTrue(later.player("One").asked && later.player("Two").asked)
        }
    }

    // MARK: The saved offset

    private func saved(_ offsetMs: Int64, enabled: Bool = true) -> FakeMemory {
        FakeMemory(offset: PairOffsetPreference(offsetMs: offsetMs, enabled: enabled, correspondence: nil))
    }

    func testTheSavedOffsetAppliesAtTheStart() async throws {
        let viewer = await viewer(memory: saved(2_000))
        XCTAssertEqual(lead(viewer), 2_000)
        XCTAssertTrue(viewer.player("One").asked && viewer.player("Two").asked)
        XCTAssertTrue(try timing(viewer).offset.on)
        // Once.
        await settle(viewer)
        XCTAssertEqual(lead(viewer), 2_000)
    }

    func testAnOffsetTurnedOffIsKeptForTheToggle() async throws {
        let memory = saved(2_000, enabled: false)
        let viewer = await viewer(memory: memory)
        XCTAssertEqual(lead(viewer), 0)
        XCTAssertTrue(try timing(viewer).offset.enabled)
        viewer.model.toggleOffset()
        XCTAssertEqual(lead(viewer), 2_000)
        await settle(viewer)
        XCTAssertTrue(try timing(viewer).offset.on)
        var stored = await memory.offset
        XCTAssertEqual(stored?.enabled, true)
        viewer.model.toggleOffset()
        await settle(viewer)
        XCTAssertEqual(lead(viewer), 0)
        stored = await memory.offset
        XCTAssertEqual(stored, PairOffsetPreference(offsetMs: 2_000, enabled: false, correspondence: nil))
    }

    func testAnUnreadableOffsetSaysSoAndStepsStillWork() async throws {
        let viewer = await viewer(memory: FakeMemory(offsetFails: true))
        XCTAssertTrue(try timing(viewer).readback.text.contains("could not be read"))
        XCTAssertFalse(try timing(viewer).offset.enabled)
        XCTAssertTrue(viewer.player("One").asked && viewer.player("Two").asked)
        try press(viewer, .a, "1 s")
        await settle(viewer)
        XCTAssertEqual(lead(viewer), 1_000)
        XCTAssertTrue(viewer.player("One").asked && viewer.player("Two").asked)
    }

    func testAFeedOpenedAgainTakesTheOffset() async throws {
        let viewer = await viewer(memory: saved(2_000))
        viewer.session("One").failure = .reason(.playerFailed)
        viewer.tick()
        XCTAssertTrue(viewer.player("Two").asked)
        viewer.model.recover(.a)
        viewer.session("One").player = FakePlayer(.replay(positionMs: 0))
        await settle(viewer)
        XCTAssertEqual(lead(viewer), 2_000)
        XCTAssertTrue(viewer.player("One").asked && viewer.player("Two").asked)
        XCTAssertTrue(try timing(viewer).offset.on)
    }

    func testSkipsKeepTheOffset() async throws {
        let viewer = await viewer(memory: saved(2_000))
        viewer.model.skip((ViewerModel.skips.back + ViewerModel.skips.forward).first { $0.deltaMs == 10_000 }!)
        await settle(viewer)
        XCTAssertEqual(lead(viewer), 2_000)
        XCTAssertTrue(try timing(viewer).offset.on)
    }

    func testBackToLiveLeavesTheOffset() async throws {
        let viewer = FakeViewer(a: .twitch("1", title: "One"), b: .twitch("2", title: "Two"), memory: saved(-2_000))
        for title in ["One", "Two"] {
            viewer.session(title).player = FakePlayer(.live(positionMs: 24_000, windowStartMs: 1_000_000))
        }
        await settle(viewer)
        XCTAssertEqual(lead(viewer), -2_000)
        viewer.model.toggle(.timing)
        viewer.tick()
        XCTAssertTrue(try timing(viewer).offset.on)
        viewer.model.choose(.backToLive(.a))
        await settle(viewer)
        XCTAssertEqual(lead(viewer), 0)
        XCTAssertTrue(viewer.player("One").asked && viewer.player("Two").asked)
        XCTAssertFalse(try timing(viewer).offset.on)
    }

    // MARK: Replay positions

    private func left(_ a: Int64, _ b: Int64) -> [StoredPosition] {
        [
            StoredPosition(item: replayPositionKey(resource: Self.streams.a.item.resource), positionMs: a),
            StoredPosition(item: replayPositionKey(resource: Self.streams.b.item.resource), positionMs: b),
        ]
    }

    func testReplaysResumeWhereTheyWereLeft() async throws {
        let viewer = await viewer(0, 0, memory: FakeMemory(positions: left(40_000, 25_000)))
        XCTAssertEqual([position(viewer, "One"), position(viewer, "Two")], [40_000, 25_000])
        XCTAssertTrue(viewer.player("One").asked && viewer.player("Two").asked)
        XCTAssertEqual(viewer.model.notice, "Resumed A at 0:40, B at 0:25. Start over is in ⋯ More.")
    }

    func testPositionsAreSavedOnPauseAndAtTheEnd() async {
        let memory = FakeMemory()
        let viewer = await viewer(memory: memory)
        viewer.player("One").reading.sample?.positionMs = 33_000
        viewer.tick()
        viewer.model.playOrPause()
        await settle(viewer)
        var positions = await memory.positions
        XCTAssertEqual(positions, left(33_000, 30_000))
        viewer.player("Two").reading.sample?.positionMs = 31_000
        viewer.tick()
        viewer.model.stop()
        for _ in 0..<40 { await Task.yield() }
        positions = await memory.positions
        XCTAssertEqual(positions.first { $0.item == left(0, 0)[1].item }?.positionMs, 31_000)
    }

    func testPositionsAreSavedNowAndThen() async {
        let memory = FakeMemory()
        let viewer = await viewer(memory: memory)
        var saves = await memory.saves
        XCTAssertEqual(saves, 0)
        viewer.player("One").reading.sample?.positionMs = 33_000
        viewer.tick(after: timingConstants().replayPositionSaveIntervalMs)
        await settle(viewer)
        saves = await memory.saves
        XCTAssertEqual(saves, 1)
    }

    func testStartOverForgetsThem() async {
        let memory = FakeMemory(positions: left(40_000, 25_000))
        let viewer = await viewer(0, 0, memory: memory)
        viewer.model.choose(.startOver)
        for _ in 0..<40 { await Task.yield() }
        let positions = await memory.positions
        XCTAssertEqual(positions, [])
    }

    func testPlayAgainStartsFromTheBeginning() async {
        let memory = FakeMemory(positions: left(40_000, 25_000))
        let viewer = await viewer(0, 0, memory: memory)
        viewer.player("One").reading.ended = true
        viewer.tick()
        viewer.model.recover(.a)
        let again = FakePlayer(.replay(positionMs: 0))
        viewer.session("One").player = again
        for _ in 0..<40 { await Task.yield() }
        viewer.tick()
        XCTAssertFalse(again.seeks.contains(40_000))
        let positions = await memory.positions
        XCTAssertFalse(positions.contains { $0.item == left(0, 0)[0].item })
    }
}
