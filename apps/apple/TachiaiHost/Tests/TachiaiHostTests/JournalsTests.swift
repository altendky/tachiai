import Foundation
import TachiaiCore
@testable import TachiaiHost
import XCTest

/// The failure and playback journals, in a directory of the test's own.
@MainActor
final class JournalsTests: XCTestCase {
    private final class Lines: @unchecked Sendable {
        private let lock = NSLock()
        private var lines: [String] = []
        func add(_ line: String) { lock.withLock { lines.append(line) } }
        var all: [String] { lock.withLock { lines } }
    }

    private let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    private let lines = Lines()
    private lazy var journals = Journals(directory: directory) { [lines] in lines.add($0) }

    override func tearDown() async throws { try? FileManager.default.removeItem(at: directory) }

    private func text(_ file: Journals.File) -> String? {
        journals.flush()
        return try? String(contentsOf: journals.url(file), encoding: .utf8)
    }

    private func failures() throws -> [FailureJournalRecord] { try failureJournalDecode(text: text(.failures) ?? "") }
    private func health() throws -> [PlaybackHealthRecord] { try playbackHealthJournalDecode(text: text(.health) ?? "") }
    private func timing() throws -> [TimingFailureEvidence] { try timingFailureJournalDecode(text: text(.timing) ?? "") }

    private func viewer() -> FakeViewer {
        let viewer = FakeViewer.playingPair(diagnostics: WatchDiagnostics(journals))
        viewer.tick(after: 1_000)
        return viewer
    }

    private func observation(_ session: String, stage: FailureJournalStage = .feedFailure) -> FailureJournalObservation {
        FailureJournalObservation(
            timestampMs: 1_000, sessionId: session, stage: stage, slot: .a, thread: .main, blocked: false,
            failure: FailureJournalFailure(category: .none, causes: [], frames: []), reason: .networkFailed)
    }

    // MARK: Files

    func testFailuresAreAddedInOrderAndAnInvalidOneLosesOnlyItself() async throws {
        let session = Journals.newId()
        journals.add(observation(session))
        journals.add(observation("not an identifier"))
        journals.add(observation(session, stage: .feedCleanupUnconfirmed))
        XCTAssertEqual(try failures().map(\.stage), [.feedFailure, .feedCleanupUnconfirmed])
        XCTAssertEqual(lines.all.count, 1)
        XCTAssertTrue(lines.all[0].contains("JOURNAL_UNAVAILABLE"), lines.all[0])
        // Another run reads what the last one left.
        Journals(directory: directory).add(observation(session))
        XCTAssertEqual(try failures().first?.sessionId, session)
    }

    func testWhatWasAddedIsWrittenBeforeTheAppEnds() async throws {
        journals.add(observation(Journals.newId()))
        journals.flushBeforeEnd()
        let text = try String(contentsOf: journals.url(.failures), encoding: .utf8)
        XCTAssertEqual(try failureJournalDecode(text: text).count, 1)
    }

    /// As Android notes it, for the viewer and not for a feed.
    func testARouteWhoseEndIsNotConfirmedAfterStopIsNoted() async throws {
        let viewer = viewer()
        viewer.session("One").routeClosed = Task { false }
        viewer.session("Two").routeClosed = Task { true }
        viewer.model.stop()
        await eventually { viewer.recovery.asking }
        await eventually { (try? self.failures().count) == 1 }
        let records = try failures()
        XCTAssertEqual(records.map(\.stage), [.routeClose])
        XCTAssertEqual(records.map(\.slot), [.none])
    }

    func testRoutesThatEndAfterStopAreNotNoted() async throws {
        let viewer = viewer()
        viewer.session("One").routeClosed = Task { true }
        viewer.model.stop()
        await eventually { viewer.recovery.block.playbackAvailable }
        XCTAssertNil(text(.failures))
    }

    func testAnUnreadableJournalIsLeftAsItIs() async throws {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        for file in [Journals.File.failures, .health, .timing] {
            try Data("something else".utf8).write(to: journals.url(file))
        }
        let viewer = viewer()
        viewer.session("One").failure = .reason(.networkFailed)
        viewer.tick()
        for file in [Journals.File.failures, .health, .timing] { XCTAssertEqual(text(file), "something else") }
        XCTAssertTrue(lines.all.contains { $0.contains("JOURNAL_UNAVAILABLE") })
        // Playback went on as without a journal.
        XCTAssertTrue(viewer.player("Two").asked)
    }

    func testOnlyClosedContentIsWritten() async throws {
        let viewer = viewer()
        viewer.session("One").evidence = RequestEvidence(transport: transportErrorRecord(kind: .dns), stage: .requestRead)
        viewer.session("One").failure = .reason(.networkFailed)
        viewer.tick()
        let written = [text(.failures), text(.health)].compactMap { $0 }
        XCTAssertEqual(written.count, 2)
        for text in written {
            for hidden in ["One", "Two", "instance", "40934651", "http"] { XCTAssertFalse(text.contains(hidden), text) }
        }
    }

    // MARK: What the viewer writes

    func testAFailedFeedIsRecordedWithItsRequest() async throws {
        let viewer = viewer()
        let transport = transportErrorRecord(kind: .dns)
        viewer.session("One").evidence = RequestEvidence(transport: transport, stage: .requestRead)
        viewer.session("One").failure = .reason(.networkFailed)
        viewer.tick()
        let failures = try failures()
        XCTAssertEqual(failures.map(\.stage), [.mediaRequestRead, .feedFailure])
        XCTAssertEqual(failures[0].failure.category, failureJournalTransportCategory(transport: transport))
        XCTAssertEqual(failures[1].reason, .networkFailed)
        XCTAssertEqual(Set(failures.map(\.slot)), [.a])
        XCTAssertEqual(Set(failures.map(\.sessionId)).count, 1)

        let health = try health().filter { $0.slot == .a }
        XCTAssertEqual(health.suffix(2).map(\.reason), [.feedFailure, .autoRetryScheduled])
        XCTAssertEqual(health.last?.transport?.evidence, transport)
        XCTAssertEqual(health.last?.transport?.stage, .mediaRequestRead)
        XCTAssertEqual(health.last?.prepared, true)
    }

    func testARefusedPreparationIsRecordedWithItsFeed() async throws {
        let viewer = viewer()
        viewer.session("Two").refusedCategory = .abemaCachedHttpRefused
        viewer.session("Two").failure = .reason(.httpRejected, httpStatus: 403)
        viewer.tick()
        let failures = try failures()
        XCTAssertEqual(failures.map(\.stage), [.cachedAbemaSourcePrepare, .feedFailure])
        XCTAssertEqual(failures[0].failure.category, .abemaCachedHttpRefused)
        XCTAssertEqual(Set(failures.map(\.slot)), [.b])
        XCTAssertEqual(Set(failures.map(\.sessionId)).count, 1)
    }

    func testANormalEndIsNoFailure() async throws {
        let viewer = viewer()
        viewer.player("One").reading.ended = true
        viewer.tick()
        XCTAssertNil(text(.failures))
        XCTAssertEqual(try health().last { $0.slot == .a }?.reason, .feedFailure)
    }

    func testAnUnconfirmedCloseIsRecorded() async throws {
        let viewer = viewer()
        viewer.player("One").closesCleanly = false
        viewer.session("One").failure = .reason(.playerFailed)
        viewer.tick()
        XCTAssertEqual(try failures().filter { $0.slot == .a }.map(\.stage), [.feedFailure, .feedCleanupUnconfirmed])
    }

    func testHealthIsRecordedWhenMoreThanCountersChanged() async throws {
        let viewer = viewer()
        let start = try health().count
        // The clocks go on and nothing else changes, once progress is known.
        for second in 1...3 {
            for title in ["One", "Two"] { viewer.player(title).reading.sample?.positionMs = Int64(second) * 1_000 }
            viewer.tick(after: 1_000)
        }
        let known = try health()
        XCTAssertEqual(known.last?.health, .clockProgressOnly)
        XCTAssertLessThanOrEqual(known.count - start, 4)
        viewer.tick(after: 1_000)
        XCTAssertEqual(try health().count, known.count)
        // Both clocks stand still.
        for _ in 0..<5 { viewer.tick(after: 1_000) }
        XCTAssertEqual(try health().last?.health, .noClockProgress)
        viewer.model.playOrPause()
        viewer.tick(after: 1_000)
        let held = try XCTUnwrap(try health().last)
        XCTAssertEqual(held.health, .held)
        XCTAssertEqual(held.intent, .userPause)
    }

    func testARetryIsRecorded() async throws {
        let viewer = viewer()
        viewer.session("One").evidence = RequestEvidence(transport: transportErrorRecord(kind: .dns))
        viewer.session("One").failure = .reason(.networkFailed)
        viewer.tick()
        viewer.tick(after: 1_000)
        viewer.session("One").player = FakePlayer()
        viewer.tick()
        viewer.tick()
        let reasons = try health().filter { $0.slot == .a }.map(\.reason)
        for reason in [PlaybackHealthReason.retryRequested, .autoRetryStarted, .feedPrepared, .retryRejoin] {
            XCTAssertTrue(reasons.contains(reason), "\(reason)")
        }
    }

    func testATimingStepThatNeverSettlesIsRecorded() async throws {
        let viewer = viewer()
        for title in ["One", "Two"] {
            viewer.player(title).reading.sample?.positionMs = 20_000
            viewer.player(title).loadsAfterSeeks = true
        }
        XCTAssertEqual(viewer.model.watch.adjust(500), .requested)
        XCTAssertNil(text(.timing))
        for _ in 0..<60 { viewer.tick(after: 1_000) }
        let step = try XCTUnwrap(try timing().first)
        XCTAssertEqual(step.kind, .relative)
        XCTAssertEqual(step.requestedDeltaMs, 500)
        XCTAssertEqual(step.targets.map(\.side), [.a, .b])
        XCTAssertTrue(step.targets.contains { $0.elapsedMs > 0 && $0.ownClockErrorMs != nil })
        XCTAssertEqual(try timing().count, 1)
    }

    /// As on Android, a quality the player does not take is only said.
    func testOnlyADefaultThatCannotBeSavedIsRecorded() async throws {
        let memory = FakeMemory()
        let viewer = FakeViewer(
            a: .twitch(title: "One", replay: true), b: nil, memory: memory, diagnostics: WatchDiagnostics(journals))
        let player = FakePlayer()
        viewer.session("One").player = player
        viewer.tick()
        viewer.model.choose(.quality)
        func field() throws -> ViewerModel.Quality.Field {
            viewer.tick()
            return try XCTUnwrap(viewer.model.quality?.feeds.first?.fields.first)
        }
        player.acceptsQuality = false
        viewer.model.choose(try field().choices[0], for: try field())
        XCTAssertNil(text(.failures))

        await memory.set(QualityDefaults(), fails: true)
        viewer.model.saveQuality(of: try field(), reset: false)
        await eventually { (try? field().enabled) == true }
        let failures = try failures()
        XCTAssertEqual(failures.map(\.stage), [.qualitySettingsSave])
        XCTAssertEqual(failures.map(\.slot), [FailureJournalSlot.none])
        XCTAssertEqual(failures.map(\.failure.category), [.other])
        XCTAssertEqual(failures.map(\.timestampMs), [viewer.epochMs + viewer.nowMs])
    }

    func testATimingStepThatPauseEndsIsNotRecorded() async throws {
        let viewer = viewer()
        for title in ["One", "Two"] {
            viewer.player(title).reading.sample?.positionMs = 20_000
            viewer.player(title).loadsAfterSeeks = true
        }
        XCTAssertEqual(viewer.model.watch.adjust(500), .requested)
        viewer.model.watch.pause()
        viewer.tick(after: 1_000)
        XCTAssertNil(text(.timing))
    }

    func testATimingStepThatSettlesIsNotRecorded() async throws {
        let viewer = viewer()
        for title in ["One", "Two"] { viewer.player(title).reading.sample?.positionMs = 20_000 }
        XCTAssertEqual(viewer.model.watch.adjust(500), .requested)
        for _ in 0..<5 { viewer.tick(after: 1_000) }
        XCTAssertFalse(viewer.model.watch.pairBusy)
        XCTAssertNil(text(.timing))
    }
}
