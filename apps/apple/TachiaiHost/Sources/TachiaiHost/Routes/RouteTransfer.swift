import Darwin
import Dispatch
import Foundation
import Network
import TachiaiCore

// Sending a route to another device (#2041, route-transfer.md): the
// connections, the Bonjour advertisement and browsing, and the timers around
// the shared core, which defines every message, check and count (Android's
// RouteTransfer.kt and AndroidRouteTransfer.kt). The code, the
// configuration, the QR text and the bytes on the wire are never logged;
// nothing here keeps them after an attempt.

/// Resumes a continuation once, whichever callback comes first.
/// A step's timeout, which the connection's handlers cancel when the step
/// ends first. `DispatchWorkItem` is thread-safe but not marked `Sendable`.
final class RouteTransferTimeout: @unchecked Sendable {
    let item: DispatchWorkItem

    init(_ run: @escaping @Sendable () -> Void) { item = DispatchWorkItem(block: run) }

    func cancel() { item.cancel() }
}

final class RouteTransferOnce<Value: Sendable>: @unchecked Sendable {
    private let lock = NSLock()
    private var continuation: CheckedContinuation<Value, Never>?

    init(_ continuation: CheckedContinuation<Value, Never>) { self.continuation = continuation }

    func resume(_ value: Value) { take()?.resume(returning: value) }

    private func take() -> CheckedContinuation<Value, Never>? {
        lock.withLock {
            defer { continuation = nil }
            return continuation
        }
    }
}

/// Why a connection's frames stopped.
enum RouteTransferChannelError: Error {
    /// The other side declared a message longer than a frame holds.
    case oversized
    /// A step took longer than the step timeout.
    case timedOut
    /// The connection closed or failed.
    case closed
}

/// The TCP parameters of every route transfer connection, listener and
/// browser: on the local network, never peer to peer.
func routeTransferParameters() -> NWParameters {
    let tcp = NWProtocolTCP.Options()
    tcp.noDelay = true
    let parameters = NWParameters(tls: nil, tcp: tcp)
    parameters.includePeerToPeer = false
    return parameters
}

/// Whether Network refused for the Local Network permission
/// (`kDNSServiceErr_PolicyDenied`).
func routeTransferPolicyDenied(_ error: NWError) -> Bool {
    if case .dns(let code) = error { return code == -65570 }
    return false
}

/// One connection's frames: the core frames and scans them; each read has the
/// step timeout as its deadline, however slowly its bytes arrive.
final class RouteTransferChannel: @unchecked Sendable {
    /// How opening the connection ended.
    enum Opened: Sendable, Equatable {
        case ready, failed
        /// Local network access is off for the app.
        case localNetworkDenied
    }

    private static let prefix = 4

    private let connection: NWConnection
    private let stepTimeoutMs: Int64
    private let queue: DispatchQueue

    init(_ connection: NWConnection, stepTimeoutMs: Int64, queue: DispatchQueue) {
        self.connection = connection
        self.stepTimeoutMs = stepTimeoutMs
        self.queue = queue
    }

    private func deadline() -> DispatchTime { .now() + .milliseconds(Int(stepTimeoutMs)) }

    /// Starts the connection and waits, at most one step, until it is ready.
    /// A refused connection fails at once. One waiting for local network
    /// access, which iOS may be asking the user for, waits until the step
    /// ends.
    func open() async -> Opened {
        let connection = connection
        let queue = queue
        let deadline = deadline()
        return await withCheckedContinuation { (opened: CheckedContinuation<Opened, Never>) in
            let once = RouteTransferOnce(opened)
            let late = RouteTransferTimeout { [weak connection] in
                once.resume(connection?.currentPath?.unsatisfiedReason == .localNetworkDenied ? .localNetworkDenied : .failed)
            }
            connection.stateUpdateHandler = { [weak connection] state in
                switch state {
                case .ready:
                    late.cancel()
                    once.resume(.ready)
                case .waiting:
                    guard connection?.currentPath?.unsatisfiedReason != .localNetworkDenied else { return }
                    late.cancel()
                    once.resume(.failed)
                case .failed, .cancelled:
                    late.cancel()
                    once.resume(.failed)
                default: break
                }
            }
            queue.asyncAfter(deadline: deadline, execute: late.item)
            connection.start(queue: queue)
        }
    }

    func write(_ message: Data) async throws {
        let frame = try routeTransferFrame(message: message)
        let connection = connection
        let sent: Result<Void, RouteTransferChannelError> = await withCheckedContinuation { done in
            connection.send(
                content: frame,
                completion: .contentProcessed { error in done.resume(returning: error == nil ? .success(()) : .failure(.closed)) })
        }
        try sent.get()
    }

    func read() async throws -> Data {
        let deadline = deadline()
        var buffer = Data()
        while true {
            switch routeTransferFrameScan(buffer: buffer) {
            case .complete(let length):
                return buffer.subdata(in: Self.prefix..<(Self.prefix + Int(length)))
            case .oversized:
                throw RouteTransferChannelError.oversized
            case .incomplete(let needed):
                guard DispatchTime.now() < deadline else { throw RouteTransferChannelError.timedOut }
                // At most what the frame still needs, so nothing of a
                // following frame is taken.
                buffer.append(try await receive(Int(needed), by: deadline))
            }
        }
    }

    /// Some bytes, at most `most`, before `deadline`; the connection closes
    /// when none came by then.
    private func receive(_ most: Int, by deadline: DispatchTime) async throws -> Data {
        let connection = connection
        let queue = queue
        let received: Result<Data, RouteTransferChannelError> = await withCheckedContinuation { read in
            let once = RouteTransferOnce(read)
            let late = RouteTransferTimeout { [weak connection] in
                once.resume(.failure(.timedOut))
                connection?.cancel()
            }
            queue.asyncAfter(deadline: deadline, execute: late.item)
            connection.receive(minimumIncompleteLength: 1, maximumLength: most) { data, _, _, _ in
                late.cancel()
                if let data, !data.isEmpty { once.resume(.success(data)) } else { once.resume(.failure(.closed)) }
            }
        }
        return try received.get()
    }
}

/// Runs one session over a channel until it ends: each side sends its waiting
/// message, then reads the other's. Nil when the connection or the session
/// failed (a refused or unexpected message, a timeout, the connection lost).
func runRouteTransferSession(_ session: RouteTransferSession, _ channel: RouteTransferChannel) async -> RouteTransferProgress? {
    do {
        while true {
            if routeTransferSessionState(session: session).outgoing {
                try await channel.write(try routeTransferSessionNext(session: session))
            }
            let progress = try routeTransferSessionReceive(session: session, message: try await channel.read())
            switch progress {
            case .reply, .wait: continue
            case .received:
                // The acknowledgement; the configuration arrived either way.
                if let acknowledgement = try? routeTransferSessionNext(session: session) {
                    try? await channel.write(acknowledgement)
                }
                return progress
            case .codeMismatch, .sent: return progress
            }
        }
    } catch {
        return nil
    }
}

/// How one sender attempt with one receiver ended.
enum RouteTransferSendResult: Sendable, Equatable {
    case sent, codeMismatch, failed
    /// Local network access is off for the app.
    case localNetworkDenied
}

/// `count` random bytes from the system's secure generator.
func routeTransferRandom(_ count: Int) -> Data {
    var generator = SystemRandomNumberGenerator()
    return Data((0..<count).map { _ in UInt8.random(in: .min ... .max, using: &generator) })
}

func routeTransferSeed(_ limits: RouteTransferLimits) -> Data { routeTransferRandom(Int(limits.seedBytes)) }

/// One sender attempt with one receiver. Cancelling the task closes its
/// connection.
func sendRouteTransfer(
    to endpoint: NWEndpoint, code: String, configuration: String, limits: RouteTransferLimits = routeTransferLimits()
) async -> RouteTransferSendResult {
    guard let session = try? routeTransferSenderStart(code: code, configuration: configuration, seed: routeTransferSeed(limits))
    else { return .failed }
    defer { _ = routeTransferSessionClose(session: session) }
    let connection = NWConnection(to: endpoint, using: routeTransferParameters())
    defer { connection.cancel() }
    let channel = RouteTransferChannel(
        connection, stepTimeoutMs: limits.stepTimeoutMs, queue: DispatchQueue(label: "route-transfer-send"))
    return await withTaskCancellationHandler {
        switch await channel.open() {
        case .ready: break
        case .failed: return .failed
        case .localNetworkDenied: return .localNetworkDenied
        }
        switch await runRouteTransferSession(session, channel) {
        case .sent: return .sent
        case .codeMismatch: return .codeMismatch
        default: return .failed
        }
    } onCancel: {
        connection.cancel()
    }
}

/// How sending to the receivers a sender found ended.
enum RouteTransferOutcome: Sendable, Equatable {
    case sent, codeMismatch, notFound
    /// Local network access is off for the app.
    case localNetworkDenied
}

/// The receivers a sender tries, in turn: a scanned QR code's one address, or
/// those Bonjour finds.
protocol RouteTransferCandidates: Sendable {
    /// The next receiver, waiting for one until `deadline`; nil when there is
    /// none.
    func next(by deadline: DispatchTime) async -> NWEndpoint?
    /// Local network access was refused while looking.
    var localNetworkDenied: Bool { get }
}

/// Tries at most `maxReceivers` receivers. A receiver that finds the code wrong
/// ends that receiver's attempt, so it only counts as a mismatch when no other
/// receiver took the route.
func sendRouteTransferToFirst(
    _ candidates: any RouteTransferCandidates, discoveryMs: Int64, maxReceivers: Int,
    attempt: @Sendable (NWEndpoint) async -> RouteTransferSendResult
) async -> RouteTransferOutcome {
    let deadline = DispatchTime.now() + .milliseconds(Int(discoveryMs))
    var mismatch = false
    for _ in 0..<maxReceivers {
        if Task.isCancelled { return .notFound }
        guard let endpoint = await candidates.next(by: deadline) else { break }
        switch await attempt(endpoint) {
        case .sent: return .sent
        case .codeMismatch: mismatch = true
        case .localNetworkDenied: return .localNetworkDenied
        case .failed: break
        }
    }
    if mismatch { return .codeMismatch }
    return candidates.localNetworkDenied ? .localNetworkDenied : .notFound
}

/// Receivers at known addresses, such as a scanned QR code's.
final class RouteTransferAddresses: RouteTransferCandidates, @unchecked Sendable {
    private let lock = NSLock()
    private var remaining: [NWEndpoint]

    init(_ endpoints: [NWEndpoint]) { remaining = endpoints }

    func next(by deadline: DispatchTime) async -> NWEndpoint? { take() }

    var localNetworkDenied: Bool { false }

    private func take() -> NWEndpoint? { lock.withLock { remaining.isEmpty ? nil : remaining.removeFirst() } }
}

/// The receivers Bonjour finds for the core's service type, each offered once,
/// as the sender asks for them.
final class BonjourRouteTransferCandidates: RouteTransferCandidates, @unchecked Sendable {
    private let browser: NWBrowser
    private let lock = NSLock()
    private var found: [NWEndpoint] = []
    private var offered: Set<NWEndpoint> = []
    private var ended = false
    private var denied = false

    init() {
        browser = NWBrowser(for: .bonjour(type: routeTransferDiscovery().serviceType, domain: nil), using: routeTransferParameters())
        browser.browseResultsChangedHandler = { [weak self] results, _ in self?.add(results.map(\.endpoint)) }
        browser.stateUpdateHandler = { [weak self] state in self?.changed(state) }
        browser.start(queue: DispatchQueue(label: "route-transfer-browse"))
    }

    func next(by deadline: DispatchTime) async -> NWEndpoint? {
        while !Task.isCancelled {
            let (endpoint, over) = take()
            if let endpoint { return endpoint }
            guard !over, DispatchTime.now() < deadline else { return nil }
            try? await Task.sleep(for: .milliseconds(50))
        }
        return nil
    }

    var localNetworkDenied: Bool { lock.withLock { denied } }

    func close() {
        lock.withLock { ended = true }
        browser.cancel()
    }

    private func take() -> (NWEndpoint?, Bool) {
        lock.withLock {
            guard !found.isEmpty else { return (nil, ended) }
            let endpoint = found.removeFirst()
            offered.insert(endpoint)
            return (endpoint, false)
        }
    }

    private func add(_ endpoints: [NWEndpoint]) {
        lock.withLock {
            for endpoint in endpoints where !offered.contains(endpoint) && !found.contains(endpoint) { found.append(endpoint) }
        }
    }

    private func changed(_ state: NWBrowser.State) {
        lock.withLock {
            switch state {
            case .ready: denied = false
            case .waiting(let error): denied = denied || routeTransferPolicyDenied(error)
            case .failed(let error):
                denied = denied || routeTransferPolicyDenied(error)
                ended = true
            case .cancelled: ended = true
            default: break
            }
        }
    }
}

/// The device's IPv4 address on a Wi-Fi or wired Ethernet network, for the QR
/// code; nil where it has none (a VPN's or a cellular network's address would
/// not reach the other device).
func routeTransferLanAddress() async -> String? {
    let monitor = NWPathMonitor()
    let names: [String] = await withCheckedContinuation { named in
        let once = RouteTransferOnce(named)
        monitor.pathUpdateHandler = { path in
            once.resume(path.availableInterfaces.filter { $0.type == .wifi || $0.type == .wiredEthernet }.map(\.name))
        }
        monitor.start(queue: DispatchQueue(label: "route-transfer-path"))
    }
    monitor.cancel()
    return routeTransferIPv4Address(on: names)
}

/// The first usable IPv4 address of the first of `names` that has one.
private func routeTransferIPv4Address(on names: [String]) -> String? {
    var first: UnsafeMutablePointer<ifaddrs>?
    guard getifaddrs(&first) == 0 else { return nil }
    defer { freeifaddrs(first) }
    for name in names {
        var cursor = first
        while let entry = cursor {
            cursor = entry.pointee.ifa_next
            let flags = Int32(bitPattern: entry.pointee.ifa_flags)
            guard String(cString: entry.pointee.ifa_name) == name, flags & IFF_UP != 0, flags & IFF_LOOPBACK == 0,
                let address = entry.pointee.ifa_addr, address.pointee.sa_family == sa_family_t(AF_INET)
            else { continue }
            var ipv4 = address.withMemoryRebound(to: sockaddr_in.self, capacity: 1) { $0.pointee.sin_addr }
            let bytes = withUnsafeBytes(of: ipv4) { Array($0) }
            // Not an unspecified or link-local (169.254/16) address.
            if bytes == [0, 0, 0, 0] || (bytes[0] == 169 && bytes[1] == 254) { continue }
            var text = [CChar](repeating: 0, count: Int(INET_ADDRSTRLEN))
            guard inet_ntop(AF_INET, &ipv4, &text, socklen_t(text.count)) != nil else { continue }
            return String(decoding: text.prefix { $0 != 0 }.map { UInt8(bitPattern: $0) }, as: UTF8.self)
        }
    }
    return nil
}

/// One open Receive screen's listener: accepts one connection at a time, runs
/// its attempt against the core's Receive, renews the code when its life ends
/// and stops when a configuration arrives, the wrong codes run out or `close`
/// is called. Its callbacks come from its own queue; `onReceived` gets the
/// configuration exactly as sent, once, for the import preview.
final class RouteTransferReceiver: @unchecked Sendable {
    /// What the Receive screen shows. It holds the code to display, so it
    /// prints no fields.
    struct View: Sendable, Redacted {
        let code: String?
        let state: RouteTransferReceiveState
    }

    /// Why it stopped listening by itself.
    enum Failure: Error, Sendable, Equatable {
        /// It could not listen or advertise.
        case unavailable
        /// Local network access is off for the app.
        case localNetworkDenied
    }

    private let lock = NSLock()
    private let queue = DispatchQueue(label: "route-transfer-receive")
    private let limits: RouteTransferLimits
    private let receive: RouteTransferReceive
    private let listener: NWListener
    private let onView: @Sendable (View) -> Void
    private let onReceived: @Sendable (String) -> Void
    private let onFailed: @Sendable (Failure) -> Void
    private var starting: RouteTransferOnce<Result<UInt16, Failure>>?
    private var listening = false
    private var closed = false
    private var attempt: NWConnection?
    private var renewal: DispatchWorkItem?
    private var codeShownAt = DispatchTime.now()
    private var listenerPort: UInt16 = 0

    /// Listens on `host` (any address when nil) at a port the system picks,
    /// advertised as `service` when given.
    init(
        limits: RouteTransferLimits = routeTransferLimits(), host: NWEndpoint.Host? = nil,
        service: NWListener.Service? = nil, onView: @escaping @Sendable (View) -> Void,
        onReceived: @escaping @Sendable (String) -> Void, onFailed: @escaping @Sendable (Failure) -> Void = { _ in }
    ) throws {
        self.limits = limits
        self.onView = onView
        self.onReceived = onReceived
        self.onFailed = onFailed
        receive = try routeTransferReceiveStart(seed: routeTransferSeed(limits))
        let parameters = routeTransferParameters()
        if let host { parameters.requiredLocalEndpoint = .hostPort(host: host, port: .any) }
        listener = try NWListener(using: parameters)
        listener.service = service
    }

    /// The Receive's advertisement: the core's service type, an instance name
    /// of Tachiai and 12 random hex digits, and no TXT data.
    static func service() -> NWListener.Service {
        let name = "Tachiai " + routeTransferRandom(6).map { String(format: "%02x", $0) }.joined()
        return NWListener.Service(name: name, type: routeTransferDiscovery().serviceType)
    }

    /// The port it listens on, once started.
    var port: UInt16 { lock.withLock { listenerPort } }

    /// Starts listening and shows the first code: the port, or why it could
    /// not.
    func start() async -> Result<UInt16, Failure> {
        let result: Result<UInt16, Failure> = await withCheckedContinuation { started in
            begin(RouteTransferOnce(started))
        }
        if case .success = result {
            listened()
            publish()
        }
        return result
    }

    private func begin(_ started: RouteTransferOnce<Result<UInt16, Failure>>) {
        // Closed before it started: a cancelled listener may never report.
        guard lock.withLock({ () -> Bool in
            if !closed { starting = started }
            return !closed
        }) else { return started.resume(.failure(.unavailable)) }
        listener.stateUpdateHandler = { [weak self] in self?.changed($0) }
        listener.newConnectionHandler = { [weak self] in self?.accept($0) }
        listener.start(queue: queue)
    }

    private func listened() { lock.withLock { codeShown() } }

    func view() -> View {
        lock.withLock { View(code: try? revealRouteTransferCode(receive: receive), state: routeTransferReceiveState(receive: receive)) }
    }

    private func publish() {
        let view = view()
        if !isClosed() { onView(view) }
    }

    private func isClosed() -> Bool { lock.withLock { closed } }

    private func changed(_ state: NWListener.State) {
        switch state {
        case .ready:
            let port = listener.port?.rawValue ?? 0
            lock.withLock {
                listenerPort = port
                listening = port != 0
            }
            takeStarting()?.resume(port == 0 ? .failure(.unavailable) : .success(port))
        case .waiting(let error):
            if routeTransferPolicyDenied(error) { failed(.localNetworkDenied) }
        case .failed(let error):
            failed(routeTransferPolicyDenied(error) ? .localNetworkDenied : .unavailable)
        case .cancelled:
            takeStarting()?.resume(.failure(.unavailable))
        default: break
        }
    }

    /// Stops listening; reports it unless it was closed or stopped already.
    private func failed(_ failure: Failure) {
        let (started, report): (RouteTransferOnce<Result<UInt16, Failure>>?, Bool) = lock.withLock {
            defer {
                starting = nil
                listening = false
            }
            return (starting, starting == nil && listening && !closed)
        }
        stopListening()
        started?.resume(.failure(failure))
        if report { onFailed(failure) }
    }

    private func accept(_ connection: NWConnection) {
        guard let session = take(connection) else { return connection.cancel() }
        publish()
        Task { await self.run(connection, session) }
    }

    /// The session for an accepted connection, or nil to close it at once.
    private func take(_ connection: NWConnection) -> RouteTransferSession? {
        lock.withLock {
            guard !closed, routeTransferReceiveAccepts(receive: receive),
                let session = try? routeTransferReceiveSession(receive: receive)
            else { return nil }
            attempt = connection
            return session
        }
    }

    private func run(_ connection: NWConnection, _ session: RouteTransferSession) async {
        let channel = RouteTransferChannel(connection, stepTimeoutMs: limits.stepTimeoutMs, queue: queue)
        if await channel.open() == .ready { _ = await runRouteTransferSession(session, channel) }
        connection.cancel()
        guard let ended = end(session) else {
            _ = routeTransferSessionClose(session: session)
            return
        }
        switch ended.phase {
        case .done:
            let configuration = try? revealRouteTransferConfiguration(session: session)
            _ = routeTransferSessionClose(session: session)
            stopListening()
            publish()
            if let configuration { onReceived(configuration) }
        case .exhausted:
            stopListening()
            publish()
        case .listening:
            lock.withLock {
                if ended.codeMismatched {
                    codeShown()
                } else if codeExpired() {
                    _ = renew()
                }
            }
            publish()
        case .closed: break
        }
    }

    /// Records how the attempt ended; nil once closed.
    private func end(_ session: RouteTransferSession) -> RouteTransferReceiveState? {
        lock.withLock {
            attempt = nil
            return closed ? nil : try? routeTransferReceiveEnd(receive: receive, session: session)
        }
    }

    // Under the lock: a new code is showing; renew it when its life ends.
    private func codeShown() {
        codeShownAt = .now()
        renewal?.cancel()
        let renewal = DispatchWorkItem { [weak self] in self?.renewWhenDue() }
        self.renewal = renewal
        queue.asyncAfter(deadline: codeShownAt + .milliseconds(Int(limits.codeLifeMs)), execute: renewal)
    }

    private func renewWhenDue() {
        if lock.withLock({ !closed && codeExpired() && renew() }) { publish() }
    }

    // Under the lock.
    private func codeExpired() -> Bool {
        DispatchTime.now().uptimeNanoseconds - codeShownAt.uptimeNanoseconds >= UInt64(limits.codeLifeMs) * 1_000_000
    }

    // Under the lock. An attempt accepted but not yet ended keeps the code;
    // its end renews it when due.
    private func renew() -> Bool {
        guard (try? routeTransferReceiveRenewCode(receive: receive)) != nil else { return false }
        codeShown()
        return true
    }

    /// Stops listening, which withdraws the advertisement too.
    private func stopListening() {
        lock.withLock {
            listening = false
            renewal?.cancel()
            renewal = nil
        }
        listener.cancel()
    }

    func close() {
        let (first, attempt) = closing()
        guard first else { return }
        listener.cancel()
        attempt?.cancel()
        takeStarting()?.resume(.failure(.unavailable))
    }

    /// Marks it closed: whether it was open, and the attempt being checked.
    private func closing() -> (first: Bool, attempt: NWConnection?) {
        lock.withLock {
            guard !closed else { return (false, nil) }
            closed = true
            listening = false
            renewal?.cancel()
            renewal = nil
            _ = routeTransferReceiveClose(receive: receive)
            defer { attempt = nil }
            return (true, attempt)
        }
    }

    private func takeStarting() -> RouteTransferOnce<Result<UInt16, Failure>>? {
        lock.withLock {
            defer { starting = nil }
            return starting
        }
    }
}
