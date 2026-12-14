import Foundation
import TachiaiCore
@testable import TachiaiHost
import XCTest

/// Which route a provider's requests use, and that they use no other.
@MainActor
final class ProviderRoutesTests: XCTestCase {
    private let bridge = FakeRouteBridge()
    private let sent = Sent()
    private let prepared = Sent()
    private let instance = providerReservedInstanceId(service: .twitch)!
    private var directory: URL!
    private var records: RecordStore!
    private var routes: ProviderRoutes!

    /// The paths requests were sent on: nil for the device's own connection.
    private final class Sent: @unchecked Sendable {
        private let lock = NSLock()
        private var paths: [RoutePath] = []
        private var during: (@Sendable () async -> Void)?
        func whileSending(_ action: @escaping @Sendable () async -> Void) { lock.withLock { during = action } }
        func add(_ path: RoutePath) async {
            let action = lock.withLock {
                paths.append(path)
                return during
            }
            await action?()
        }
        func take() -> [RoutePath] {
            lock.withLock {
                defer { paths = [] }
                return paths
            }
        }
    }

    override func setUp() async throws {
        directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        records = RecordStore(directory: directory, keys: FakeKeys())
        routes = ProviderRoutes(records: records, owner: RouteEngineOwner(bridge: bridge, idle: .seconds(60)) { _ in })
    }

    override func tearDown() async throws { try? FileManager.default.removeItem(at: directory) }

    private var twitch: RoutedTwitch {
        RoutedTwitch(
            instance, routes: routes,
            api: { [sent] _, path async throws(TwitchUnanswered) in
                await sent.add(path)
                return TwitchAnswer(status: 200, body: nil)
            },
            account: { [sent] _, path async throws(TwitchUnanswered) in
                await sent.add(path)
                return TwitchAnswer(status: 200, body: nil)
            })
    }

    private func save(_ configuration: String, as name: String) async throws -> String {
        let saved = try await SavedRoutes(records: records).add(name, SavedRoutes.admit(Data(configuration.utf8)))
        return try XCTUnwrap(saved.last?.id)
    }

    private func choose(_ chosen: [RouteRef]) async throws { try await Self.choose(chosen, instance, records) }

    private nonisolated static func choose(_ chosen: [RouteRef], _ instance: String, _ records: RecordStore) async throws {
        try await records.update(.providerRegistry) { stored in
            let registry = try stored.get().map { try providerRegistryFromJson(json: $0) } ?? providerRegistryUncommittedDefault()
            return (try providerRegistryToJson(registry: providerRegistrySetRoutes(registry: registry, id: instance, routes: chosen)), ())
        }
    }

    /// Nil when it was answered.
    private func refusal() async -> TwitchUnanswered? {
        do {
            _ = try await twitch.send(.device)
            return nil
        } catch { return error }
    }

    func testTheSystemNetworkIsOneOfTheRoutes() async throws {
        let first = await refusal()
        XCTAssertNil(first)
        XCTAssertEqual(sent.take().map { $0.route == nil }, [true])
        XCTAssertEqual(bridge.take(), [])
    }

    func testARequestGoesThroughTheChosenRouteAndClosesIt() async throws {
        for (configuration, kind) in [(TestRoute.socks5, "socks5"), (TestRoute.http, "http")] {
            try await choose([.saved(route: try await save(configuration, as: kind), nameSnapshot: nil)])
            let refused = await refusal()
            XCTAssertNil(refused)
            XCTAssertEqual(sent.take().map { $0.route == nil }, [false])
            XCTAssertEqual(bridge.take(), ["listen \(kind)", "close \(kind)"])
        }
    }

    func testNothingIsSentWhenTheRouteDoesNotStart() async throws {
        try await choose([.saved(route: try await save(TestRoute.wireGuard(), as: "Tokyo"), nameSnapshot: nil), .system])
        bridge.fail(["start"])
        let refused = await refusal()
        XCTAssertEqual(refused?.unreached, true)
        XCTAssertTrue(sent.take().isEmpty)
    }

    /// A later route, the System network too, never stands in for it.
    func testNothingIsSentWhenTheRouteWasDeletedOrNoneIsChosen() async throws {
        let id = try await save(TestRoute.socks5, as: "Tokyo")
        try await choose([.saved(route: id, nameSnapshot: "Tokyo"), .system])
        _ = try await SavedRoutes(records: records).remove(id)
        var refused = await refusal()
        XCTAssertEqual(refused?.unreached, false)
        try await choose([])
        refused = await refusal()
        XCTAssertEqual(refused?.unreached, false)
        XCTAssertTrue(sent.take().isEmpty)
        XCTAssertEqual(bridge.take(), [])
    }

    func testNothingIsSentWhenTheSettingsCannotBeRead() async throws {
        try await choose([.saved(route: try await save(TestRoute.socks5, as: "Tokyo"), nameSnapshot: nil)])
        try await records.write(Data("not an inventory".utf8), to: .routeInventory)
        var refused = await refusal()
        XCTAssertNotNil(refused)
        try await choose([.system])
        refused = await refusal()
        XCTAssertNil(refused, "a provider on the System network needs no saved route")
        try await records.write(Data("not a registry".utf8), to: .providerRegistry)
        refused = await refusal()
        XCTAssertNotNil(refused)
        XCTAssertEqual(sent.take().count, 1)
    }

    func testAnAnswerReadWhileTheRouteChangedIsDropped() async throws {
        try await choose([.saved(route: try await save(TestRoute.socks5, as: "Tokyo"), nameSnapshot: nil)])
        sent.whileSending { [instance, records] in try? await Self.choose([.system], instance, records!) }
        let refused = await refusal()
        XCTAssertNotNil(refused)
        XCTAssertEqual(sent.take().map { $0.route == nil }, [false])
        XCTAssertEqual(bridge.take(), ["listen socks5", "close socks5"])
    }

    func testAClaimOutlastsARenameButNoChangeOfRoutes() async throws {
        let id = try await save(TestRoute.socks5, as: "Tokyo")
        try await choose([.saved(route: id, nameSnapshot: "Tokyo")])
        let claim = await routes.claim(instance)
        let first = await claim.check()
        XCTAssertEqual(first?.choice, .saved(routeId: id))
        try await choose([.saved(route: id, nameSnapshot: "Osaka")])
        let renamed = await claim.check()
        XCTAssertEqual(renamed?.proof, first?.proof)
        try await choose([.system])
        let changed = await claim.check()
        XCTAssertNil(changed)
        try await choose([.saved(route: id, nameSnapshot: "Tokyo")])
        let restored = await claim.check()
        XCTAssertNil(restored, "a claim that refused stays refused")
    }

    func testAnotherServicesInstanceHasItsOwnRoutes() async throws {
        let abema = try XCTUnwrap(providerReservedInstanceId(service: .abema))
        let id = try await save(TestRoute.socks5, as: "Tokyo")
        try await Self.choose([.saved(route: id, nameSnapshot: nil)], abema, records)
        let used = await routes.claim(abema).check()
        XCTAssertEqual(used?.choice, .saved(routeId: id))
        let other = await routes.claim(instance).check()
        XCTAssertNotEqual(other?.choice, .saved(routeId: id))
    }

    // MARK: Playback

    private func play(_ served: @escaping @Sendable () async -> Void = {}) async -> Result<FeedMedia, FeedRefusal> {
        do throws(FeedRefusal) {
            return .success(
                try await routes.playback(
                    instance, service: .twitch,
                    prepare: { [prepared] path async throws(FeedRefusal) in
                        await prepared.add(path)
                        await served()
                        return FeedMedia(address: URL(string: "https://media.invalid/")!, kind: .live)
                    },
                    serve: { [sent] media, path async throws(FeedRefusal) in
                        await sent.add(path)
                        return media
                    }))
        } catch { return .failure(error) }
    }

    private func session(_ media: FeedMedia) async -> MediaFeedSession {
        let session = MediaFeedSession(resolve: { () async throws(FeedRefusal) in media }) { _ in FakePlayer() }
        session.prepare()
        await eventually { session.player != nil }
        return session
    }

    #if canImport(Network)
    /// AVPlayer makes a replay's requests itself and takes no route (#1658).
    func testAFeedWithoutAGatewayPlaysOnlyOnTheDevicesOwnConnection() async throws {
        let address = URL(string: "https://media.invalid/")!
        func play() async -> Result<FeedMedia, FeedRefusal> {
            do throws(FeedRefusal) {
                return .success(
                    try await routes.playback(instance, service: .twitch) { () async throws(FeedRefusal) in
                        FeedMedia(address: address, kind: .replay)
                    })
            } catch { return .failure(error) }
        }
        let direct = try await play().get()
        XCTAssertEqual(direct.address, address)
        try await choose([.saved(route: try await save(TestRoute.socks5, as: "Tokyo"), nameSnapshot: nil)])
        let refused = await play()
        XCTAssertThrowsError(try refused.get())
        var events: [String] = []
        await eventually {
            events += bridge.take()
            return events == ["listen socks5", "close socks5"]
        }
    }
    #endif

    func testAFeedKeepsItsRouteUntilItIsClosed() async throws {
        let id = try await save(TestRoute.socks5, as: "Tokyo")
        try await choose([.saved(route: id, nameSnapshot: nil)])
        let session = await session(try await play().get())
        let served = sent.take().map { $0.route.map(ObjectIdentifier.init) }
        XCTAssertNotNil(served.first ?? nil)
        XCTAssertEqual(prepared.take().map { $0.route.map(ObjectIdentifier.init) }, served, "both use the one open route")
        XCTAssertEqual(bridge.take(), ["listen socks5"])
        // The provider's other routes may change.
        try await choose([.system, .saved(route: id, nameSnapshot: nil)])
        let holds = await session.routeHolds()
        XCTAssertTrue(holds)
        XCTAssertTrue(session.close())
        await eventually { bridge.take() == ["close socks5"] }
    }

    /// The viewer ended while the feed's media was asked for, and nobody holds
    /// the feed any more or its end is waited for.
    func testAFeedClosedWhileItIsPreparedEndsItsRoute() async throws {
        try await choose([.saved(route: try await save(TestRoute.socks5, as: "Tokyo"), nameSnapshot: nil)])
        for (held, fails) in [(false, false), (true, false), (true, true)] {
            let (asked, answer) = (Gate(), Gate())
            var session: MediaFeedSession? = MediaFeedSession(resolve: { [routes, instance] () async throws(FeedRefusal) in
                try await routes!.playback(
                    instance, service: .twitch,
                    prepare: { _ async throws(FeedRefusal) in
                        asked.open()
                        await answer.wait()
                        if fails { throw FeedRefusal(.reason(.preparationFailed)) }
                        return FeedMedia(address: URL(string: "https://media.invalid/")!, kind: .live)
                    }, serve: { media, _ async throws(FeedRefusal) in media })
            }) { _ in FakePlayer() }
            session?.prepare()
            await asked.wait()
            XCTAssertEqual(bridge.take(), ["listen socks5"])
            // The close cancels what is asked for, which may end at once, and what
            // the route's end says arrives with it.
            if held { bridge.fail(["close"]) }
            XCTAssertEqual(session?.close(), true)
            if held {
                let closed = session?.routeClosed
                answer.open()
                let confirmed = await closed?.value
                XCTAssertEqual(confirmed, false)
                XCTAssertEqual(bridge.take(), ["close socks5"])
                bridge.fail([])
            } else {
                session = nil
                answer.open()
                await eventually { bridge.take() == ["close socks5"] }
            }
        }
    }

    func testAFeedStopsWhenItsRouteIsRemoved() async throws {
        let id = try await save(TestRoute.socks5, as: "Tokyo")
        for removal in 0..<2 {
            try await choose([.saved(route: id, nameSnapshot: nil)])
            let session = await session(try await play().get())
            _ = bridge.take()
            if removal == 0 { try await choose([.system]) } else { _ = try await SavedRoutes(records: records).remove(id) }
            let holds = await session.routeHolds()
            XCTAssertFalse(holds)
            session.routeLost()
            XCTAssertEqual(session.failure?.reason, .routeFailed)
            XCTAssertEqual(session.failure?.routes, [.imported(title: "Tokyo")])
            await eventually { bridge.take() == ["close socks5"] }
            XCTAssertTrue(session.close())
        }
    }

    /// The System network is a route like the others.
    func testAFeedOnTheSystemNetworkStopsWhenThatIsRemoved() async throws {
        let session = await session(try await play().get())
        try await choose([.saved(route: try await save(TestRoute.socks5, as: "Tokyo"), nameSnapshot: nil)])
        let holds = await session.routeHolds()
        XCTAssertFalse(holds)
        session.routeLost()
        XCTAssertEqual(session.failure?.reason, .routeFailed)
    }

    func testAFeedWithoutItsRouteDoesNotStart() async throws {
        let id = try await save(TestRoute.socks5, as: "Tokyo")
        try await choose([.saved(route: id, nameSnapshot: "Tokyo"), .system])
        bridge.fail(["listen"])
        var refused = await play()
        guard case .failure(let stopped) = refused else { return XCTFail("It played") }
        XCTAssertEqual(stopped.failure.routes, [.imported(title: "Tokyo")])
        bridge.fail([])
        _ = bridge.take()
        // Chosen while its address was asked for.
        refused = await play { [instance, records] in try? await Self.choose([.system], instance, records!) }
        guard case .failure(let changed) = refused else { return XCTFail("It played") }
        XCTAssertEqual(changed.failure.reason, .routeFailed)
        var events: [String] = []
        await eventually {
            events += bridge.take()
            return events == ["listen socks5", "close socks5"]
        }
        XCTAssertTrue(sent.take().isEmpty)
    }
}
