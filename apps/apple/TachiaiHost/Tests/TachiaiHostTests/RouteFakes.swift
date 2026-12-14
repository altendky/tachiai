import Foundation
@testable import TachiaiHost

/// Configurations of routes that do not exist: the keys are made here and the
/// addresses are reserved for documentation.
enum TestRoute {
    /// 32 bytes in base64, as a WireGuard key is written.
    static func key(_ byte: UInt8) -> String { Data(repeating: byte, count: 32).base64EncodedString() }

    static func wireGuard(key: UInt8 = 1, address: String = "10.64.0.2", dns: String = "10.64.0.1") -> String {
        """
        [Interface]
        PrivateKey = \(self.key(key))
        Address = \(address)/32
        DNS = \(dns)

        [Peer]
        PublicKey = \(self.key(9))
        AllowedIPs = 0.0.0.0/0
        Endpoint = 192.0.2.1:51820
        """
    }

    static let socks5 = "socks5://viewer:canary-secret@192.0.2.2:1080"
    static let http = "http://viewer:canary-secret@192.0.2.3:3128"
    /// One the model takes where OpenVPN is offered.
    static let openVPN = """
        client
        dev tun
        proto udp
        remote 192.0.2.4 1194
        remote-cert-tls server
        verify-x509-name route-test name
        tls-version-min 1.2
        <ca>
        a certificate
        </ca>
        <cert>
        a certificate
        </cert>
        <key>
        canary-secret
        </key>
        """
}

/// Stands in for the native bridge and records what it was asked.
final class FakeRouteBridge: RouteBridge, @unchecked Sendable {
    private let lock = NSLock()
    private var events: [String] = []
    private var failures: Set<String> = []
    private var engines = 0

    struct Failure: Error {}

    /// What happened since the last look.
    func take() -> [String] {
        lock.withLock {
            defer { events = [] }
            return events
        }
    }

    /// The steps that fail from now on.
    func fail(_ steps: Set<String>) { lock.withLock { failures = steps } }

    fileprivate func step(_ name: String, _ event: String) throws {
        try lock.withLock {
            events.append(event)
            if failures.contains(name) { throw Failure() }
        }
    }

    func wireGuard(_ transport: String) throws -> any RouteEngine {
        let number = lock.withLock {
            engines += 1
            return engines
        }
        try step("start", "start \(number)")
        return Engine(bridge: self, number: number)
    }

    func httpProxy(_ transport: String, _ access: RouteAccess) throws -> any RouteListener { try direct("http") }
    func socks5(_ transport: String, _ access: RouteAccess) throws -> any RouteListener { try direct("socks5") }

    private func direct(_ kind: String) throws -> any RouteListener {
        try step("listen", "listen \(kind)")
        return Listener(bridge: self, name: kind)
    }

    private struct Engine: RouteEngine {
        let bridge: FakeRouteBridge
        let number: Int

        func listen(_ access: RouteAccess) throws -> any RouteListener {
            try bridge.step("listen", "listen \(number)")
            return Listener(bridge: bridge, name: "\(number)")
        }
        func close() throws { try bridge.step("end", "end \(number)") }
    }

    private struct Listener: RouteListener {
        let bridge: FakeRouteBridge
        let name: String
        let port: UInt16 = 4000
        func close() throws { try bridge.step("close", "close \(name)") }
    }
}

extension ProviderRoutes {
    /// Starts routes on `bridge`.
    static func test(_ records: RecordStore, _ bridge: FakeRouteBridge = FakeRouteBridge()) -> ProviderRoutes {
        ProviderRoutes(records: records, owner: RouteEngineOwner(bridge: bridge, idle: .seconds(60)) { _ in })
    }
}

/// Lets who waits pass once it is open.
final class Gate: Sendable {
    private let stream: AsyncStream<Void>
    private let continuation: AsyncStream<Void>.Continuation
    init() { (stream, continuation) = AsyncStream.makeStream() }
    func open() { continuation.finish() }
    func wait() async { for await _ in stream {} }
}
