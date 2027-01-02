#if canImport(Network)
import Foundation
import Network
import TachiaiCore
@testable import TachiaiHost
import XCTest

/// The Swift driver around the real core (#2041), as Android's
/// `RouteTransferTest`: a sender and a Receive over loopback connections.
final class RouteTransferTests: XCTestCase {
    private let configuration = """
        [Interface]
        PrivateKey = CANARY-key=
        Address = 10.0.0.2/32

        [Peer]
        PublicKey = peer=
        Endpoint = 203.0.113.7:51820
        AllowedIPs = 0.0.0.0/0

        """
    private let opened = Opened()

    override func tearDown() { opened.close() }

    /// A Receive on loopback, not advertised, with what it shows.
    private func receive(_ limits: RouteTransferLimits = routeTransferLimits()) async throws -> (RouteTransferReceiver, Shown) {
        let shown = Shown()
        let receiver = try RouteTransferReceiver(
            limits: limits, host: .ipv4(.loopback), onView: { shown.add($0) }, onReceived: { shown.add(received: $0) })
        opened.keep(receiver)
        guard case .success = await receiver.start() else {
            XCTFail("It did not listen")
            throw CancellationError()
        }
        return (receiver, shown)
    }

    private func endpoint(_ port: UInt16) -> NWEndpoint { .hostPort(host: .ipv4(.loopback), port: NWEndpoint.Port(rawValue: port)!) }

    private func send(
        _ receiver: RouteTransferReceiver, _ code: String, _ limits: RouteTransferLimits = routeTransferLimits()
    ) async -> RouteTransferSendResult {
        await sendRouteTransfer(to: endpoint(receiver.port), code: code, configuration: configuration, limits: limits)
    }

    /// The next view that `check` takes, within 10 s; those before it are
    /// passed over.
    private func view(
        _ shown: Shown, file: StaticString = #filePath, line: UInt = #line, _ check: (RouteTransferReceiver.View) -> Bool
    ) async throws -> RouteTransferReceiver.View {
        let end = Date().addingTimeInterval(10)
        while Date() < end {
            if let view = shown.next(where: check) { return view }
            try await Task.sleep(for: .milliseconds(5))
        }
        XCTFail("No matching Receive view", file: file, line: line)
        throw CancellationError()
    }

    private func shownCode(_ view: RouteTransferReceiver.View) throws -> String { try XCTUnwrap(view.code) }

    private func wrongCode(_ code: String) -> String { ["2222", "3333"].first { $0 != code }! }

    private func received(_ shown: Shown, within seconds: Double = 10) async -> String? {
        let end = Date().addingTimeInterval(seconds)
        while Date() < end {
            if let configuration = shown.configuration { return configuration }
            try? await Task.sleep(for: .milliseconds(5))
        }
        return nil
    }

    // MARK: A sender and a Receive

    func testTheShownCodeSendsTheConfigurationExactlyAsGiven() async throws {
        let (receiver, shown) = try await receive()
        let code = try shownCode(try await view(shown) { $0.code != nil })
        XCTAssertEqual(code.uppercased(), code)
        let result = await send(receiver, code.lowercased())
        XCTAssertEqual(result, .sent)
        let configuration = await received(shown)
        XCTAssertEqual(configuration, self.configuration)
        let done = try await view(shown) { $0.state.phase == .done }
        XCTAssertNil(done.code)
        // It stopped listening.
        let again = await send(receiver, code)
        XCTAssertEqual(again, .failed)
        XCTAssertFalse(String(describing: receiver.view()).contains(code))
    }

    func testAWrongCodeShowsANewCodeAndTheSenderMayTryAgainAtOnce() async throws {
        let (receiver, shown) = try await receive()
        let first = try shownCode(try await view(shown) { $0.code != nil })
        let wrong = await send(receiver, wrongCode(first))
        XCTAssertEqual(wrong, .codeMismatch)
        let mismatched = try await view(shown) { $0.state.codeMismatched && !$0.state.checking }
        XCTAssertEqual(mismatched.state.wrongCodes, 1)
        let second = try shownCode(mismatched)
        XCTAssertNotEqual(first, second)
        let right = await send(receiver, second)
        XCTAssertEqual(right, .sent)
        let configuration = await received(shown)
        XCTAssertEqual(configuration, self.configuration)
    }

    func testFiveWrongCodesStopTheReceive() async throws {
        let (receiver, shown) = try await receive()
        let most = Int(routeTransferLimits().maxWrongCodes)
        var code = try shownCode(try await view(shown) { $0.code != nil })
        for wrong in 1..<most {
            let result = await send(receiver, wrongCode(code))
            XCTAssertEqual(result, .codeMismatch)
            code = try shownCode(try await view(shown) { Int($0.state.wrongCodes) == wrong && !$0.state.checking })
        }
        let last = await send(receiver, wrongCode(code))
        XCTAssertEqual(last, .codeMismatch)
        let exhausted = try await view(shown) { $0.state.phase == .exhausted }
        XCTAssertNil(exhausted.code)
        XCTAssertEqual(Int(exhausted.state.wrongCodes), most)
        // Not even the last code works: it no longer listens.
        let after = await send(receiver, code)
        XCTAssertEqual(after, .failed)
        let configuration = await received(shown, within: 0.2)
        XCTAssertNil(configuration)
    }

    func testASilentConnectionTimesOutAndKeepsTheCode() async throws {
        var limits = routeTransferLimits()
        limits.stepTimeoutMs = 1_000
        let (receiver, shown) = try await receive(limits)
        let code = try shownCode(try await view(shown) { $0.code != nil })
        let silent = RawClient(port: receiver.port)
        defer { silent.leave() }
        _ = try await view(shown) { $0.state.checking }
        // A second connection while one is checked closes at once.
        let other = RawClient(port: receiver.port)
        let refused = await other.read()
        XCTAssertEqual(refused, "")
        let settled = try await view(shown) { !$0.state.checking }
        XCTAssertEqual(settled.code, code)
        XCTAssertEqual(settled.state.wrongCodes, 0)
        XCTAssertFalse(settled.state.codeMismatched)
        // The receiver sent its first message, then closed.
        let first = await silent.read()
        XCTAssertFalse(first.isEmpty)
        let result = await send(receiver, code, limits)
        XCTAssertEqual(result, .sent)
        let configuration = await received(shown)
        XCTAssertEqual(configuration, self.configuration)
    }

    func testASenderTimesOutOnASilentReceiver() async throws {
        let peer = try Peer()
        let port = try await peer.start()
        defer { peer.stop() }
        var limits = routeTransferLimits()
        limits.stepTimeoutMs = 300
        let started = Date()
        let result = await sendRouteTransfer(to: endpoint(port), code: "AB3X", configuration: configuration, limits: limits)
        XCTAssertEqual(result, .failed)
        XCTAssertLessThan(Date().timeIntervalSince(started), 5)
    }

    func testTheCodeIsRenewedWhenItsLifeEnds() async throws {
        var limits = routeTransferLimits()
        limits.codeLifeMs = 300
        let (receiver, shown) = try await receive(limits)
        let first = try shownCode(try await view(shown) { $0.code != nil })
        let renewed = try await view(shown) { $0.code != nil && $0.code != first }
        XCTAssertFalse(renewed.state.codeMismatched)
        XCTAssertEqual(renewed.state.wrongCodes, 0)
        let result = await send(receiver, try shownCode(renewed))
        XCTAssertEqual(result, .sent)
    }

    func testClosingStopsListening() async throws {
        let (receiver, shown) = try await receive()
        let code = try shownCode(try await view(shown) { $0.code != nil })
        receiver.close()
        let result = await send(receiver, code)
        XCTAssertEqual(result, .failed)
        XCTAssertNil(receiver.view().code)
    }

    func testAViewPrintsNoCode() async throws {
        let (receiver, shown) = try await receive()
        let shownView = try await view(shown) { $0.code != nil }
        let code = try shownCode(shownView)
        XCTAssertFalse(String(describing: shownView).contains(code))
        XCTAssertFalse(String(reflecting: shownView).contains(code))
        XCTAssertFalse(String(describing: receiver.view()).contains(code))
    }

    // MARK: Frames

    /// Both ends of a connection to `peer`, open: the client's channel, and
    /// the accepted connection with its own channel.
    private func channels(
        _ peer: Peer, stepTimeoutMs: Int64
    ) async throws -> (reader: RouteTransferChannel, writer: RouteTransferChannel, accepted: NWConnection) {
        let port = try await peer.start()
        let client = NWConnection(to: endpoint(port), using: .tcp)
        opened.keep(client)
        let reader = RouteTransferChannel(client, stepTimeoutMs: stepTimeoutMs, queue: DispatchQueue(label: "route-transfer-client"))
        let ready = await reader.open()
        XCTAssertEqual(ready, .ready)
        let accepted = try await peer.accepted()
        let writer = RouteTransferChannel(accepted, stepTimeoutMs: 2_000, queue: DispatchQueue(label: "route-transfer-peer-writer"))
        let started = await writer.open()
        XCTAssertEqual(started, .ready)
        return (reader, writer, accepted)
    }

    func testAFrameLongerThanTheLimitIsRefused() async throws {
        let peer = try Peer()
        defer { peer.stop() }
        let (channel, _, accepted) = try await channels(peer, stepTimeoutMs: 2_000)
        accepted.send(content: Data([0, 1, 0, 1]), completion: .idempotent)
        do {
            _ = try await channel.read()
            XCTFail("An oversized frame was read")
        } catch RouteTransferChannelError.oversized {}
    }

    func testAStepHasOneDeadlineHoweverSlowlyItsBytesArrive() async throws {
        let peer = try Peer()
        defer { peer.stop() }
        let (channel, _, accepted) = try await channels(peer, stepTimeoutMs: 400)
        // A 20-byte message, one byte every 100 ms.
        accepted.send(content: Data([0, 0, 0, 20]), completion: .idempotent)
        let drip = Task {
            for _ in 0..<20 {
                accepted.send(content: Data([1]), completion: .idempotent)
                try await Task.sleep(for: .milliseconds(100))
            }
        }
        defer { drip.cancel() }
        let started = Date()
        do {
            _ = try await channel.read()
            XCTFail("A dripping frame was read")
        } catch RouteTransferChannelError.timedOut {}
        XCTAssertLessThan(Date().timeIntervalSince(started), 1.5)
    }

    func testFramesArriveWhole() async throws {
        let peer = try Peer()
        defer { peer.stop() }
        let (reader, writer, _) = try await channels(peer, stepTimeoutMs: 2_000)
        try await writer.write(Data([1, 2, 3]))
        try await writer.write(Data())
        try await writer.write(Data(repeating: 7, count: 64_000))
        let first = try await reader.read()
        XCTAssertEqual(first, Data([1, 2, 3]))
        let empty = try await reader.read()
        XCTAssertEqual(empty.count, 0)
        let long = try await reader.read()
        XCTAssertEqual(long.count, 64_000)
    }

    // MARK: Finding the receiver

    func testATypedCodeTriesReceiversInTurn() async {
        let (a, b, c, d) = (endpoint(1), endpoint(2), endpoint(3), endpoint(4))
        let tried = Tried()
        func results(_ results: RouteTransferSendResult...) -> @Sendable (NWEndpoint) async -> RouteTransferSendResult {
            let queue = Tried.Results(results)
            return { endpoint in
                tried.add(endpoint)
                return queue.next()
            }
        }
        var outcome = await sendRouteTransferToFirst(
            RouteTransferAddresses([a, b, c]), discoveryMs: 1_000, maxReceivers: 3,
            attempt: results(.failed, .codeMismatch, .sent))
        XCTAssertEqual(outcome, .sent)
        XCTAssertEqual(tried.take(), [a, b, c])
        outcome = await sendRouteTransferToFirst(
            RouteTransferAddresses([a, b]), discoveryMs: 1_000, maxReceivers: 3, attempt: results(.codeMismatch, .failed))
        XCTAssertEqual(outcome, .codeMismatch)
        _ = tried.take()
        outcome = await sendRouteTransferToFirst(RouteTransferAddresses([]), discoveryMs: 1_000, maxReceivers: 3, attempt: results())
        XCTAssertEqual(outcome, .notFound)
        // At most a few receivers.
        outcome = await sendRouteTransferToFirst(
            RouteTransferAddresses([a, b, c, d]), discoveryMs: 1_000, maxReceivers: 3,
            attempt: results(.failed, .failed, .failed))
        XCTAssertEqual(outcome, .notFound)
        XCTAssertEqual(tried.take(), [a, b, c])
        // Local network access refused ends it.
        outcome = await sendRouteTransferToFirst(
            RouteTransferAddresses([a, b]), discoveryMs: 1_000, maxReceivers: 3, attempt: results(.localNetworkDenied, .sent))
        XCTAssertEqual(outcome, .localNetworkDenied)
        XCTAssertEqual(tried.take(), [a])
        // Cancelled, it tries none.
        let sends = results(.sent)
        let cancelled = Task {
            withUnsafeCurrentTask { $0?.cancel() }
            return await sendRouteTransferToFirst(RouteTransferAddresses([a]), discoveryMs: 1_000, maxReceivers: 3, attempt: sends)
        }
        let result = await cancelled.value
        XCTAssertEqual(result, .notFound)
        XCTAssertEqual(tried.take(), [])
    }

    func testATypedCodeReachesTheRightReceiverAfterAnotherOne() async throws {
        let other = try RouteTransferReceiver(host: .ipv4(.loopback), onView: { _ in }, onReceived: { _ in })
        opened.keep(other)
        guard case .success(let otherPort) = await other.start() else { return XCTFail("It did not listen") }
        let (receiver, shown) = try await receive()
        let code = try shownCode(try await view(shown) { $0.code != nil })
        let text = self.configuration
        let outcome = await sendRouteTransferToFirst(
            RouteTransferAddresses([endpoint(otherPort), endpoint(receiver.port)]), discoveryMs: 1_000, maxReceivers: 3
        ) { endpoint in
            await sendRouteTransfer(to: endpoint, code: code, configuration: text)
        }
        XCTAssertEqual(outcome, .sent)
        let got = await received(shown)
        XCTAssertEqual(got, text)
        XCTAssertNotNil(other.view().code)
    }

    // MARK: Local network access

    /// What the system reports while it holds something back for local
    /// network access (TN3179), whether it is asking or access was refused.
    private let policyDenied = NWError.dns(-65570)

    /// A Receive whose listener starts only when the test says, with the
    /// result of starting it.
    private func awaitingReceive(
        _ access: RouteTransferAccess
    ) async throws -> (RouteTransferReceiver, Shown, Later<Result<UInt16, RouteTransferReceiver.Failure>>, Later<Bool>) {
        let shown = Shown()
        let awaited = Later<Bool>()
        let receiver = try RouteTransferReceiver(
            host: .ipv4(.loopback), access: access, listens: false, onView: { shown.add($0) },
            onReceived: { shown.add(received: $0) }, onAwaiting: { awaited.set(true) })
        opened.keep(receiver)
        let started = Later<Result<UInt16, RouteTransferReceiver.Failure>>()
        Task { started.set(await receiver.start()) }
        try await eventually("It did not start") { receiver.isStarting }
        return (receiver, shown, started, awaited)
    }

    func testReceiveWaitsThroughTheAccessAlertAndListensWhenAllowed() async throws {
        let clock = ManualClock()
        let access = RouteTransferAccess(clock: clock)
        let (receiver, shown, started, awaited) = try await awaitingReceive(access)
        receiver.changed(.waiting(policyDenied))
        try await eventually("It did not wait for access") { awaited.value == true }
        // The alert makes the app inactive; however long it stays up, Receive
        // waits.
        access.activeChanged(false)
        clock.advance(60_000)
        access.activeChanged(true)
        // Allowed: the listener goes on.
        receiver.listen()
        try await eventually("It did not listen") { started.value != nil }
        guard case .success = started.value else { return XCTFail("It did not listen") }
        clock.advance(RouteTransferAccess.answeredMs)
        let shownView = try await view(shown) { $0.code != nil }
        XCTAssertEqual(shownView.state.phase, .listening)
    }

    func testReceiveShowsAccessRefusedInTheAlert() async throws {
        let clock = ManualClock()
        let access = RouteTransferAccess(clock: clock)
        let (receiver, _, started, _) = try await awaitingReceive(access)
        receiver.changed(.waiting(policyDenied))
        access.activeChanged(false)
        access.activeChanged(true)
        clock.advance(RouteTransferAccess.answeredMs - 1)
        try await Task.sleep(for: .milliseconds(100))
        XCTAssertNil(started.value)
        clock.advance(1)
        try await eventually("It did not stop") { started.value != nil }
        XCTAssertEqual(started.value, .failure(.localNetworkDenied))
    }

    func testReceiveShowsAccessRefusedEarlier() async throws {
        let clock = ManualClock()
        let access = RouteTransferAccess(clock: clock)
        let (receiver, _, started, _) = try await awaitingReceive(access)
        receiver.changed(.waiting(policyDenied))
        // No alert makes the app inactive.
        clock.advance(RouteTransferAccess.alertMs - 1)
        try await Task.sleep(for: .milliseconds(100))
        XCTAssertNil(started.value)
        clock.advance(1)
        try await eventually("It did not stop") { started.value != nil }
        XCTAssertEqual(started.value, .failure(.localNetworkDenied))
    }

    /// Sending to the receivers a browser finds, with the outcome.
    private func awaitingSend(
        _ access: RouteTransferAccess, discoveryMs: Int64
    ) -> (BonjourRouteTransferCandidates, Later<RouteTransferOutcome>) {
        let candidates = BonjourRouteTransferCandidates(access: access, browsing: false)
        candidates.changed(.waiting(policyDenied))
        let outcome = Later<RouteTransferOutcome>()
        Task {
            outcome.set(await sendRouteTransferToFirst(candidates, discoveryMs: discoveryMs, maxReceivers: 3) { _ in .sent })
        }
        return (candidates, outcome)
    }

    func testSendWaitsThroughTheAccessAlertAndSendsWhenAllowed() async throws {
        let clock = ManualClock()
        let access = RouteTransferAccess(clock: clock)
        let (candidates, outcome) = awaitingSend(access, discoveryMs: 200)
        access.activeChanged(false)
        // Longer than the discovery window: it does not run meanwhile.
        try await Task.sleep(for: .milliseconds(500))
        clock.advance(60_000)
        XCTAssertNil(outcome.value)
        access.activeChanged(true)
        candidates.changed(.ready)
        candidates.add([endpoint(1)])
        try await eventually("It did not send") { outcome.value != nil }
        XCTAssertEqual(outcome.value, .sent)
        candidates.close()
    }

    func testSendShowsAccessRefusedInTheAlert() async throws {
        let clock = ManualClock()
        let access = RouteTransferAccess(clock: clock)
        let (candidates, outcome) = awaitingSend(access, discoveryMs: 200)
        access.activeChanged(false)
        access.activeChanged(true)
        clock.advance(RouteTransferAccess.answeredMs - 1)
        try await Task.sleep(for: .milliseconds(400))
        XCTAssertNil(outcome.value)
        clock.advance(1)
        try await eventually("It did not stop") { outcome.value != nil }
        XCTAssertEqual(outcome.value, .localNetworkDenied)
        candidates.close()
    }

    func testSendShowsAccessRefusedEarlier() async throws {
        let clock = ManualClock()
        let access = RouteTransferAccess(clock: clock)
        let (candidates, outcome) = awaitingSend(access, discoveryMs: 200)
        clock.advance(RouteTransferAccess.alertMs - 1)
        try await Task.sleep(for: .milliseconds(400))
        XCTAssertNil(outcome.value)
        clock.advance(1)
        try await eventually("It did not stop") { outcome.value != nil }
        XCTAssertEqual(outcome.value, .localNetworkDenied)
        candidates.close()
    }

    /// A scanned QR code's connection: held back for access, it waits
    /// through the alert, and its step starts again once allowed.
    func testAScannedAddressWaitsThroughTheAccessAlert() async throws {
        let clock = ManualClock()
        let access = RouteTransferAccess(clock: clock)
        let queue = DispatchQueue(label: "route-transfer-opening")
        let allowed = RouteTransferOpening(stepMs: 200, queue: queue, access: access) { true }
        let opened = Later<RouteTransferChannel.Opened>()
        Task { opened.set(await allowed.result()) }
        allowed.begin()
        allowed.changed(.waiting(.posix(.ENETDOWN)))
        access.activeChanged(false)
        try await Task.sleep(for: .milliseconds(500))
        XCTAssertNil(opened.value)
        access.activeChanged(true)
        allowed.changed(.preparing)
        allowed.changed(.ready)
        try await eventually("It did not open") { opened.value != nil }
        XCTAssertEqual(opened.value, .ready)

        let refused = RouteTransferOpening(stepMs: 200, queue: queue, access: access) { true }
        let denied = Later<RouteTransferChannel.Opened>()
        Task { denied.set(await refused.result()) }
        refused.begin()
        refused.changed(.waiting(.posix(.ENETDOWN)))
        clock.advance(RouteTransferAccess.alertMs)
        try await eventually("It did not stop") { denied.value != nil }
        XCTAssertEqual(denied.value, .localNetworkDenied)
    }
}

/// A value set later, from any queue.
private final class Later<Value: Sendable>: @unchecked Sendable {
    private let lock = NSLock()
    private var stored: Value?

    var value: Value? { lock.withLock { stored } }

    func set(_ value: Value) { lock.withLock { stored = value } }
}

/// A clock the test advances; nothing it runs happens by itself.
private final class ManualClock: RouteTransferClock, @unchecked Sendable {
    private let lock = NSLock()
    private var now = 0
    private var due: [(at: Int, timeout: RouteTransferTimeout)] = []

    func after(milliseconds: Int, _ run: @escaping @Sendable () -> Void) -> RouteTransferTimeout {
        let timeout = RouteTransferTimeout(run)
        lock.withLock { due.append((now + milliseconds, timeout)) }
        return timeout
    }

    func advance(_ milliseconds: Int) {
        let ready: [RouteTransferTimeout] = lock.withLock {
            now += milliseconds
            let ready = due.filter { $0.at <= now }.map { $0.timeout }
            due.removeAll { $0.at <= now }
            return ready
        }
        for timeout in ready where !timeout.item.isCancelled { timeout.item.perform() }
    }
}

/// What a Receive showed and received, from its queue.
private final class Shown: @unchecked Sendable {
    private let lock = NSLock()
    private var views: [RouteTransferReceiver.View] = []
    /// The first view not yet passed over.
    private var cursor = 0
    private var received: String?

    func add(_ view: RouteTransferReceiver.View) { lock.withLock { views.append(view) } }
    func add(received configuration: String) { lock.withLock { received = configuration } }

    var configuration: String? { lock.withLock { received } }

    /// The first view since the last one taken that `check` takes; those
    /// before it are passed over.
    func next(where check: (RouteTransferReceiver.View) -> Bool) -> RouteTransferReceiver.View? {
        lock.withLock {
            while cursor < views.count {
                let view = views[cursor]
                cursor += 1
                if check(view) { return view }
            }
            return nil
        }
    }
}

/// What a test opened, closed when it ends.
private final class Opened: @unchecked Sendable {
    private let lock = NSLock()
    private var receivers: [RouteTransferReceiver] = []
    private var connections: [NWConnection] = []

    func keep(_ receiver: RouteTransferReceiver) { lock.withLock { receivers.append(receiver) } }
    func keep(_ connection: NWConnection) { lock.withLock { connections.append(connection) } }

    func close() {
        let (receivers, connections) = lock.withLock { (self.receivers, self.connections) }
        receivers.forEach { $0.close() }
        connections.forEach { $0.cancel() }
    }
}

/// The receivers an attempt was given, in turn.
private final class Tried: @unchecked Sendable {
    private let lock = NSLock()
    private var endpoints: [NWEndpoint] = []

    func add(_ endpoint: NWEndpoint) { lock.withLock { endpoints.append(endpoint) } }

    func take() -> [NWEndpoint] {
        lock.withLock {
            defer { endpoints = [] }
            return endpoints
        }
    }

    /// Each attempt's result, in turn.
    final class Results: @unchecked Sendable {
        private let lock = NSLock()
        private var remaining: [RouteTransferSendResult]

        init(_ results: [RouteTransferSendResult]) { remaining = results }

        func next() -> RouteTransferSendResult { lock.withLock { remaining.removeFirst() } }
    }
}

/// A loopback listener that accepts connections and does nothing with them
/// but what a test does.
private final class Peer: @unchecked Sendable {
    private let queue = DispatchQueue(label: "route-transfer-test-peer")
    private let listener: NWListener
    private let lock = NSLock()
    private var connections: [NWConnection] = []

    init() throws {
        let parameters = NWParameters.tcp
        parameters.requiredLocalEndpoint = .hostPort(host: .ipv4(.loopback), port: .any)
        listener = try NWListener(using: parameters)
    }

    func start() async throws -> UInt16 {
        listener.newConnectionHandler = { [self] connection in
            lock.withLock { connections.append(connection) }
        }
        try await withCheckedThrowingContinuation { (started: CheckedContinuation<Void, any Error>) in
            listener.stateUpdateHandler = { [listener] state in
                switch state {
                case .ready: started.resume()
                case .failed(let error): started.resume(throwing: error)
                default: return
                }
                listener.stateUpdateHandler = nil
            }
            listener.start(queue: queue)
        }
        return listener.port!.rawValue
    }

    /// The first connection accepted, not started, within 10 s.
    func accepted() async throws -> NWConnection {
        let end = Date().addingTimeInterval(10)
        while Date() < end {
            if let connection = first() { return connection }
            try await Task.sleep(for: .milliseconds(5))
        }
        XCTFail("Nothing connected")
        throw CancellationError()
    }

    private func first() -> NWConnection? { lock.withLock { connections.first } }

    func stop() {
        listener.cancel()
        for connection in lock.withLock({ connections }) { connection.cancel() }
    }
}
#endif
