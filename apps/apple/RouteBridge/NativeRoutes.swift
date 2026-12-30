#if canImport(Routebridge)
import Foundation
@preconcurrency import Routebridge
import TachiaiCore
import TachiaiHost

/// The Go route bridge (`apps/android/routebridge`), which Android runs too.
/// Its errors hold fixed texts and are not passed on.
struct NativeRoutes: RouteBridge {
    private struct Failure: Error {}

    func wireGuard(_ transport: String) throws -> any RouteEngine {
        guard let engine = RoutebridgeNewWireGuardEngine(transport, nil) else { throw Failure() }
        return Engine(engine: engine)
    }

    func httpProxy(_ transport: String, _ access: RouteAccess) throws -> any RouteListener {
        try Listener(
            RoutebridgeNewHttpProxy(transport, access.username, access.password, access.realm, access.hosts, nil), access)
    }

    func socks5(_ transport: String, _ access: RouteAccess) throws -> any RouteListener {
        try Listener(
            RoutebridgeNewSocks5(transport, access.username, access.password, access.realm, access.hosts, nil), access)
    }

    // The bridge's objects may be used from any thread.
    private struct Engine: RouteEngine, @unchecked Sendable {
        let engine: RoutebridgeEngine

        func listen(_ access: RouteAccess) throws -> any RouteListener {
            try Listener(
                try engine.lease(access.username, password: access.password, realm: access.realm, allowedHosts: access.hosts),
                access)
        }

        func close() throws { try engine.close() }
    }

    private struct Listener: RouteListener, @unchecked Sendable {
        let route: RoutebridgeRoute
        let port: UInt16

        init(_ route: RoutebridgeRoute?, _ access: RouteAccess) throws {
            guard let route else { throw Failure() }
            guard let port = UInt16(exactly: route.port()), port > 0 else {
                try route.close()
                throw Failure()
            }
            route.setRefusalListener(Refusals(purpose: access.purpose))
            self.route = route
            self.port = port
        }

        func close() throws { try route.close() }
    }

    /// Writes down what the bridge refuses; it names no more than a host, of
    /// which the core's line keeps only the kind.
    private final class Refusals: NSObject, RoutebridgeRefusalListenerProtocol, Sendable {
        let purpose: RouteHostPurpose

        init(purpose: RouteHostPurpose) { self.purpose = purpose }

        func refused(_ reason: String?, host: String?, port: Int, count: Int, collapsed: Bool) {
            RouteLog.refused(
                reason ?? "", host: host ?? "", port: port, count: count, collapsed: collapsed, purpose: purpose)
        }
    }
}
#endif
