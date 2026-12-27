import Foundation
import TachiaiCore
@testable import TachiaiHost
import XCTest

/// What goes into the failure journal from outside the feeds. The records are
/// read back as the core reads them, which takes nothing but its own names.
@MainActor
final class FailuresTests: XCTestCase {
    private final class Lines: @unchecked Sendable {
        private let lock = NSLock()
        private var lines: [String] = []
        @Sendable func add(_ line: String) { lock.withLock { lines.append(line) } }
        var all: [String] { lock.withLock { lines } }
    }

    private let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    private let clock = FakeClock()
    private let bridge = FakeRouteBridge()
    private let keys = FakeKeys()
    private let abema = FakeAbema()
    private let lines = Lines()
    private let instances = providerRegistryUncommittedDefault().instances
    private lazy var journals = Journals(directory: directory.appendingPathComponent("diagnostics")) { _ in }
    private lazy var failures = Failures(journals)
    private lazy var records = RecordStore(directory: directory.appendingPathComponent("records"), keys: keys)
    private lazy var routes = ProviderRoutes(
        records: records, owner: RouteEngineOwner(bridge: bridge, idle: .seconds(60)) { _ in }, failures: failures)

    override func tearDown() async throws { try? FileManager.default.removeItem(at: directory) }

    private func written() throws -> [FailureJournalRecord] {
        journals.flush()
        guard let text = try? String(contentsOf: journals.url(.failures), encoding: .utf8) else { return [] }
        XCTAssertFalse(text.contains(canaryToken))
        return try failureJournalDecode(text: text)
    }

    /// The only entry, with its category and that of its cause.
    private func assertOnly(
        _ stage: FailureJournalStage, _ category: FailureJournalCategory, cause: FailureJournalCategory? = nil,
        file: StaticString = #filePath, line: UInt = #line
    ) throws {
        let records = try written()
        XCTAssertEqual(records.map(\.stage), [stage], file: file, line: line)
        XCTAssertEqual(records.map(\.slot), [.none], file: file, line: line)
        XCTAssertEqual(records.map(\.failure.category), [category], file: file, line: line)
        XCTAssertEqual(records.map(\.failure.causes), [cause.map { [$0] } ?? []], file: file, line: line)
    }

    // MARK: ABEMA

    private func guests() -> AbemaGuests {
        AbemaGuests(
            instance: instances[0].id, routes: routes, helper: abema.parts.helper, code: abema, pages: abema, clock: clock.clock,
            log: lines.add)
    }

    private func readSchedule() async {
        let scope = AbemaMetadataScope(
            operation: .fetchSchedule, episodeId: nil, series: nil, slot: nil, search: nil, replay: nil, accountBound: false)
        _ = try? await guests().read(scope) { run in try await run.get(.timetable) { $0.count } }
    }

    func testAGuestsRefusedListIsNotedWithItsHttpStatusInTheLog() async throws {
        await abema.set(.timetable, refused: "HTTP_403")
        await readSchedule()
        try assertOnly(.catalogLoad, .abemaCachedHttpRefused)
        XCTAssertEqual(lines.all.count, 1)
        XCTAssertTrue(lines.all[0].contains("GUEST_SCHEDULE_HTTP_403"), lines.all[0])
    }

    func testAGuestsListThatNeverComesIsNotedAsLate() async throws {
        await abema.hold(.timetable)
        await readSchedule()
        try assertOnly(.catalogLoad, .abemaCachedTimerExpired)
    }

    func testAGuestsListThatWasReadIsNoFailure() async throws {
        await abema.set(.timetable, "{}")
        await readSchedule()
        XCTAssertEqual(try written(), [])
        XCTAssertEqual(lines.all, [])
    }

    private func channels(_ answer: AbemaPublicAnswer? = nil) async {
        if let answer { await abema.set(channels: answer) } else { await abema.fail(.all) }
        let channels = AbemaChannels(instance: instances[0].id, routes: routes, connection: abema, wallMs: clock.clock.wallMs)
        _ = try? await channels.read()
    }

    func testAnUnreachedChannelListIsNotedWithItsTransport() async throws {
        await channels()
        try assertOnly(
            .catalogLoad, .abemaChannelNetworkFailed,
            cause: failureJournalTransportCategory(transport: transportErrorRecord(kind: .connect)))
    }

    /// As on Android, an answer with another status is no failure of the read.
    func testOnlyAnUnreadableChannelListIsNoted() async throws {
        await channels(AbemaPublicAnswer(status: 503))
        XCTAssertEqual(try written(), [])
        await channels(AbemaPublicAnswer(status: 200, contentType: "text/html", body: Data("{}".utf8)))
        try assertOnly(.catalogLoad, .abemaChannelInvalidResponse)
    }

    // MARK: Twitch

    private func account(_ server: FakeAccountServer) async -> TwitchAccountModel {
        let accounts = TwitchAccounts(records: records, exchange: server, clock: clock.clock)
        await accounts.setForeground(true)
        let model = TwitchAccountModel(instance: instances[1].id, accounts: accounts, failures: failures)
        model.log = { _ in }
        model.enter()
        await eventually { !model.busy }
        return model
    }

    func testASignInTwitchDoesNotAnswerIsNoted() async throws {
        let server = FakeAccountServer()
        let model = await account(server)
        XCTAssertEqual(try written(), [])
        await server.next(.device, .unreached)
        model.connect()
        await eventually { !model.busy }
        let records = try written()
        XCTAssertEqual(records.map(\.stage), [.catalogAuthRequest])
        XCTAssertTrue("\(records[0].failure.category)".hasPrefix("twitchCatalogNetwork"), "\(records[0].failure.category)")
    }

    func testACancelledSignInIsNoFailure() async throws {
        let server = FakeAccountServer(pending: Array(repeating: "authorization_pending", count: 1_000))
        let model = await account(server)
        await server.next(.device, .heldBefore)
        model.connect()
        await eventually { await server.holds == 1 }
        model.cancel()
        await eventually { !model.busy }
        XCTAssertEqual(try written(), [])
    }

    func testAnUnansweredTwitchListIsNoted() async throws {
        let accounts = TwitchAccounts(records: records, exchange: FakeAccountServer(), clock: clock.clock)
        await accounts.setForeground(true)
        _ = await accounts.account(instances[1].id).connect { _ in }
        let dns = transportErrorRecord(kind: .dns)
        for step in [FakeTwitch.Step.answer(503, ""), .answer(503, ""), .failed(dns)] {
            let catalog = TwitchCatalog(
                instance: instances[1].id, accounts: accounts, exchange: FakeTwitch([step, step]), failures: failures,
                wallMs: clock.clock.wallMs)
            _ = try? await catalog.live(["1"])
        }
        try assertOnly(.catalogLoad, .twitchCatalogNetworkDns, cause: failureJournalTransportCategory(transport: dns))
    }

    // MARK: Routes and settings

    func testARouteThatDoesNotStartIsNoted() async throws {
        let saved = try await SavedRoutes(records: records).add("Home", SavedRoutes.admit(Data(TestRoute.wireGuard().utf8)))
        var registry = providerRegistryUncommittedDefault()
        registry.instances[0].routes = [.saved(route: try XCTUnwrap(saved.last?.id), nameSnapshot: "Home")]
        try await records.write(providerRegistryToJson(registry: registry), to: .providerRegistry)
        bridge.fail(["start"])
        await channels(AbemaPublicAnswer(status: 200))
        try assertOnly(.routeCreate, .io)
    }

    /// Retry in a page's lists looks for a route again and notes why none works,
    /// as when the page opened.
    func testASearchForARouteIsNotedLikeThePagesFirst() async throws {
        try await records.write(
            providerRegistryToJson(registry: providerRegistryUncommittedDefault()), to: .providerRegistry)
        await abema.fail(.all)
        let page = ProviderPages(
            accounts: TwitchAccounts(records: records, exchange: FakeAccountServer(), clock: clock.clock), records: records,
            routes: routes, api: { _ in FakeTwitch([]) }, abema: abema.parts, clock: clock.clock
        ).page(instances[0].id, .abema)
        await page.enter()
        let streams = try XCTUnwrap(page.streams)
        await eventually { streams.canRetry }
        XCTAssertEqual(try written().map(\.count), [1])
        streams.retry()
        await eventually { streams.canRetry }
        // The journal counts the same failure again on its entry.
        XCTAssertEqual(try written().map(\.failure.category), [.abemaChannelNetworkFailed])
        XCTAssertEqual(try written().map(\.count), [2])

        let saved = directory.appendingPathComponent("records")
        for file in try FileManager.default.contentsOfDirectory(at: saved, includingPropertiesForKeys: nil) {
            try Data("unreadable".utf8).write(to: file)
        }
        streams.retry()
        await eventually { streams.canRetry }
        page.closed()
        let records = try written()
        XCTAssertEqual(records.map(\.stage), [.catalogLoad, .configuredSourcesRead])
        XCTAssertEqual(Set(records.map(\.sessionId)).count, 1)
    }

    func testSettingsThatCannotBeReadAreNoted() async throws {
        try await records.write(
            providerRegistryToJson(registry: providerRegistryUncommittedDefault()), to: .providerRegistry)
        // Each launch finds its keys again.
        records = RecordStore(directory: directory.appendingPathComponent("records"), keys: keys)
        keys.refuse(.keyUnavailable(status: -25308))
        let pages = ProviderPages(
            accounts: TwitchAccounts(records: records, exchange: FakeAccountServer(), clock: clock.clock), records: records,
            routes: routes, api: FakeTwitch([]), clock: clock.clock)
        await pages.picker.refresh()
        let page = pages.page(instances[1].id, .twitch)
        await page.enter()
        page.closed()
        let records = try written()
        XCTAssertEqual(records.map(\.stage), [.providerSetupRead, .configuredSourcesRead])
        XCTAssertEqual(records.map(\.failure.category), [.security, .security])
        // Each page's failures are tied together, and to no other page's.
        XCTAssertEqual(Set(records.map(\.sessionId)).count, 2)
    }
}
