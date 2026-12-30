#if canImport(Routebridge)
import Foundation
import Network
import TachiaiCore
@testable import TachiaiHost
import XCTest

/// Routes through the native bridge to peers on this device, which record what
/// reaches them and let nothing further. No request leaves the device.
final class NativeRouteTests: XCTestCase {
    private let owner = RouteEngineOwner(bridge: NativeRoutes(), idle: .milliseconds(50)) { _ in }

    private func route(_ configuration: String) throws -> ParsedRoute { try SavedRoutes.admit(Data(configuration.utf8)) }

    /// A host the purpose may reach.
    private var host: String { get throws { try XCTUnwrap(routePurposeHosts(purpose: .twitchCatalog).first { !$0.contains("*") }) } }

    /// Whether a request through the route got an answer.
    private func answered(_ proxy: ProxyConfiguration, _ host: String) async -> Bool {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.proxyConfigurations = [proxy]
        configuration.timeoutIntervalForRequest = 5
        let session = URLSession(configuration: configuration)
        defer { session.invalidateAndCancel() }
        return (try? await session.data(from: URL(string: "https://\(host)/")!)) != nil
    }

    private func use(_ configuration: (UInt16) -> String, _ peer: PeerProxy) async throws {
        let port = try await peer.start()
        defer { peer.stop() }
        let host = try host
        let open = try await owner.open(try route(configuration(port)), for: .twitchCatalog)
        let proxy = try open.proxy()
        var got = await answered(proxy, host)
        XCTAssertFalse(got)
        XCTAssertEqual(Set(peer.take()), ["\(host):443"])
        // A host the purpose does not have never reaches the peer.
        got = await answered(proxy, "route-test.invalid")
        XCTAssertFalse(got)
        XCTAssertEqual(peer.take(), [])
        // Once the route is closed, it is given to no session, and one that
        // has it fails and goes nowhere.
        try await open.close()
        XCTAssertThrowsError(try open.proxy())
        got = await answered(proxy, host)
        XCTAssertFalse(got)
        XCTAssertEqual(peer.take(), [])
    }

    func testAnHTTPProxyGetsOnlyTheRoutesRequests() async throws {
        try await use({ "http://viewer:test-secret@127.0.0.1:\($0)" }, PeerProxy(.http))
    }

    func testASOCKSProxyGetsOnlyTheRoutesRequests() async throws {
        try await use({ "socks5://viewer:test-secret@127.0.0.1:\($0)" }, PeerProxy(.socks5))
    }

    func testAWireGuardRouteCallsItsPeerStopsAndStartsAgain() async throws {
        let peer = try HandshakePeer()
        let port = try await peer.start()
        defer { peer.stop() }
        let configuration = TestRoute.wireGuard().replacingOccurrences(of: "192.0.2.1:51820", with: "127.0.0.1:\(port)")
        let route = try route(configuration)
        let host = try host
        let log = Log()
        let owner = RouteEngineOwner(bridge: NativeRoutes(), idle: .milliseconds(50), log: log.add)
        for start in 0..<2 {
            let open = try await owner.open(route, for: .twitchCatalog)
            let got = await answered(try open.proxy(), host)
            XCTAssertFalse(got)
            XCTAssertGreaterThan(peer.take(), 0)
            try await open.close()
            try await Task.sleep(for: .milliseconds(300))
            XCTAssertEqual(log.take(), ["ENGINE_STARTED", "LEASE_OPENED", "LEASE_CLOSED", "ENGINE_RETIRED"])
            _ = peer.take()
            guard start == 0 else { break }
            // A running engine repeats its handshake every 5 seconds.
            try await Task.sleep(for: .seconds(6))
            XCTAssertEqual(peer.take(), 0, "the engine stopped")
        }
    }

    /// Each way its route fails a request: all of them fail before the provider
    /// is asked. When the peer is to blame, the evidence says so, which lets a
    /// feed move to the next route.
    func testEachFailureOfARoutesPeerFailsItsRequest() async throws {
        let allowed = try host
        for (name, behaviour, target, moves) in [
            ("refused by the peer", PeerProxy.Behaviour.refuses, allowed, true),
            ("not the purpose's host", .refuses, "route-test.invalid", false), ("never answered", .keepsSilent, allowed, true),
        ] {
            let peer = try PeerProxy(.http, behaviour)
            let port = try await peer.start()
            defer { peer.stop() }
            let open = try await owner.open(try route("http://viewer:test-secret@127.0.0.1:\(port)"), for: .twitchCatalog)
            let configuration = URLSessionConfiguration.ephemeral
            configuration.proxyConfigurations = [try open.proxy()]
            configuration.timeoutIntervalForRequest = 5
            let session = URLSession(configuration: configuration)
            defer { session.invalidateAndCancel() }
            let watcher = RequestWatcher()
            do {
                _ = try await session.data(from: URL(string: "https://\(target)/")!, delegate: watcher)
                XCTFail("\(name): it got an answer")
            } catch {
                let code = try XCTUnwrap(error as? URLError, name).code.rawValue
                let record = TransportRecord(urlError: code, metrics: watcher.metrics, bodyReadStarted: false, usingProxy: true)
                let evidence = transportRecordEvidence(record: record)
                print("ROUTE FAILURE \(name): \(code) \(evidence.failure) \(evidence.phase)")
                if moves { XCTAssertTrue(routeTransportRetryable(evidence: evidence), name) }
            }
            try await open.close()
        }
    }

    // MARK: A live feed

    /// Plays a live stream through the app's gateway and a route whose peer
    /// relays to the stream on this device.
    @MainActor
    private func live(_ relaying: (UInt16) throws -> PeerProxy) async throws -> (AVFeedPlayer, LiveServer, PeerProxy, OpenRoute) {
        let server = try LiveServer()
        let source = try await server.start()
        let peer = try relaying(UInt16(try XCTUnwrap(source.port)))
        let port = try await peer.start()
        let configuration = "http://viewer:test-secret@127.0.0.1:\(port)"
        let host = try XCTUnwrap(routePurposeHosts(purpose: .playback).first { $0.contains("*") })
            .replacingOccurrences(of: "*", with: "route-test")
        let open = try await owner.open(try route(configuration), for: .playback)
        let proxy = try open.proxy()
        let address = URL(string: "http://\(host):443/live.m3u8")!
        try await ask(address, proxy)
        let gateway = LiveGateway(
            address, configure: { $0.proxyConfigurations = [proxy] }
        ) { address, _ in address.host == host }
        let player = AVFeedPlayer(FeedMedia(address: try await gateway.start(), kind: .live, gateway: gateway), joint: nil)
        try await wait("ready", player) { $0.reading.sample?.ready == true }
        XCTAssertTrue(player.setPlaying(true))
        try await wait("playing", player) { $0.reading.sample?.playing == true }
        XCTAssertNil(player.failure)
        XCTAssertEqual(Set(peer.take()), ["\(host):443"])
        return (player, server, peer, open)
    }

    /// The stream is asked for in plain HTTP, since its server has no
    /// certificate for the host.
    @MainActor
    private func ask(_ address: URL, _ proxy: ProxyConfiguration) async throws {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.proxyConfigurations = [proxy]
        let session = URLSession(configuration: configuration)
        defer { session.invalidateAndCancel() }
        _ = try await session.data(from: address)
    }

    @MainActor
    private func wait(_ what: String, _ player: AVFeedPlayer, _ condition: (AVFeedPlayer) -> Bool) async throws {
        let end = ContinuousClock.now + .seconds(60)
        while !condition(player) {
            guard ContinuousClock.now < end, player.failure == nil else {
                XCTFail("It never was \(what): \(String(describing: player.failure?.reason))")
                throw CancellationError()
            }
            try await Task.sleep(for: .milliseconds(50))
        }
    }

    @MainActor
    func testAClosedRouteEndsItsFeedAndAsksNoOneAgain() async throws {
        let (player, server, peer, open) = try await live { try PeerProxy(.http, .relays(to: $0)) }
        defer { server.stop() }
        defer { peer.stop() }
        try await open.close()
        try await Task.sleep(for: .milliseconds(200))
        _ = peer.take()
        try await wait("failed", player) { $0.failure != nil }
        XCTAssertEqual(peer.take(), [])
        XCTAssertTrue(player.close())
    }

    @MainActor
    func testAPeerThatIsGoneEndsTheFeed() async throws {
        let (player, server, peer, open) = try await live { try PeerProxy(.http, .relays(to: $0)) }
        defer { server.stop() }
        peer.stop()
        try await wait("failed", player) { $0.failure != nil }
        XCTAssertTrue(player.close())
        try await open.close()
    }

    /// AVPlayer plays an encrypted replay, as ABEMA's are, whose playlist,
    /// segments and keys are all on a host that only the route's peer leads to.
    @MainActor
    func testAnEncryptedReplayIsReadOnlyThroughItsRoute() async throws {
        let server = try LiveServer()
        defer { server.stop() }
        let source = try await server.start()
        let path = server.serveEncrypted().path
        let peer = try PeerProxy(.http, .relays(to: UInt16(try XCTUnwrap(source.port))))
        let port = try await peer.start()
        defer { peer.stop() }
        let host = "route-test-abematv.akamaized.net"
        let open = try await owner.open(try route("http://viewer:test-secret@127.0.0.1:\(port)"), for: .playback)
        let proxy = try open.proxy()
        let asked = Log()
        let gateway = LiveGateway(
            URL(string: "http://\(host):443\(path)")!, maxBytes: 0, live: false, keys: .aes128,
            configure: { $0.proxyConfigurations = [proxy] }
        ) { address, request in
            asked.add("\(request)")
            return address.host == host
        }
        let local = try await gateway.start()
        XCTAssertEqual(local.host, "127.0.0.1")
        let player = AVFeedPlayer(FeedMedia(address: local, kind: .replay, gateway: gateway), joint: nil)
        try await wait("ready", player) { $0.reading.sample?.ready == true }
        XCTAssertTrue(player.setPlaying(true))
        try await wait("playing", player) {
            $0.reading.sample?.playing == true && $0.reading.sample?.positionMs ?? 0 > 500
        }
        XCTAssertEqual(Set(asked.take()), ["playlist", "segment", "key"])
        XCTAssertEqual(Set(peer.take()), ["\(host):443"])
        XCTAssertTrue(player.close())
        try await open.close()
    }
}

/// The events an owner wrote.
private final class Log: @unchecked Sendable {
    private let lock = NSLock()
    private var events: [String] = []

    func add(_ line: String) {
        lock.withLock { events.append(line.split(separator: " ").dropFirst().first.map(String.init) ?? line) }
    }

    func take() -> [String] {
        lock.withLock {
            defer { events = [] }
            return events
        }
    }
}

/// A WireGuard peer that counts handshakes and answers none.
private final class HandshakePeer: @unchecked Sendable {
    private let listener: NWListener
    private let lock = NSLock()
    private var handshakes = 0

    init() throws { listener = try NWListener(using: .udp) }

    func start() async throws -> UInt16 {
        listener.newConnectionHandler = { [self] connection in
            connection.start(queue: .global())
            receive(connection)
        }
        return try await listener.started()
    }

    func stop() { listener.cancel() }

    func take() -> Int {
        lock.withLock {
            defer { handshakes = 0 }
            return handshakes
        }
    }

    private func receive(_ connection: NWConnection) {
        connection.receiveMessage { [self] data, _, _, error in
            // A handshake's first message: its type, and its length.
            if data?.first == 1, data?.count == 148 { lock.withLock { handshakes += 1 } }
            if error == nil { receive(connection) }
        }
    }
}

/// A proxy that writes down where it was asked to connect, and refuses unless
/// it is told otherwise.
final class PeerProxy: @unchecked Sendable {
    enum Kind { case http, socks5 }
    /// What the HTTP one does with a request to connect.
    enum Behaviour: Sendable {
        case refuses
        case keepsSilent
        /// Connects to this port of the device instead.
        case relays(to: UInt16)
    }

    private let kind: Kind
    private let behaviour: Behaviour
    private let listener: NWListener
    private let queue = DispatchQueue(label: "peer-proxy")
    private let lock = NSLock()
    private var asked: [String] = []
    private var connections: [NWConnection] = []

    init(_ kind: Kind, _ behaviour: Behaviour = .refuses) throws {
        self.kind = kind
        self.behaviour = behaviour
        let parameters = NWParameters.tcp
        parameters.requiredInterfaceType = .loopback
        listener = try NWListener(using: parameters)
    }

    func start() async throws -> UInt16 {
        listener.newConnectionHandler = { [self] connection in
            keep(connection)
            connection.start(queue: queue)
            switch kind {
            case .http: http(connection, Data())
            case .socks5: socks5(connection)
            }
        }
        return try await listener.started()
    }

    /// Ends it with everything it relays.
    func stop() {
        listener.cancel()
        lock.withLock {
            connections.forEach { $0.cancel() }
            connections = []
        }
    }

    private func keep(_ connection: NWConnection) { lock.withLock { connections.append(connection) } }

    private func relay(_ connection: NWConnection, to port: UInt16) {
        let target = NWConnection(host: "127.0.0.1", port: NWEndpoint.Port(rawValue: port)!, using: .tcp)
        keep(target)
        target.start(queue: queue)
        connection.send(content: Data("HTTP/1.1 200 OK\r\n\r\n".utf8), completion: .contentProcessed { _ in })
        pass(from: connection, to: target)
        pass(from: target, to: connection)
    }

    private func pass(from source: NWConnection, to target: NWConnection) {
        source.receive(minimumIncompleteLength: 1, maximumLength: 65_536) { [self] data, _, done, error in
            let ends = done || error != nil
            target.send(content: data, isComplete: ends, completion: .contentProcessed { _ in })
            if !ends { pass(from: source, to: target) }
        }
    }

    /// Where it was asked to connect since the last look.
    func take() -> [String] {
        lock.withLock {
            defer { asked = [] }
            return asked
        }
    }

    private func refuse(_ connection: NWConnection, _ target: String, _ answer: Data) {
        lock.withLock { asked.append(target) }
        connection.send(content: answer, isComplete: true, completion: .contentProcessed { _ in connection.cancel() })
    }

    private func http(_ connection: NWConnection, _ received: Data) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 4096) { [self] data, _, done, error in
            let received = received + (data ?? Data())
            guard received.range(of: Data("\r\n\r\n".utf8)) != nil else {
                if done || error != nil { connection.cancel() } else { http(connection, received) }
                return
            }
            let words = String(decoding: received, as: UTF8.self).split(separator: " ")
            let target = words.first == "CONNECT" ? String(words[1]) : "another request"
            switch behaviour {
            case .refuses:
                refuse(connection, target, Data("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n".utf8))
            case .keepsSilent:
                lock.withLock { asked.append(target) }
            case .relays(let port):
                lock.withLock { asked.append(target) }
                relay(connection, to: port)
            }
        }
    }

    private func socks5(_ connection: NWConnection) {
        @Sendable func read(_ count: Int, _ next: @escaping @Sendable (Data) -> Void) {
            connection.receive(minimumIncompleteLength: count, maximumLength: count) { data, _, _, _ in
                if let data, data.count == count { next(Data(data)) } else { connection.cancel() }
            }
        }
        @Sendable func send(_ bytes: [UInt8]) { connection.send(content: Data(bytes), completion: .contentProcessed { _ in }) }
        // Its methods, then the name and password, then where to.
        read(2) { [self] greeting in
            read(Int(greeting[1])) { [self] _ in
                send([5, 2])
                read(2) { [self] name in
                    read(Int(name[1]) + 1) { [self] rest in
                        read(Int(rest[rest.count - 1])) { [self] _ in
                            send([1, 0])
                            read(5) { [self] request in
                                read(Int(request[4]) + 2) { [self] target in
                                    let host = String(decoding: target.dropLast(2), as: UTF8.self)
                                    let port = Int(target[target.count - 2]) << 8 | Int(target[target.count - 1])
                                    refuse(connection, "\(host):\(port)", Data([5, 2, 0, 1, 0, 0, 0, 0, 0, 0]))
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

extension NWListener {
    /// Starts it and gives its port.
    fileprivate func started() async throws -> UInt16 {
        try await withCheckedThrowingContinuation { (started: CheckedContinuation<Void, any Error>) in
            stateUpdateHandler = { [self] state in
                switch state {
                case .ready: started.resume()
                case .failed(let error): started.resume(throwing: error)
                default: return
                }
                stateUpdateHandler = nil
            }
            start(queue: .global())
        }
        return port!.rawValue
    }
}
#endif
