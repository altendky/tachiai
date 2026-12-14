import Foundation
import TachiaiCore
@testable import TachiaiHost
import XCTest

/// Starting and stopping routes, with a stand-in for the native bridge.
final class RouteEngineOwnerTests: XCTestCase {
    private let bridge = FakeRouteBridge()
    private let lines = Lines()

    private final class Lines: @unchecked Sendable {
        private let lock = NSLock()
        private var lines: [String] = []
        func add(_ line: String) { lock.withLock { lines.append(line) } }
        var all: [String] { lock.withLock { lines } }
    }

    private func owner(idle: Duration = .milliseconds(5)) -> RouteEngineOwner {
        RouteEngineOwner(bridge: bridge, idle: idle) { [lines] in lines.add($0) }
    }

    private func route(_ configuration: String) throws -> ParsedRoute { try SavedRoutes.admit(Data(configuration.utf8)) }

    private func refusal(_ owner: RouteEngineOwner, _ configuration: String) async throws -> RouteStartFailure? {
        let route = try route(configuration)
        do {
            _ = try await owner.open(route, for: .playback)
            return nil
        } catch { return error }
    }

    func testUsesOfOneWireGuardRouteShareAnEngineThatEndsWhenIdle() async throws {
        let owner = owner()
        let route = try route(TestRoute.wireGuard())
        let first = try await owner.open(route, for: .playback)
        let second = try await owner.open(route, for: .twitchCatalog)
        XCTAssertEqual(bridge.take(), ["start 1", "listen 1", "listen 1"])
        try await first.close()
        try await first.close()
        XCTAssertEqual(bridge.take(), ["close 1"])
        try await second.close()
        await eventually { bridge.take().contains("end 1") }
        let again = try await owner.open(route, for: .playback)
        XCTAssertEqual(bridge.take(), ["start 2", "listen 2"])
        try await again.close()
    }

    /// The app ends anyway, as its user asked.
    func testAnEngineThatDoesNotEndHoldsUpTheEndOfTheAppOnlyBriefly() async throws {
        struct Stuck: RouteBridge, RouteEngine, RouteListener {
            let ends: DispatchSemaphore
            let port: UInt16 = 4000
            func wireGuard(_ transport: String) throws -> any RouteEngine { self }
            func httpProxy(_ transport: String, _ access: RouteAccess) throws -> any RouteListener { self }
            func socks5(_ transport: String, _ access: RouteAccess) throws -> any RouteListener { self }
            func listen(_ access: RouteAccess) throws -> any RouteListener { self }
            func close() throws { ends.wait() }
        }
        let ends = DispatchSemaphore(value: 0)
        let owner = RouteEngineOwner(bridge: Stuck(ends: ends), idle: .seconds(60)) { _ in }
        _ = try await owner.open(try route(TestRoute.wireGuard()), for: .playback)
        await owner.closeAll(within: .milliseconds(20))
        ends.signal()
    }

    func testAnEngineReopenedBeforeItWasIdleLongStays() async throws {
        let owner = owner(idle: .milliseconds(200))
        let route = try route(TestRoute.wireGuard())
        try await owner.open(route, for: .playback).close()
        let again = try await owner.open(route, for: .playback)
        try await Task.sleep(for: .milliseconds(400))
        XCTAssertEqual(bridge.take(), ["start 1", "listen 1", "close 1", "listen 1"])
        try await again.close()
    }

    func testLeavingTheAppClosesOnlyIdleEngines() async throws {
        let owner = owner(idle: .seconds(60))
        let used = try await owner.open(try route(TestRoute.wireGuard()), for: .playback)
        try await owner.open(try route(TestRoute.wireGuard(key: 2)), for: .playback).close()
        _ = bridge.take()
        await owner.closeIdle()
        await owner.closeIdle()
        XCTAssertEqual(bridge.take(), ["end 2"])
        try await used.close()
        await owner.closeIdle()
        XCTAssertEqual(bridge.take(), ["close 1", "end 1"])
    }

    /// A use that began before the app was away ends, and no longer counts.
    func testReturningToTheAppStartsNewEngines() async throws {
        let owner = owner(idle: .milliseconds(50))
        let route = try route(TestRoute.wireGuard())
        let before = try await owner.open(route, for: .playback)
        await owner.closeAll()
        let after = try await owner.open(route, for: .playback)
        XCTAssertEqual(bridge.take(), ["start 1", "listen 1", "end 1", "start 2", "listen 2"])
        try await before.close()
        try await Task.sleep(for: .milliseconds(200))
        XCTAssertEqual(bridge.take(), ["close 1"], "the new engine is still in use")
        try await after.close()
        await eventually { bridge.take().contains("end 2") }
    }

    /// A use that must not be cut off keeps its engine until it ended.
    func testReturningToTheAppWaitsForWhatMustFinish() async throws {
        let owner = owner(idle: .seconds(60))
        let route = try route(TestRoute.wireGuard())
        let refresh = try await owner.open(route, for: .twitchCatalog)
        await owner.closeAll { [bridge] in
            XCTAssertEqual(bridge.take(), ["start 1", "listen 1"])
            try? await refresh.close()
        }
        XCTAssertEqual(bridge.take(), ["close 1", "end 1"])
        // Without a use there is nothing to wait for.
        await owner.closeAll { XCTFail("It waited") }
    }

    func testAClosedRouteIsNotUsedAgain() async throws {
        let open = try await owner().open(try route(TestRoute.socks5), for: .playback)
        XCTAssertTrue(open.isOpen)
        bridge.fail(["close"])
        try? await open.close()
        XCTAssertFalse(open.isOpen)
    }

    func testOtherSettingsForTheSameKeysWaitForTheEngine() async throws {
        let owner = owner(idle: .seconds(60))
        let used = try await owner.open(try route(TestRoute.wireGuard()), for: .playback)
        let changed = TestRoute.wireGuard(address: "10.64.0.3")
        let refused = try await refusal(owner, changed)
        XCTAssertEqual(refused, .refused(.conflict))
        // Other keys are another peer, with an engine of their own.
        let other = try await owner.open(try route(TestRoute.wireGuard(key: 2)), for: .playback)
        XCTAssertEqual(bridge.take(), ["start 1", "listen 1", "start 2", "listen 2"])
        try await used.close()
        try await owner.open(try route(changed), for: .playback).close()
        XCTAssertEqual(bridge.take(), ["close 1", "end 1", "start 3", "listen 3", "close 3"])
        try await other.close()
    }

    func testAnEngineThatMayStillRunBlocksItsKeys() async throws {
        let owner = owner()
        let route = try route(TestRoute.wireGuard())
        bridge.fail(["end"])
        try await owner.open(route, for: .playback).close()
        await eventually { lines.all.contains { $0.contains("ENGINE_CLEANUP_UNCONFIRMED") } }
        bridge.fail([])
        let refused = try await refusal(owner, TestRoute.wireGuard())
        XCTAssertEqual(refused, .refused(.cleanupUnconfirmed))
        XCTAssertEqual(bridge.take(), ["start 1", "listen 1", "close 1", "end 1"])
    }

    func testARouteThatDoesNotStartLeavesNothingBehind() async throws {
        let owner = owner()
        for step in ["start", "listen"] {
            bridge.fail([step])
            let failed = try await refusal(owner, TestRoute.wireGuard())
            XCTAssertEqual(failed, .failed, step)
        }
        await eventually { bridge.take().contains("end 2") }
        for proxy in [TestRoute.socks5, TestRoute.http] {
            let failed = try await refusal(owner, proxy)
            XCTAssertEqual(failed, .failed)
        }
    }

    func testEachUseOfAProxyIsItsOwnAndReportsItsClose() async throws {
        let owner = owner()
        for (configuration, kind) in [(TestRoute.socks5, "socks5"), (TestRoute.http, "http")] {
            let route = try route(configuration)
            let first = try await owner.open(route, for: .playback)
            let second = try await owner.open(route, for: .playback)
            try await first.close()
            XCTAssertEqual(bridge.take(), ["listen \(kind)", "listen \(kind)", "close \(kind)"])
            bridge.fail(["close"])
            for _ in 0..<2 {
                do {
                    try await second.close()
                    XCTFail("a failed close was not reported")
                } catch {}
            }
            XCTAssertEqual(bridge.take(), ["close \(kind)"])
            bridge.fail([])
        }
    }

    func testAUseHasItsPurposesHostsAndSecretsOfItsOwn() {
        let access = RouteAccess(.twitchCatalog)
        XCTAssertEqual(access.hosts.split(separator: ",").map(String.init), routePurposeHosts(purpose: .twitchCatalog))
        let secrets = [access, RouteAccess(.twitchCatalog)].flatMap { [$0.username, $0.password, $0.realm] }
        XCTAssertEqual(Set(secrets).count, 6)
        for secret in secrets { XCTAssertTrue(routeCredentialValid(value: secret)) }
        XCTAssertEqual("\(access)", "RouteAccess(redacted)")
    }

    func testTheLogNamesEventsAndCountsOnly() async throws {
        let owner = owner()
        try await owner.open(try route(TestRoute.wireGuard()), for: .playback).close()
        await eventually { lines.all.count == 4 }
        XCTAssertEqual(
            lines.all,
            [
                "TachiaiRouteEngine ENGINE_STARTED process=MAIN",
                "TachiaiRouteEngine LEASE_OPENED process=MAIN leases=1",
                "TachiaiRouteEngine LEASE_CLOSED process=MAIN leases=0",
                "TachiaiRouteEngine ENGINE_RETIRED process=MAIN",
            ])
    }
}
