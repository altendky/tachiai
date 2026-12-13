#if canImport(Network)
import Foundation
import Network

/// A small HTTP/1.1 server that only this device reaches: it listens on
/// 127.0.0.1 at a port the system picks, and answers GET requests that name
/// that address. Everything runs on `queue`.
final class LoopbackServer: @unchecked Sendable {
    typealias Handler = (_ path: String, _ answer: Answer) -> Void

    /// One of the player's connections, also read while a request is answered:
    /// that is how the player is seen to leave.
    private final class Connection: @unchecked Sendable {
        let link: NWConnection
        var received = Data()
        /// The answer under way. A refusal stays, so that nothing follows it.
        var answer: Answer?
        /// Since when it waits for a request.
        var idle = DispatchTime.now()

        init(_ link: NWConnection) { self.link = link }
    }

    private static let requestBytes = 32_768

    private let queue: DispatchQueue
    private let handler: Handler
    private let most: Int
    private let idleMs: Int
    private var listener: NWListener?
    private var connections: [ObjectIdentifier: Connection] = [:]
    private var starting: CheckedContinuation<Void, any Error>?
    private(set) var port: UInt16 = 0
    /// Called when it stopped listening by itself.
    var failed: (() -> Void)?

    /// Keeps at most `connections`, and each for `idleMs` without a request.
    init(queue: DispatchQueue, connections: Int = 32, idleMs: Int = 30_000, handler: @escaping Handler) {
        self.queue = queue
        most = connections
        self.idleMs = idleMs
        self.handler = handler
    }

    func start() async throws {
        try await withCheckedThrowingContinuation { (started: CheckedContinuation<Void, any Error>) in
            queue.async { [self] in
                starting = started
                let parameters = NWParameters.tcp
                parameters.requiredLocalEndpoint = .hostPort(host: .ipv4(.loopback), port: .any)
                do {
                    let listener = try NWListener(using: parameters)
                    listener.newConnectionHandler = { [weak self] in self?.accept($0) }
                    listener.stateUpdateHandler = { [weak self] in self?.changed($0) }
                    self.listener = listener
                    listener.start(queue: queue)
                } catch {
                    settle(.failure(error))
                }
            }
        }
    }

    private func settle(_ result: Result<Void, any Error>) {
        starting?.resume(with: result)
        starting = nil
    }

    private func changed(_ now: NWListener.State) {
        switch now {
        case .ready:
            port = listener?.port?.rawValue ?? 0
            settle(.success(()))
        case .waiting(let error) where starting != nil:
            settle(.failure(error))
        case .failed(let error):
            if starting != nil { settle(.failure(error)) } else { failed?() }
        case .cancelled:
            settle(.failure(CancellationError()))
        default: break
        }
    }

    /// Closes the listener and every connection, and answers nothing more.
    func stop() {
        failed = nil
        listener?.cancel()
        listener = nil
        connections.values.forEach { $0.link.cancel() }
        connections = [:]
    }

    private func accept(_ link: NWConnection) {
        guard listener != nil, room() else { return link.cancel() }
        let connection = Connection(link)
        connections[ObjectIdentifier(connection)] = connection
        link.start(queue: queue)
        wait(for: connection)
        read(connection)
    }

    /// Whether another connection fits, if need be instead of the one that
    /// waited longest for a request.
    private func room() -> Bool {
        guard connections.count >= most else { return true }
        guard let oldest = connections.values.filter({ $0.answer == nil }).min(by: { $0.idle < $1.idle }) else { return false }
        close(oldest)
        return true
    }

    private func open(_ connection: Connection) -> Bool { connections[ObjectIdentifier(connection)] != nil }

    private func close(_ connection: Connection) {
        connections[ObjectIdentifier(connection)] = nil
        connection.link.cancel()
        connection.answer?.left()
    }

    /// Closes it if no request comes in time.
    private func wait(for connection: Connection) {
        let since = DispatchTime.now()
        connection.idle = since
        queue.asyncAfter(deadline: since + .milliseconds(idleMs)) { [weak self, weak connection] in
            guard let self, let connection, open(connection), connection.answer == nil, connection.idle == since else { return }
            close(connection)
        }
    }

    private func read(_ connection: Connection) {
        connection.link.receive(minimumIncompleteLength: 1, maximumLength: Self.requestBytes) { [weak self] data, _, done, error in
            guard let self, open(connection) else { return }
            connection.received += data ?? Data()
            guard !done, error == nil, connection.received.count <= Self.requestBytes else { return close(connection) }
            next(connection)
            read(connection)
        }
    }

    /// Takes the next request, if it is there and the last one is answered.
    private func next(_ connection: Connection) {
        guard open(connection), connection.answer == nil, let end = connection.received.range(of: Data("\r\n\r\n".utf8))
        else { return }
        let lines = String(decoding: connection.received[..<end.lowerBound], as: UTF8.self).components(separatedBy: "\r\n")
        connection.received = Data(connection.received[end.upperBound...])
        let parts = lines[0].split(separator: " ")
        // A page in a browser could reach this port under a name of its own.
        let named = lines.dropFirst().contains {
            $0.lowercased().replacingOccurrences(of: " ", with: "") == "host:127.0.0.1:\(port)"
        }
        let answer = Answer(connection.link) { [weak self, weak connection] reusable in
            guard let self, let connection, open(connection) else { return }
            guard reusable else { return close(connection) }
            connection.answer = nil
            wait(for: connection)
            // Not at once: what it already sent may hold a great many more.
            queue.async { [weak self] in self?.next(connection) }
        }
        connection.answer = answer
        guard parts.count == 3, parts[0] == "GET", named else { return answer.refuse(400) }
        handler(String(parts[1]), answer)
    }

    /// The answer to one request. The player may leave before it is whole.
    final class Answer: @unchecked Sendable {
        private let connection: NWConnection
        private let finished: (Bool) -> Void
        private var began = false
        /// Nothing more is written, though the player may still be reading.
        private var over = false
        /// Called once when the player leaves early.
        var abandoned: (() -> Void)?

        fileprivate init(_ connection: NWConnection, finished: @escaping (Bool) -> Void) {
            self.connection = connection
            self.finished = finished
        }

        /// The connection closes after it.
        func refuse(_ status: Int) {
            guard !began, !over else { return }
            over = true
            write(head(status, type: "text/plain", length: 0, more: "Connection: close\r\n"), last: .closing)
        }

        func whole(_ type: String, _ body: Data) {
            guard !began, !over else { return }
            over = true
            write(head(200, type: type, length: body.count) + body, last: .reusable)
        }

        /// Begins a body of unknown length, which is sent in chunks.
        func begin(_ type: String) {
            guard !began, !over else { return }
            began = true
            write(head(200, type: type, length: nil))
        }

        private func head(_ status: Int, type: String, length: Int?, more: String = "") -> Data {
            let size = length.map { "Content-Length: \($0)" } ?? "Transfer-Encoding: chunked"
            return Data(
                "HTTP/1.1 \(status) \(status == 200 ? "OK" : "Refused")\r\nContent-Type: \(type)\r\n\(size)\r\nCache-Control: no-store\r\n\(more)\r\n"
                    .utf8)
        }

        func send(_ body: Data) {
            guard began, !over, !body.isEmpty else { return }
            write(Data("\(String(body.count, radix: 16))\r\n".utf8) + body + Data("\r\n".utf8))
        }

        func finish() {
            guard began, !over else { return }
            over = true
            write(Data("0\r\n\r\n".utf8), last: .reusable)
        }

        /// Ends a body that cannot be completed, so that it does not look whole.
        func fail(_ status: Int) {
            guard !over else { return }
            if !began { return refuse(status) }
            over = true
            finished(false)
        }

        /// The connection closed.
        fileprivate func left() {
            guard !over else { return }
            over = true
            abandoned?()
        }

        /// What becomes of the connection after an answer's last write.
        private enum Last { case reusable, closing }

        /// The answer is under way until its last write went out, which a slow
        /// player can hold up. A connection that fails is closed, and the
        /// answer with it.
        private func write(_ data: Data, last: Last? = nil) {
            connection.send(content: data, completion: .contentProcessed { [self] error in
                if error != nil || last == .closing { finished(false) } else if last == .reusable { finished(true) }
            })
        }
    }
}
#endif
