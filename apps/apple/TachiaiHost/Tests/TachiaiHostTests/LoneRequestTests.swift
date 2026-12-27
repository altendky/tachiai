#if canImport(Network)
import Foundation
import Network
import TachiaiCore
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

    /// The requests of one start share their connections (#1749), and none
    /// is sent once it ended.
    func testAPathThatSharesItsConnectionsUsesOne() async throws {
        let path = RoutePath.system.sharingConnections()
        let request = URLRequest(url: url.appending(path: "200"))
        for _ in 1...3 {
            let answer = try await sendOnce(
                request, through: path, timeoutMs: 5000, budgetMs: 5000, answerBytes: 100, reads: { _ in true })
            XCTAssertEqual(answer.response.statusCode, 200)
            XCTAssertEqual(answer.body, Data("answer".utf8))
        }
        XCTAssertEqual(server.connections, 1)
        path.connections?.end()
        do {
            _ = try await sendOnce(request, through: path, timeoutMs: 5000, budgetMs: 5000, answerBytes: 100, reads: { _ in true })
            XCTFail("It was sent")
        } catch { XCTAssertEqual((error as? URLError)?.code, .cancelled) }
        XCTAssertEqual(server.connections, 1)
    }

    /// A feed's gateway asks on the connection its start opened (#1749), and
    /// asks nothing once its route ended the connections.
    func testTheGatewayUsesTheConnectionOfItsStart() async throws {
        let path = RoutePath.system.sharingConnections()
        let address = url.appending(path: "200")
        let answer = try await sendOnce(
            URLRequest(url: address), through: path, timeoutMs: 5000, budgetMs: 5000, answerBytes: 100, reads: { _ in true })
        XCTAssertEqual(answer.response.statusCode, 200)
        let queue = DispatchQueue(label: "shared-upstream")
        let upstream = GatewayUpstream(queue: queue, connections: path.connections) { _, _ in true }
        for _ in 1...2 {
            let outcome = await Self.get(upstream, address, on: queue)
            XCTAssertNil(outcome.failure)
            XCTAssertEqual(outcome.body, "answer")
        }
        XCTAssertEqual(server.connections, 1)
        path.connections?.end()
        let ended = await Self.get(upstream, address, on: queue)
        XCTAssertEqual(ended.failure, .noAnswer)
        XCTAssertEqual(server.connections, 1)
        queue.sync { upstream.close() }
    }

    private struct Outcome {
        var body = ""
        var failure: LiveGatewayFailure?
    }

    private static func get(_ upstream: GatewayUpstream, _ address: URL, on queue: DispatchQueue) async -> Outcome {
        await withCheckedContinuation { ended in
            queue.async {
                var body = Data()
                _ = upstream.get(address, as: .segment) { body.append($0) } done: {
                    ended.resume(returning: Outcome(body: String(decoding: body, as: UTF8.self), failure: $0))
                }
            }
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

/// The app returned before its network did: nothing listens.
final class NoServerTests: XCTestCase {
    func testAServerThatIsNotThereIsUnreached() async throws {
        let gone = try KeepingServer()
        let url = try await gone.start()
        gone.stop()
        try await Task.sleep(for: .milliseconds(200))
        do throws(TwitchUnanswered) {
            _ = try await sendAlone(URLRequest(url: url), timeoutMs: 5000, budgetMs: 5000, answerBytes: 100)
            XCTFail("It answered")
        } catch {
            XCTAssertTrue(error.unreached)
            XCTAssertEqual(error.transport?.failure, .connect)
            XCTAssertNotNil(RequestEvidence(unavailable: error.transport))
        }
    }

    func testARedirectReachedTheServer() async throws {
        let server = try KeepingServer()
        let url = try await server.start().appending(path: "302")
        do throws(TwitchUnanswered) {
            _ = try await sendAlone(URLRequest(url: url), timeoutMs: 5000, budgetMs: 5000, answerBytes: 100)
            XCTFail("It was followed")
        } catch { XCTAssertFalse(error.unreached) }
        server.stop()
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

    init() throws {
        let parameters = NWParameters.tcp
        parameters.requiredInterfaceType = .loopback
        listener = try NWListener(using: parameters, on: .any)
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
