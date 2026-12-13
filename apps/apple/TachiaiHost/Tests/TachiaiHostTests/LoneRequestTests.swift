#if canImport(Network)
import Foundation
import Network
@testable import TachiaiHost
import XCTest

/// Requests to Twitch, sent to a server on this device instead.
final class LoneRequestTests: XCTestCase {
    private var server: KeepingServer!
    private var url: URL!

    override func setUp() async throws {
        server = try KeepingServer()
        url = try await server.start()
    }

    override func tearDown() async throws { server.stop() }

    private func send(_ path: String, answerBytes: Int = 100, reads: (Int32) -> Bool = { _ in true }) async -> TwitchAnswer? {
        try? await sendAlone(
            URLRequest(url: url.appending(path: path)), timeoutMs: 5000, budgetMs: 5000, answerBytes: answerBytes, reads: reads)
    }

    /// The server keeps its connections open, and none is used again.
    func testEachRequestHasItsOwnConnection() async {
        for count in 1...3 {
            let answer = await send("200")
            XCTAssertEqual(answer?.status, 200)
            XCTAssertEqual(answer?.body, "answer")
            XCTAssertEqual(server.connections, count)
        }
    }

    func testOnlyWantedBodiesAreReadAndRedirectsAreNoAnswer() async {
        let unread = await send("500") { $0 == 200 }
        XCTAssertEqual(unread?.status, 500)
        XCTAssertNil(unread?.body)
        let long = await send("200", answerBytes: 5)
        XCTAssertEqual(long?.status, 200)
        XCTAssertNil(long?.body)
        let redirect = await send("302")
        XCTAssertNil(redirect)
        XCTAssertEqual(server.connections, 3)
    }
}

/// The app returned before its network did: nothing listens at first.
final class LateServerTests: XCTestCase {
    func testOnlyAPatientRequestWaitsForTheServer() async throws {
        let first = try KeepingServer()
        let url = try await first.start().appending(path: "200")
        first.stop()
        try await Task.sleep(for: .milliseconds(200))
        @Sendable func send(_ patienceMs: Int64) async -> TwitchAnswer? {
            try? await sendAlone(
                URLRequest(url: url), timeoutMs: 5000, budgetMs: 5000, answerBytes: 100, patienceMs: patienceMs)
        }
        let impatient = await send(0)
        XCTAssertNil(impatient)
        async let patient = send(20_000)
        try await Task.sleep(for: .milliseconds(500))
        let late = try KeepingServer(port: url.port)
        _ = try await late.start()
        let answer = await patient
        XCTAssertEqual(answer?.body, "answer")
        late.stop()
    }
}

/// Answers with the status its path names, and keeps every connection open
/// for the next request.
private final class KeepingServer: @unchecked Sendable {
    private let queue = DispatchQueue(label: "keeping-server")
    private let listener: NWListener
    private let lock = NSLock()
    private var opened: [NWConnection] = []

    /// How many connections brought a request.
    var connections: Int { lock.withLock { opened.count } }

    init(port: Int? = nil) throws {
        let parameters = NWParameters.tcp
        parameters.requiredInterfaceType = .loopback
        parameters.allowLocalEndpointReuse = true
        listener = try NWListener(using: parameters, on: port.flatMap { NWEndpoint.Port(rawValue: UInt16($0)) } ?? .any)
    }

    func start() async throws -> URL {
        listener.newConnectionHandler = { [self] connection in
            connection.start(queue: queue)
            receive(connection, Data())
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
        return URL(string: "http://127.0.0.1:\(listener.port!.rawValue)")!
    }

    func stop() {
        listener.cancel()
        for connection in lock.withLock({ opened }) { connection.cancel() }
    }

    private func receive(_ connection: NWConnection, _ received: Data) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 65_536) { [self] data, _, done, error in
            let received = received + (data ?? Data())
            guard let end = received.range(of: Data("\r\n\r\n".utf8)) else {
                if done || error != nil { connection.cancel() } else { receive(connection, received) }
                return
            }
            lock.withLock { if !opened.contains(where: { $0 === connection }) { opened.append(connection) } }
            let path = String(decoding: received[..<end.lowerBound], as: UTF8.self).split(separator: " ")[1].dropFirst()
            let answer = "HTTP/1.1 \(path) Answer\r\nLocation: /200\r\nContent-Length: 6\r\nConnection: keep-alive\r\n\r\nanswer"
            connection.send(content: Data(answer.utf8), completion: .contentProcessed { _ in })
            receive(connection, Data())
        }
    }
}
#endif
