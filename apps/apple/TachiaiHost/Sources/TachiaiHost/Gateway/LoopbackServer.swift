#if canImport(Network)
import Foundation
import Network

/// A small HTTP/1.1 server that only this device reaches: it listens on
/// 127.0.0.1 at a port the system picks, and answers GET requests that name
/// that address. Everything runs on `queue`.
final class LoopbackServer: @unchecked Sendable {
    typealias Handler = (_ path: String, _ answer: Answer) -> Void

    private let queue: DispatchQueue
    private let handler: Handler
    private var listener: NWListener?
    private var connections: [ObjectIdentifier: NWConnection] = [:]
    private var starting: CheckedContinuation<Void, any Error>?
    /// The port in use, 0 before the first start.
    private(set) var port: UInt16 = 0
    /// What became of the listener, for the trial's log.
    private(set) var state = "not started"

    init(queue: DispatchQueue, handler: @escaping Handler) {
        self.queue = queue
        self.handler = handler
    }

    /// Starts listening, at the port used before unless this is the first time.
    func start() async throws {
        try await withCheckedThrowingContinuation { (started: CheckedContinuation<Void, any Error>) in
            queue.async { [self] in
                starting = started
                let parameters = NWParameters.tcp
                parameters.allowLocalEndpointReuse = true
                parameters.requiredLocalEndpoint = .hostPort(
                    host: .ipv4(.loopback), port: port == 0 ? .any : NWEndpoint.Port(rawValue: port)!)
                do {
                    let listener = try NWListener(using: parameters)
                    listener.newConnectionHandler = { [weak self] in self?.accept($0) }
                    listener.stateUpdateHandler = { [weak self, weak listener] in
                        if let listener { self?.changed(listener, $0) }
                    }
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

    private func changed(_ listener: NWListener, _ now: NWListener.State) {
        guard listener === self.listener else { return }
        switch now {
        case .ready:
            port = listener.port?.rawValue ?? 0
            state = "ready"
            settle(.success(()))
        case .failed(let error):
            state = "failed \(error)"
            settle(.failure(error))
        case .waiting(let error):
            state = "waiting \(error)"
            settle(.failure(error))
        case .cancelled: state = "cancelled"
        default: break
        }
    }

    /// Closes the listener and every connection.
    func stop() {
        listener?.cancel()
        listener = nil
        state = "stopped"
        connections.values.forEach { $0.cancel() }
        connections = [:]
    }

    private func accept(_ connection: NWConnection) {
        connections[ObjectIdentifier(connection)] = connection
        connection.start(queue: queue)
        receive(connection, Data())
    }

    private func close(_ connection: NWConnection) {
        connections[ObjectIdentifier(connection)] = nil
        connection.cancel()
    }

    private func receive(_ connection: NWConnection, _ received: Data) {
        if let end = received.range(of: Data("\r\n\r\n".utf8)) {
            respond(
                connection, request: String(decoding: received[..<end.lowerBound], as: UTF8.self),
                rest: Data(received[end.upperBound...]))
        } else if received.count > 32_768 {
            close(connection)
        } else {
            connection.receive(minimumIncompleteLength: 1, maximumLength: 32_768) { [weak self] data, _, done, error in
                guard let self else { return }
                if let data, !data.isEmpty {
                    receive(connection, received + data)
                } else if done || error != nil {
                    close(connection)
                }
            }
        }
    }

    private func respond(_ connection: NWConnection, request: String, rest: Data) {
        let lines = request.components(separatedBy: "\r\n")
        let parts = lines[0].split(separator: " ")
        // A page in a browser could reach this port under a name of its own.
        let named = lines.dropFirst().contains {
            $0.lowercased().replacingOccurrences(of: " ", with: "") == "host:127.0.0.1:\(port)"
        }
        let answer = Answer(connection, queue: queue) { [weak self] reusable in
            guard let self else { return }
            if reusable { receive(connection, rest) } else { close(connection) }
        }
        guard parts.count == 3, parts[0] == "GET", named else { return answer.refuse(400) }
        handler(String(parts[1]), answer)
    }

    /// The answer to one request. The player may leave before it is whole.
    final class Answer: @unchecked Sendable {
        private let connection: NWConnection
        private let queue: DispatchQueue
        private let finished: (Bool) -> Void
        private var chunked = false
        private var began = false
        private(set) var over = false
        /// Called once when the player leaves early.
        var abandoned: (() -> Void)?

        fileprivate init(_ connection: NWConnection, queue: DispatchQueue, finished: @escaping (Bool) -> Void) {
            self.connection = connection
            self.queue = queue
            self.finished = finished
        }

        func refuse(_ status: Int) {
            begin(status, type: "text/plain", length: 0)
            finish()
        }

        func whole(_ type: String, _ body: Data) {
            begin(200, type: type, length: body.count)
            send(body)
            finish()
        }

        /// A body of unknown length is sent in chunks.
        func begin(_ status: Int, type: String, length: Int?) {
            guard !began, !over else { return }
            began = true
            chunked = length == nil
            let size = length.map { "Content-Length: \($0)" } ?? "Transfer-Encoding: chunked"
            write(Data("HTTP/1.1 \(status) \(status == 200 ? "OK" : "Refused")\r\nContent-Type: \(type)\r\n\(size)\r\nCache-Control: no-store\r\n\r\n".utf8))
        }

        func send(_ body: Data) {
            guard !over, !body.isEmpty else { return }
            write(chunked ? Data("\(String(body.count, radix: 16))\r\n".utf8) + body + Data("\r\n".utf8) : body)
        }

        func finish() {
            guard !over else { return }
            if chunked { write(Data("0\r\n\r\n".utf8)) }
            over = true
            finished(true)
        }

        /// Ends a body that cannot be completed, so that it does not look whole.
        func fail(_ status: Int) {
            guard !over else { return }
            if !began { return refuse(status) }
            over = true
            finished(false)
        }

        private func write(_ data: Data) {
            connection.send(content: data, completion: .contentProcessed { [weak self] error in
                guard let self, error != nil, !over else { return }
                over = true
                abandoned?()
                finished(false)
            })
        }
    }
}
#endif
