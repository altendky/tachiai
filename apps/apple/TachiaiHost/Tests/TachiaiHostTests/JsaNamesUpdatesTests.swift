import Foundation
import TachiaiCore
@testable import TachiaiHost
import XCTest

/// Checking for a new JSA names list while the app is in front (#1796), as
/// Android's `JsaNamesUpdatesTest`. Answers are synthetic, in the real
/// answers' shape, with ids and a basho no shipped list has.
final class JsaNamesUpdatesTests: XCTestCase {
    private static let basho: Int64 = 100_001
    private static let requests = jsaBanzukeRequests()
    private static let limits = jsaNamesUpdateLimits()
    private static let stored = [
        GlossaryList(
            edition: 100_000,
            entries: [GlossaryListEntry(id: 900_001, source: "甲山", reading: "こうやま", english: "Koyama")])
    ]

    private static func banzuke(_ rikishi: (Int64, String)...) -> String {
        let table = rikishi.map { #"{"banzuke_id":1,"rikishi_id":\#($0.0),"shikona":"\#($0.1)"}"# }
        return #"{"basho_id":\#(basho),"BanzukeTable":[\#(table.joined(separator: ","))]}"#
    }

    private static func profile(_ shikona: String, _ reading: String) -> String {
        #"<html><body><span class="fntXL">\#(shikona) 太郎</span><br>(\#(reading) たろう)</body></html>"#
    }

    /// Every division but the first lists a rikishi the stored list knows,
    /// as the JSA's are never empty.
    private static func divisions(_ first: String) -> [String: JsaNamesAnswer] {
        var answers: [String: JsaNamesAnswer] = [:]
        for (index, request) in requests.enumerated() {
            answers[request.url] = .text(text: index == 0 ? first : banzuke((900_001, "Koyama")))
        }
        return answers
    }

    private struct Asked {
        let url: String
        let form: String?
        let atMs: Int64
    }

    /// The answers by URL; one without an answer is refused. It notes each
    /// request and the fake clock's time then.
    private final class Server: @unchecked Sendable {
        private let lock = NSLock()
        private let answers: [String: JsaNamesAnswer]
        private var log: [Asked] = []
        let clock = FakeClock()

        init(_ answers: [String: JsaNamesAnswer]) { self.answers = answers }

        var asked: [Asked] { lock.withLock { log } }

        var fetch: JsaNamesFetch {
            { url, form, maxBytes in
                XCTAssertEqual(maxBytes, 1 << 20)
                return self.lock.withLock {
                    self.log.append(Asked(url: url, form: form, atMs: self.clock.nowMs))
                    return self.answers[url] ?? .refused
                }
            }
        }
    }

    private func check(_ server: Server, active: @escaping @Sendable () -> Bool = { true }) async -> JsaNamesCheckOutcome {
        await jsaNamesCheck(Self.stored, fetch: server.fetch, clock: server.clock.clock, active: active)
    }

    // MARK: A check

    func testANewRikishiIsReadFromItsProfileOneRequestAtATime() async {
        var answers = Self.divisions(Self.banzuke((900_001, "Koyama"), (900_002, "Otsuyama")))
        answers[jsaProfileUrl(rikishiId: 900_002)] = .text(text: Self.profile("乙山", "おつやま"))
        let server = Server(answers)
        let outcome = await check(server)
        XCTAssertEqual(outcome.result, .complete)
        XCTAssertEqual(outcome.requests, 7)
        // The banzuke's six divisions in order as forms, then only the unknown rikishi's profile.
        XCTAssertEqual(server.asked.map(\.url), Self.requests.map(\.url) + [jsaProfileUrl(rikishiId: 900_002)])
        XCTAssertEqual(server.asked.map(\.form), Self.requests.map { Optional($0.form) } + [nil])
        for (earlier, later) in zip(server.asked, server.asked.dropFirst()) {
            XCTAssertGreaterThanOrEqual(later.atMs - earlier.atMs, Self.limits.requestIntervalMs)
        }
        let lists = outcome.update?.lists ?? []
        XCTAssertEqual(lists.map(\.edition), [Self.basho, 100_000])
        XCTAssertEqual(
            lists.first?.entries,
            [
                GlossaryListEntry(id: 900_001, source: "甲山", reading: "こうやま", english: "Koyama"),
                GlossaryListEntry(id: 900_002, source: "乙山", reading: "おつやま", english: "Otsuyama"),
            ])
    }

    func testARefusedDivisionEndsTheCheckWithoutAList() async {
        var answers = Self.divisions(Self.banzuke((900_001, "Koyama")))
        answers[Self.requests[2].url] = .refused
        let server = Server(answers)
        let outcome = await check(server)
        XCTAssertEqual(outcome.result, .failed)
        XCTAssertNil(outcome.update)
        XCTAssertEqual(server.asked.count, 3)
    }

    func testANetworkFailureStopsReadingProfilesAndKeepsWhatWasRead() async {
        var answers = Self.divisions(
            Self.banzuke((900_002, "Otsuyama"), (900_003, "Heiyama"), (900_004, "Teiyama")))
        answers[jsaProfileUrl(rikishiId: 900_002)] = .text(text: Self.profile("乙山", "おつやま"))
        answers[jsaProfileUrl(rikishiId: 900_003)] = .unreached
        let server = Server(answers)
        let outcome = await check(server)
        XCTAssertEqual(outcome.result, .failed)
        XCTAssertEqual(server.asked.count, 8)
        XCTAssertEqual(outcome.update?.lists.first?.entries.map(\.id), [900_001, 900_002])
    }

    func testARefusedProfileIsSkipped() async {
        var answers = Self.divisions(Self.banzuke((900_002, "Otsuyama"), (900_003, "Heiyama")))
        answers[jsaProfileUrl(rikishiId: 900_003)] = .text(text: Self.profile("丙山", "へいやま"))
        let server = Server(answers)
        let outcome = await check(server)
        XCTAssertEqual(outcome.result, .incomplete)
        XCTAssertEqual(server.asked.count, 8)
        XCTAssertEqual(outcome.update?.lists.first?.entries.map(\.id), [900_001, 900_003])
    }

    func testAStoppedCheckMakesNoFurtherRequest() async {
        let server = Server(Self.divisions(Self.banzuke((900_002, "Otsuyama"))))
        let outcome = await check(server) { server.asked.count < 2 }
        XCTAssertEqual(outcome.result, .stopped)
        XCTAssertNil(outcome.update)
        XCTAssertEqual(outcome.requests, 2)
        XCTAssertEqual(server.asked.count, 2)
    }

    func testACancelledCheckMakesNoRequest() async {
        let server = Server(Self.divisions(Self.banzuke((900_002, "Otsuyama"))))
        // The task captures no metatype: Swift's region checker cannot check one.
        let lists = Self.stored
        let fetch = server.fetch
        let clock = server.clock.clock
        let check = Task { await checkOnceCancelled(lists, fetch: fetch, clock: clock) }
        check.cancel()
        let outcome = await check.value
        XCTAssertEqual(outcome.result, .stopped)
        XCTAssertEqual(outcome.requests, 0)
        XCTAssertEqual(server.asked.count, 0)
    }

    // MARK: Storage

    private let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)

    override func tearDown() async throws { try? FileManager.default.removeItem(at: directory) }

    func testTheStoreIsWrittenAndReadAsTheCoreKeepsIt() throws {
        let storage = JsaNamesStorage(directory: directory)
        XCTAssertEqual(storage.read(), JsaNamesStorage.empty)
        let newer = GlossaryList(
            edition: Self.basho,
            entries: [GlossaryListEntry(id: 900_002, source: "乙山", reading: "おつやま", english: "Otsuyama")])
        let store = JsaNamesStore(check: JsaNamesCheck(checkedAtEpochMs: 1_800_000_000_000, failures: 2), lists: [newer])
        try storage.write(store)
        XCTAssertEqual(storage.read(), store)
        XCTAssertEqual(try String(contentsOf: storage.file, encoding: .utf8), jsaNamesStoreEncode(store: store))
        XCTAssertFalse(FileManager.default.fileExists(atPath: storage.file.appendingPathExtension("new").path))
        let excluded = try URL(fileURLWithPath: directory.path).resourceValues(forKeys: [.isExcludedFromBackupKey])
        XCTAssertEqual(excluded.isExcludedFromBackup, true)
    }

    func testAnUnreadableOrOversizedStoreIsNothing() throws {
        let storage = JsaNamesStorage(directory: directory)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        try Data("not a store".utf8).write(to: storage.file)
        XCTAssertEqual(storage.read(), JsaNamesStorage.empty)
        let valid = jsaNamesStoreEncode(store: JsaNamesStorage.empty)
        try Data((valid + String(repeating: " ", count: Int(Self.limits.storeMaxBytes))).utf8).write(to: storage.file)
        XCTAssertEqual(storage.read(), JsaNamesStorage.empty)
    }

    func testOnlyOneCheckHoldsTheLock() async throws {
        let storage = JsaNamesStorage(directory: directory)
        let inner = try await storage.checking { try await storage.checking { 1 } }
        XCTAssertEqual(inner, .some(nil))
        let again = try await storage.checking { 2 }
        XCTAssertEqual(again, 2)
    }

    // MARK: Steps

    private final class Lines: @unchecked Sendable {
        private let lock = NSLock()
        private var lines: [String] = []
        func add(_ line: String) { lock.withLock { lines.append(line) } }
        var all: [String] { lock.withLock { lines } }
    }

    private func makeWorker(_ server: Server, glossary: SumoGlossary, lines: Lines) -> JsaNamesWorker {
        JsaNamesWorker(
            storage: JsaNamesStorage(directory: directory), fetch: server.fetch, clock: server.clock.clock,
            glossary: glossary, log: { lines.add($0) })
    }

    func testADueCheckIsStoredUsedAndLoggedThenWaitsADay() async throws {
        var answers = Self.divisions(Self.banzuke((900_001, "Koyama"), (900_002, "Otsuyama")))
        answers[jsaProfileUrl(rikishiId: 900_002)] = .text(text: Self.profile("乙山", "おつやま"))
        let server = Server(answers)
        let glossary = SumoGlossary()
        let shipped = glossary.current
        let lines = Lines()
        let worker = makeWorker(server, glossary: glossary, lines: lines)
        try worker.storage.write(JsaNamesStore(check: JsaNamesStorage.empty.check, lists: Self.stored))

        let delay = await worker.step()
        XCTAssertEqual(delay, Self.limits.checkIntervalMs)
        XCTAssertEqual(server.asked.count, 7)
        let stored = worker.storage.read()
        XCTAssertEqual(stored.check, JsaNamesCheck(checkedAtEpochMs: server.clock.clock.wallMs(), failures: 0))
        XCTAssertEqual(stored.lists.map(\.edition), [Self.basho, 100_000])
        // Only the result, the number of requests and the time.
        XCTAssertEqual(lines.all, [jsaNamesCheckLine(result: .complete, requests: 7, elapsedMs: 9_000)])
        XCTAssertEqual(lines.all, ["TachiaiFrameText NAMES_UPDATE result=COMPLETE count=7 elapsedMs=9000"])
        // The new names apply at once, to provider text as to anything else using the glossary.
        XCTAssertFalse(glossary.current === shipped)
        guard case .literal(let text) = providerTextGlossary(
            glossary: glossary.current, text: "乙山", names: ["大相撲"], romanize: true)
        else { return XCTFail("not replaced") }
        XCTAssertEqual(text, "Otsuyama")

        // A later step only waits for the rest of the day.
        server.clock.advance(60_000)
        let later = await worker.step()
        XCTAssertEqual(later, Self.limits.checkIntervalMs - 60_000)
        XCTAssertEqual(server.asked.count, 7)
    }

    func testAFailedCheckBacksOff() async throws {
        let server = Server([:])
        let lines = Lines()
        let worker = makeWorker(server, glossary: SumoGlossary(), lines: lines)
        let delay = await worker.step()
        XCTAssertEqual(delay, Self.limits.retryFirstMs)
        XCTAssertEqual(server.asked.count, 1)
        XCTAssertEqual(worker.storage.read().check.failures, 1)
        XCTAssertEqual(worker.storage.read().lists, [])
        XCTAssertEqual(lines.all, ["TachiaiFrameText NAMES_UPDATE result=FAILED count=1 elapsedMs=0"])
    }

    func testACheckAlreadyRunningIsLeftToFinish() async throws {
        let server = Server([:])
        let lines = Lines()
        let worker = makeWorker(server, glossary: SumoGlossary(), lines: lines)
        let delay = try await worker.storage.checking { await worker.step() }
        XCTAssertEqual(delay, Self.limits.retryFirstMs)
        XCTAssertEqual(server.asked.count, 0)
        XCTAssertEqual(lines.all, [])
    }

    func testAStoreThatCannotBeWrittenIsAnError() async throws {
        let server = Server([:])
        let lines = Lines()
        // A file where the directory should be.
        try Data().write(to: directory)
        let worker = makeWorker(server, glossary: SumoGlossary(), lines: lines)
        let delay = await worker.step()
        XCTAssertEqual(delay, Self.limits.retryFirstMs)
        XCTAssertEqual(lines.all, [jsaNamesErrorLine()])
        XCTAssertEqual(lines.all, ["TachiaiFrameText NAMES_UPDATE result=ERROR"])
    }

    func testTheGlossaryChangesOnlyWithTheStoredLists() {
        let glossary = SumoGlossary()
        let shipped = glossary.current
        XCTAssertTrue(glossary.current === shipped)
        glossary.use([])
        XCTAssertTrue(glossary.current === shipped)
        glossary.use(Self.stored)
        let stored = glossary.current
        XCTAssertFalse(stored === shipped)
        glossary.use(Self.stored)
        XCTAssertTrue(glossary.current === stored)
        glossary.use([])
        XCTAssertTrue(glossary.current === shipped)
    }
}

/// A check with the default `active`, once its task is cancelled.
private func checkOnceCancelled(
    _ lists: [GlossaryList], fetch: @escaping JsaNamesFetch, clock: AccountClock
) async -> JsaNamesCheckOutcome {
    // Ends at once when cancelled, whether before or after it began.
    try? await Task.sleep(for: .seconds(600))
    return await jsaNamesCheck(lists, fetch: fetch, clock: clock)
}
