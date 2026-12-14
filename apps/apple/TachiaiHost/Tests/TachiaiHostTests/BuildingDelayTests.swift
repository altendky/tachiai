import Foundation
import TachiaiCore
@testable import TachiaiHost
import XCTest

/// A live feed asked to go further back than its history is held until that
/// reaches far enough (#618).
@MainActor
final class BuildingDelayTests: XCTestCase {
    private static let windowStartMs: Int64 = 1_790_000_000_000

    /// Two live feeds at the given places in their history that play, with the
    /// Timing panel open.
    private func viewer(
        _ a: Int64 = 24_000, _ b: Int64 = 3_000, historyMs: Int64 = 30_000, memory: FakeMemory = FakeMemory(),
        diagnostics: WatchDiagnostics? = nil
    ) async -> FakeViewer {
        let viewer = FakeViewer(
            a: .twitch("1", title: "One"), b: .twitch("2", title: "Two"), memory: memory, diagnostics: diagnostics)
        viewer.session("One").player = FakePlayer(nil)
        viewer.session("Two").player = FakePlayer(nil)
        viewer.tick()
        for (title, at) in [("One", a), ("Two", b)] {
            var sample = TimingSample.live(positionMs: historyMs - 6_000, windowStartMs: Self.windowStartMs)
            sample.durationMs = historyMs
            sample.defaultPositionMs = historyMs - 6_000
            viewer.player(title).reading.sample = sample
            viewer.tick()
            viewer.player(title).reading.sample?.positionMs = at
        }
        await settle(viewer)
        viewer.model.toggle(.timing)
        viewer.tick()
        return viewer
    }

    private func settle(_ viewer: FakeViewer) async {
        for _ in 0..<6 {
            for _ in 0..<40 { await Task.yield() }
            viewer.tick()
        }
    }

    /// Both broadcasts go on, and the history of both with them. What plays
    /// goes on too.
    private func goOn(_ viewer: FakeViewer, _ ms: Int64) {
        for title in ["One", "Two"] {
            guard let player = viewer.session(title).fake, var sample = player.reading.sample else { continue }
            sample.durationMs! += ms
            sample.defaultPositionMs! += ms
            if sample.playing { sample.positionMs! += ms }
            player.reading.sample = sample
        }
        viewer.tick(after: ms)
    }

    private func position(_ viewer: FakeViewer, _ title: String) -> Int64 { viewer.player(title).reading.sample!.positionMs! }
    private func lead(_ viewer: FakeViewer) -> Int64 { position(viewer, "One") - position(viewer, "Two") }
    private func delay(_ viewer: FakeViewer, _ side: FeedSide = .b) -> String? { viewer.model.panes[side]?.delay }

    private func press(_ viewer: FakeViewer, _ side: FeedSide, _ title: String) throws {
        let row = try XCTUnwrap(viewer.model.timing?.rows.first { $0.side == side })
        viewer.model.adjust(try XCTUnwrap(row.steps.first { $0.title == title }))
    }

    private func assertPlaying(_ viewer: FakeViewer, _ one: Bool, _ two: Bool, file: StaticString = #filePath, line: UInt = #line) {
        XCTAssertEqual([viewer.player("One").asked, viewer.player("Two").asked], [one, two], file: file, line: line)
    }

    func testAStepBeyondTheHistoryIsBuilt() async throws {
        let memory = FakeMemory()
        let viewer = await viewer(memory: memory)
        assertPlaying(viewer, true, true)
        let before = lead(viewer)
        try press(viewer, .a, "5 s")
        assertPlaying(viewer, true, false)
        XCTAssertEqual(delay(viewer), "Building delay… 0:05")
        XCTAssertNil(delay(viewer, .a))
        XCTAssertTrue(viewer.model.panes[.b]!.spokenDelay.contains("Two"))
        let rows = try XCTUnwrap(viewer.model.timing?.rows)
        XCTAssertTrue(rows.allSatisfy { $0.enabled && !$0.dimmed && !$0.mark.enabled })
        XCTAssertNotEqual(rows[0].state, rows[1].state)

        goOn(viewer, 2_000)
        XCTAssertEqual(delay(viewer), "Building delay… 0:03")
        assertPlaying(viewer, true, false)
        goOn(viewer, 3_000)
        goOn(viewer, 100)
        assertPlaying(viewer, true, true)
        XCTAssertNil(delay(viewer))
        XCTAssertEqual(Double(lead(viewer)), Double(before) + 5_000, accuracy: 150)
        await settle(viewer)
        XCTAssertEqual(viewer.model.watch.pair?.requestedMs, 5_000)
        let saved = await memory.offset
        XCTAssertEqual(saved, PairOffsetPreference(offsetMs: 5_000, enabled: true, correspondence: nil))
    }

    func testStepsMeanwhileChangeTheDelay() async throws {
        let memory = FakeMemory()
        let viewer = await viewer(memory: memory)
        try press(viewer, .a, "5 s")
        try press(viewer, .a, "5 s")
        XCTAssertEqual(delay(viewer), "Building delay… 0:10")
        try press(viewer, .b, "1 s")
        XCTAssertEqual(delay(viewer), "Building delay… 0:09")
        for _ in 0..<10 { goOn(viewer, 1_000) }
        XCTAssertNil(delay(viewer))
        assertPlaying(viewer, true, true)
        await settle(viewer)
        XCTAssertEqual(viewer.model.watch.pair?.requestedMs, 9_000)
        let saved = await memory.offset
        XCTAssertEqual(saved?.offsetMs, 9_000)
    }

    func testPauseReturnsTheHeldFeed() async throws {
        let directory = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let (journals, memory) = (Journals(directory: directory), FakeMemory())
        let viewer = await viewer(memory: memory, diagnostics: WatchDiagnostics(journals))
        let before = lead(viewer)
        try press(viewer, .a, "5 s")
        goOn(viewer, 2_000)
        viewer.model.playOrPause()
        assertPlaying(viewer, false, false)
        XCTAssertNil(delay(viewer))
        XCTAssertEqual(lead(viewer), before)
        await settle(viewer)
        XCTAssertEqual(viewer.model.watch.pair?.requestedMs, 0)
        XCTAssertEqual(viewer.model.watch.pair?.requestedValid, true)
        let saved = await memory.offset
        XCTAssertNil(saved)
        // It is no failed step.
        journals.flush()
        XCTAssertFalse(FileManager.default.fileExists(atPath: journals.url(.timing).path))
        viewer.model.playOrPause()
        assertPlaying(viewer, true, true)
    }

    func testASkipReturnsItWithTheOneSeek() async throws {
        let viewer = await viewer(54_000, 40_000, historyMs: 60_000, memory: saved(50_000))
        XCTAssertNotNil(delay(viewer))
        goOn(viewer, 4_000)
        let seeks = viewer.player("Two").seeks.count
        viewer.model.skip(try XCTUnwrap(ViewerModel.skips.back.first { $0.deltaMs == -10_000 }))
        XCTAssertNil(delay(viewer))
        XCTAssertEqual(position(viewer, "One"), 48_000)
        XCTAssertEqual(viewer.player("Two").seeks.dropFirst(seeks), [34_000])
        await settle(viewer)
        XCTAssertEqual(lead(viewer), 14_000)
        assertPlaying(viewer, true, true)
        XCTAssertEqual(viewer.model.watch.status, .delayBuildCanceled(cancel: .moved))
    }

    /// The other feed is at live and cannot go forward.
    func testASkipThatMovesNothingEndsItToo() async throws {
        let viewer = await viewer(54_000, 40_000, historyMs: 60_000, memory: saved(50_000))
        goOn(viewer, 4_000)
        viewer.model.skip(ViewerModel.skips.forward[0])
        XCTAssertNil(delay(viewer))
        XCTAssertEqual(position(viewer, "One"), 58_000)
        XCTAssertEqual(lead(viewer), 14_000)
        assertPlaying(viewer, true, true)
        XCTAssertEqual(viewer.model.watch.status, .delayBuildCanceled(cancel: .offsetUnchanged))
    }

    func testBackToLiveEndsIt() async throws {
        let viewer = await viewer()
        try press(viewer, .a, "5 s")
        XCTAssertTrue(viewer.model.controls.menu.contains { $0.action == .backToLive(.b) && $0.enabled })
        viewer.model.choose(.backToLive(.b))
        await settle(viewer)
        XCTAssertNil(delay(viewer))
        XCTAssertEqual(position(viewer, "Two"), 24_000)
        assertPlaying(viewer, true, true)
        XCTAssertEqual(viewer.model.watch.pair?.requestedValid, false)
    }

    func testAFailureOfTheOtherFeedEndsIt() async throws {
        let viewer = await viewer()
        try press(viewer, .a, "5 s")
        viewer.session("One").failure = .reason(.playerFailed)
        viewer.tick()
        XCTAssertNil(delay(viewer))
        XCTAssertFalse(viewer.model.watch.busy)
    }

    private func saved(_ offsetMs: Int64) -> FakeMemory {
        FakeMemory(offset: PairOffsetPreference(offsetMs: offsetMs, enabled: true, correspondence: nil))
    }

    /// Restoring a saved offset waits until both feeds play, then uses the
    /// history there is and builds the rest.
    func testASavedOffsetIsBuiltOnceBothPlay() async throws {
        let viewer = await viewer(54_000, 40_000, historyMs: 60_000, memory: saved(50_000))
        assertPlaying(viewer, true, false)
        XCTAssertEqual(viewer.player("Two").seeks.last, timingConstants().delayBuildHoldMarginMs)
        XCTAssertEqual(delay(viewer), "Building delay… 0:40")
        for _ in 0..<41 { goOn(viewer, 1_000) }
        assertPlaying(viewer, true, true)
        XCTAssertEqual(Double(lead(viewer)), 64_000, accuracy: 150)
        await settle(viewer)
        XCTAssertTrue(viewer.model.timing!.offset.on)
        // Once.
        XCTAssertNil(delay(viewer))
    }
}
