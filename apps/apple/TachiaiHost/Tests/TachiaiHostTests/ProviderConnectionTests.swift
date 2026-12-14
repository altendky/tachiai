import Foundation
import TachiaiCore
@testable import TachiaiHost
import XCTest

/// The Connection section of a provider's page: choosing its routes, and what
/// the page and its account then use. No request reaches Twitch.
@MainActor
final class ProviderConnectionTests: XCTestCase {
    private let keys = FakeKeys()
    private let clock = FakeClock()
    private let bridge = FakeRouteBridge()
    private let server = FakeAccountServer()
    private let sent = Sent()
    private let twitch = providerRegistryUncommittedDefault().instances[1]
    private var directory: URL!
    private var records: RecordStore!
    private var page: ProviderPage!

    /// How many requests were sent on a saved route, and without one.
    private final class Sent: @unchecked Sendable {
        private let lock = NSLock()
        private var routed = 0
        private var direct = 0
        func add(_ path: RoutePath) { lock.withLock { if path.route == nil { direct += 1 } else { routed += 1 } } }
        func take() -> (routed: Int, direct: Int) {
            lock.withLock {
                defer { (routed, direct) = (0, 0) }
                return (routed, direct)
            }
        }
    }

    override func setUp() async throws {
        directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        records = RecordStore(directory: directory, keys: keys)
    }

    override func tearDown() async throws {
        page?.closed()
        try access(0o755)
        try? FileManager.default.removeItem(at: directory)
    }

    private func access(_ mode: Int) throws {
        guard FileManager.default.fileExists(atPath: directory.path) else { return }
        try FileManager.default.setAttributes([.posixPermissions: mode], ofItemAtPath: directory.path)
    }

    private func save(_ configuration: String, as name: String) async throws -> RouteRef {
        let saved = try await SavedRoutes(records: records).add(name, SavedRoutes.admit(Data(configuration.utf8)))
        return .saved(route: try XCTUnwrap(saved.last?.id), nameSnapshot: name)
    }

    private func choose(_ chosen: [RouteRef]) async throws {
        _ = try await records.changeProviders { [twitch] in
            (try providerRegistrySetRoutes(registry: $0, id: twitch.id, routes: chosen), ())
        }
    }

    private func saved() async throws -> [RouteRef] {
        try await records.providers().instances.first { $0.id == twitch.id }?.routes ?? []
    }

    private func open() async {
        let routes = ProviderRoutes.test(records, bridge)
        let api = FakeTwitch([], paths: FakeTwitch.lists)
        let exchange: @Sendable (String) -> RoutedTwitch = { [server, sent] in
            RoutedTwitch(
                $0, routes: routes,
                api: { request, path async throws(TwitchUnanswered) in
                    sent.add(path)
                    return try await api.send(request)
                },
                account: { request, path async throws(TwitchUnanswered) in
                    sent.add(path)
                    return try await server.send(request)
                })
        }
        let accounts = TwitchAccounts(records: records, exchange: exchange, clock: clock.clock)
        await accounts.setForeground(true)
        page = ProviderPages(accounts: accounts, records: records, routes: routes, api: exchange, clock: clock.clock)
            .page(twitch.id, .twitch)
        await page.enter()
        await settle()
    }

    private func settle(file: StaticString = #filePath, line: UInt = #line) async {
        await eventually(
            { !page.saving && !page.account!.busy && page.streams.map { $0.actions && !$0.saving } ?? false }, file: file, line: line)
    }

    private func connect() async {
        page.connect()
        await settle()
        XCTAssertEqual(page.account!.status, twitchAccountStatusText(status: .connected).render())
    }

    private var titles: [String] { page.connection.rows.map(\.title) }

    // MARK: Its routes

    func testRoutesAreAddedReorderedAndRemoved() async throws {
        _ = try await save(TestRoute.socks5, as: "Tokyo")
        let osaka = try await save(TestRoute.http, as: "Osaka")
        await open()
        XCTAssertEqual(titles, ["System network"])
        XCTAssertEqual(page.connection.choices.map(\.title), ["Tokyo", "Osaka"])
        XCTAssertEqual(page.connection.addLabel, "Add Twitch route")

        for choice in page.connection.choices { page.connection.add(choice.id) }
        XCTAssertEqual(titles, ["System network", "Tokyo", "Osaka"])
        XCTAssertTrue(page.connection.saving)
        XCTAssertNil(page.streams)
        await settle()
        XCTAssertEqual(page.connection.choices, [])
        var order = try await saved()
        XCTAssertEqual(order.count, 3)

        page.connection.move(page.connection.rows[2].id, by: -2)
        page.connection.remove("system")
        await settle()
        XCTAssertEqual(titles, ["Osaka", "Tokyo"])
        order = try await saved()
        XCTAssertEqual(order.first, osaka)
        XCTAssertEqual(page.connectionStatus, "Using Osaka · sign-in")
    }

    func testAProviderWithoutARouteAsksForOne() async throws {
        await open()
        page.connection.remove("system")
        await eventually { !page.saving && page.message == settingsText(line: .chooseRouteToUse).render() }
        XCTAssertEqual(page.connectionStatus, settingsText(line: .chooseRoute).render())
        XCTAssertNil(page.streams)
        XCTAssertFalse(page.accountRead)
        _ = sent.take()
        page.connection.add("system")
        await settle()
        XCTAssertEqual(page.connectionStatus, "Using System network · sign-in")
    }

    func testARouteThatWasDeletedIsNamedAndNotUsed() async throws {
        let tokyo = try await save(TestRoute.socks5, as: "Tokyo")
        try await choose([tokyo, .system])
        guard case .saved(let id, _) = tokyo else { return XCTFail() }
        _ = try await SavedRoutes(records: records).remove(id)
        await open()
        XCTAssertEqual(titles, ["Tokyo", "System network"])
        XCTAssertEqual(page.connection.rows.map(\.missing), [true, false])
        XCTAssertEqual(page.connectionStatus, "Using System network · sign-in")
        XCTAssertEqual(bridge.take(), [])
    }

    func testAChangeThatCannotBeSavedIsAskedAbout() async throws {
        _ = try await save(TestRoute.socks5, as: "Tokyo")
        await open()
        try access(0o555)
        page.connection.add(page.connection.choices[0].id)
        await settle()
        XCTAssertTrue(page.unsaved)
        XCTAssertTrue(page.holds)
        XCTAssertEqual(titles, ["System network"])
        let stays = await page.close()
        XCTAssertFalse(stays)

        try access(0o755)
        page.retryUnsaved()
        await settle()
        XCTAssertFalse(page.unsaved)
        XCTAssertEqual(titles, ["System network", "Tokyo"])
        let closes = await page.close()
        XCTAssertTrue(closes)
    }

    // MARK: What the page uses

    func testThePageUsesTheFirstRouteThatWorks() async throws {
        try await choose([.system])
        await open()
        await connect()
        page.closed()
        try await choose([try await save(TestRoute.wireGuard(), as: "Tokyo"), try await save(TestRoute.socks5, as: "Osaka")])
        bridge.fail(["start"])
        _ = sent.take()
        await open()
        XCTAssertEqual(page.connectionStatus, "Using Osaka")
        XCTAssertEqual(page.account!.status, twitchAccountStatusText(status: .connected).render())
        XCTAssertEqual(bridge.take().filter { $0.hasPrefix("start") }.count, 1)
        let used = sent.take()
        XCTAssertGreaterThan(used.routed, 0)
        XCTAssertEqual(used.direct, 0)
    }

    /// Retry in the lists then looks for a route again.
    func testNothingIsSentWhenNoRouteWorks() async throws {
        await open()
        await connect()
        page.closed()
        try await choose([try await save(TestRoute.wireGuard(), as: "Tokyo")])
        bridge.fail(["start"])
        _ = sent.take()
        await open()
        XCTAssertEqual(page.connectionStatus, "All configured routes failed")
        XCTAssertEqual(page.streams?.session.capabilities?.lookup, .notVerified)
        let notice = page.streams?.notice
        XCTAssertNotNil(notice)
        XCTAssertEqual(page.streams?.retryLabel, settingsText(line: .retryCatalog).render())
        page.streams?.retry()
        await settle()
        XCTAssertEqual(page.streams?.notice, notice)
        let used = sent.take()
        XCTAssertEqual(used.routed + used.direct, 0)

        bridge.fail([])
        page.streams?.retry()
        await settle()
        XCTAssertEqual(page.connectionStatus, "Using Tokyo")
        XCTAssertEqual(page.streams?.session.capabilities?.lookup, .available)
        XCTAssertEqual(page.streams?.session.tab, twitchCatalogLabels().initialCollection)
        XCTAssertNil(page.streams?.retryLabel)
        XCTAssertEqual(page.account!.status, twitchAccountStatusText(status: .connected).render())
        XCTAssertEqual(sent.take().direct, 0)
    }

    /// An action goes on where the page was, without trying the others again.
    func testAnActionKeepsTheRoute() async throws {
        await open()
        await connect()
        page.closed()
        try await choose([try await save(TestRoute.wireGuard(), as: "Tokyo"), try await save(TestRoute.socks5, as: "Osaka")])
        bridge.fail(["start"])
        await open()
        _ = (bridge.take(), sent.take())
        page.validate()
        await settle()
        XCTAssertEqual(page.connectionStatus, "Using Osaka")
        XCTAssertEqual(bridge.take().filter { $0.hasPrefix("start") }, [])
        await connect()
        XCTAssertEqual(page.connectionStatus, "Using Osaka")
        XCTAssertEqual(bridge.take().filter { $0.hasPrefix("start") }, [])
        XCTAssertEqual(sent.take().direct, 0)
    }

    /// A sign-in on the old route ends with it.
    func testChangingTheRouteEndsASignIn() async throws {
        _ = try await save(TestRoute.socks5, as: "Tokyo")
        await open()
        await server.next(.token, .heldBefore)
        page.connect()
        await eventually { page.account!.activation != nil }
        page.connection.add(page.connection.choices[0].id)
        XCTAssertNil(page.account!.activation)
        await settle()
        XCTAssertEqual(titles, ["System network", "Tokyo"])
        XCTAssertFalse(page.account!.saved)
        XCTAssertTrue(page.accountEnabled)
    }
}
