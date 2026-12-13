import Dispatch
import Foundation
import TachiaiCore
#if canImport(Network)
import Network
#endif

// Starting and stopping routes (Android's `RouteEngineOwner` and
// `RouteSession`). A started route is a proxy on this device's loopback
// interface: only requests told to use it go through it, and once it is closed
// they fail instead of going out directly.

/// What one use of a route may do: the proxy's own credentials, made for it
/// alone, and the hosts it may reach.
public struct RouteAccess: Sendable, Redacted {
    public let username = RouteAccess.secret()
    public let password = RouteAccess.secret()
    public let realm = RouteAccess.secret()
    /// The core's hosts for the purpose, as the bridge takes them.
    public let hosts: String
    public let purpose: RouteHostPurpose

    init(_ purpose: RouteHostPurpose) {
        self.purpose = purpose
        hosts = routePurposeHosts(purpose: purpose).joined(separator: ",")
    }

    /// 24 random bytes in base64url, which the core's `route_credential_valid`
    /// and the bridge take.
    private static func secret() -> String {
        var random = SystemRandomNumberGenerator()
        return Data((0..<24).map { _ in UInt8.random(in: .min ... .max, using: &random) }).base64EncodedString()
            .replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_")
    }
}

/// One loopback proxy into a route.
public protocol RouteListener: Sendable {
    var port: UInt16 { get }
    /// Ends its connections and frees the port. It may wait for them.
    func close() throws
}

/// A connection to a peer that several listeners share.
public protocol RouteEngine: Sendable {
    func listen(_ access: RouteAccess) throws -> any RouteListener
    func close() throws
}

/// The native transports, each started with the model's values for the route
/// (`reveal_route_transport`). Starting one may wait, for example for DNS.
public protocol RouteBridge: Sendable {
    func wireGuard(_ transport: String) throws -> any RouteEngine
    func httpProxy(_ transport: String, _ access: RouteAccess) throws -> any RouteListener
    func socks5(_ transport: String, _ access: RouteAccess) throws -> any RouteListener
}

/// Why a route did not start. It says nothing about the route.
public enum RouteStartFailure: Error, Equatable {
    /// The bridge does not run this kind.
    case unavailable
    /// The core refused a second engine for the route's keys.
    case refused(RouteEngineRefusal)
    /// The route's values were refused, or its transport did not start.
    case failed
}

/// The app's started routes. A WireGuard route has at most one engine for its
/// keys, because two would displace each other at the peer; the shared core
/// decides whether a new use joins it (`route_engine_lease`).
public actor RouteEngineOwner {
    private let bridge: any RouteBridge
    private let idle: Duration
    private let log: @Sendable (String) -> Void
    private var identities: [String: RouteIdentity] = [:]

    public init(bridge: any RouteBridge) {
        self.init(bridge: bridge, idle: .milliseconds(routeEngineTimings().idleMs), log: RouteLog.write)
    }

    init(bridge: any RouteBridge, idle: Duration, log: @escaping @Sendable (String) -> Void) {
        self.bridge = bridge
        self.idle = idle
        self.log = log
    }

    /// Starts `route`, or joins its running engine, for the hosts of
    /// `purpose`. The caller closes what it gets.
    public func open(_ route: ParsedRoute, for purpose: RouteHostPurpose) async throws(RouteStartFailure) -> OpenRoute {
        let access = RouteAccess(purpose)
        let info = parsedRouteInfo(route: route)
        guard let transport = try? revealRouteTransport(route: route) else { throw .failed }
        let bridge = bridge
        switch info.kind {
        case .wireguard:
            guard let keys = info.conflictKey else { throw .failed }
            let identity = identities[keys] ?? RouteIdentity(idle: idle, log: log)
            identities[keys] = identity
            let listener = try await identity.open(info.configurationKey, access) { try bridge.wireGuard(transport) }
            return OpenRoute(listener, access, identity)
        // These only listen; they reach their proxy with each connection.
        case .httpConnect: return try Self.direct(access) { try bridge.httpProxy(transport, access) }
        case .socks5: return try Self.direct(access) { try bridge.socks5(transport, access) }
        case .openvpn, .openconnect, .unsupported: throw .unavailable
        }
    }

    /// Closes the engines nobody uses without waiting. The app calls it as it
    /// leaves the screen: iOS ends a suspended app's connections, and a use
    /// after its return would join an engine that no longer reaches its peer.
    public func closeIdle() async {
        for identity in identities.values { await identity.closeIdle() }
    }

    private static func direct(
        _ access: RouteAccess, start: () throws -> any RouteListener
    ) throws(RouteStartFailure) -> OpenRoute {
        guard let listener = try? start() else { throw .failed }
        return OpenRoute(listener, access, nil)
    }
}

/// The engine of one pair of WireGuard keys and its uses. The bridge's calls
/// may wait, so they run one at a time on a queue of their own.
private actor RouteIdentity {
    private struct Held {
        let configuration: String
        let engine: any RouteEngine
        var leases: Int32 = 0
        /// Counts the uses, so that a wait for idleness ends with a new one.
        var uses = 0
        /// Closing it failed: it may still run, so no second one starts.
        var unconfirmed = false
    }

    private nonisolated let queue = DispatchSerialQueue(label: "net.fstab.tachiai.route-engine")
    nonisolated var unownedExecutor: UnownedSerialExecutor { queue.asUnownedSerialExecutor() }

    private let idle: Duration
    private let log: @Sendable (String) -> Void
    private var held: Held?

    init(idle: Duration, log: @escaping @Sendable (String) -> Void) {
        self.idle = idle
        self.log = log
    }

    func open(
        _ configuration: String, _ access: RouteAccess, start: @Sendable () throws -> any RouteEngine
    ) throws(RouteStartFailure) -> any RouteListener {
        let view = held.map {
            HeldRouteEngine(
                configuration: $0.configuration, leases: $0.leases, job: false, cleanupUnconfirmed: $0.unconfirmed)
        }
        var engine: Held
        switch routeEngineLease(held: view, configuration: configuration, job: false) {
        case .refused(let reason): throw .refused(reason)
        case .join:
            guard let held else { throw .failed }
            engine = held
        case .start, .replace, .revokeJob:
            guard retire() else { throw .refused(.cleanupUnconfirmed) }
            do { engine = Held(configuration: configuration, engine: try start()) } catch { throw .failed }
            log(RouteLog.event("ENGINE_STARTED"))
        }
        engine.leases += 1
        engine.uses += 1
        held = engine
        log(RouteLog.event("LEASE_OPENED", leases: engine.leases))
        do { return try engine.engine.listen(access) } catch {
            release()
            throw .failed
        }
    }

    func close(_ listener: any RouteListener) throws {
        defer { release() }
        try listener.close()
    }

    /// An engine nobody uses is closed after the core's wait, which covers a
    /// quick reopening.
    private func release() {
        guard held != nil else { return }
        held?.leases -= 1
        let left = held?.leases ?? 0, uses = held?.uses
        log(RouteLog.event("LEASE_CLOSED", leases: left))
        guard left == 0 else { return }
        Task {
            try? await Task.sleep(for: idle)
            if held?.uses == uses { closeIdle() }
        }
    }

    func closeIdle() {
        if let held, held.leases == 0, !held.unconfirmed { retire() }
    }

    /// Closes the engine, if there is one; false when that was not confirmed.
    @discardableResult
    private func retire() -> Bool {
        guard let engine = held?.engine else { return true }
        do { try engine.close() } catch {
            held?.unconfirmed = true
            log(RouteLog.event("ENGINE_CLEANUP_UNCONFIRMED"))
            return false
        }
        held = nil
        log(RouteLog.event("ENGINE_RETIRED"))
        return true
    }
}

/// A started route, until it is closed.
public actor OpenRoute {
    // Closing may wait for the bridge.
    private nonisolated let queue = DispatchSerialQueue(label: "net.fstab.tachiai.route")
    public nonisolated var unownedExecutor: UnownedSerialExecutor { queue.asUnownedSerialExecutor() }

    private nonisolated let listener: any RouteListener
    private nonisolated let access: RouteAccess
    /// The engine it shares; nil when the listener is the whole route.
    private let identity: RouteIdentity?
    private var closing: Task<Void, any Error>?

    fileprivate init(_ listener: any RouteListener, _ access: RouteAccess, _ identity: RouteIdentity?) {
        self.listener = listener
        self.access = access
        self.identity = identity
    }

    #if canImport(Network)
    /// For a `URLSessionConfiguration` or a `WKWebsiteDataStore`: every request
    /// goes through the route or fails.
    public nonisolated var proxy: ProxyConfiguration {
        var proxy = ProxyConfiguration(
            httpCONNECTProxy: .hostPort(host: "127.0.0.1", port: NWEndpoint.Port(rawValue: listener.port) ?? .any))
        proxy.applyCredential(username: access.username, password: access.password)
        proxy.allowFailover = false
        return proxy
    }
    #endif

    /// Ends its connections; requests that use it fail from then on. A
    /// repeated call reports the first one's outcome.
    public func close() async throws {
        let closing = closing ?? Task {
            if let identity { try await identity.close(listener) } else { try listener.close() }
        }
        self.closing = closing
        try await closing.value
    }
}
