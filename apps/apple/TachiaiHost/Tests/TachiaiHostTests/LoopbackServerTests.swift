#if canImport(Network)
import Foundation
import Network
@testable import TachiaiHost
import XCTest

/// A connection that sends what a player would not, and leaves when told.
final class RawClient: @unchecked Sendable {
    private let link: NWConnection
    private let queue = DispatchQueue(label: "raw-client")

    init(port: UInt16) {
        link = NWConnection(host: .ipv4(.loopback), port: NWEndpoint.Port(rawValue: port)!, using: .tcp)
        link.start(queue: queue)
    }

    func send(_ text: String) { link.send(content: Data(text.utf8), completion: .contentProcessed { _ in }) }
    func get(_ path: String, port: UInt16) { send(Self.request(path, port: port)) }
    func leave() { link.cancel() }

    static func request(_ path: String, port: UInt16) -> String { "GET \(path) HTTP/1.1\r\nHost: 127.0.0.1:\(port)\r\n\r\n" }

    /// What arrives until `enough`, or until the server closes, which it must
    /// within 10 s.
    func read(until enough: (String) -> Bool = { _ in false }) async -> String {
        var all = ""
        let late = DispatchWorkItem { [link] in link.cancel() }
        queue.asyncAfter(deadline: .now() + 10, execute: late)
        let began = Date()
        defer {
            late.cancel()
            XCTAssertLessThan(Date().timeIntervalSince(began), 9, "nothing closed it")
        }
        while !enough(all) {
            let data: Data? = await withCheckedContinuation { read in
                link.receive(minimumIncompleteLength: 1, maximumLength: 65_536) { data, _, _, _ in read.resume(returning: data) }
            }
            guard let data, !data.isEmpty else { break }
            all += String(decoding: data, as: UTF8.self)
        }
        return all
    }
}

/// Waits until `condition`, or fails.
func eventually(
    _ what: String, within seconds: Double = 10, file: StaticString = #filePath, line: UInt = #line, _ condition: () -> Bool
) async throws {
    let end = Date().addingTimeInterval(seconds)
    while !condition() {
        guard Date() < end else {
            XCTFail(what, file: file, line: line)
            throw CancellationError()
        }
        try await Task.sleep(for: .milliseconds(5))
    }
}

/// The server inside the app, also against what other apps could send it.
final class LoopbackServerTests: XCTestCase {
    /// What the server's handler saw. Used on the server's queue.
    private final class Seen: @unchecked Sendable {
        private let lock = NSLock()
        private var answers: [LoopbackServer.Answer] = []
        private var left = 0
        private var nested = 0
        private var deepest = 0

        var held: Int { lock.withLock { answers.count } }
        var abandoned: Int { lock.withLock { left } }
        var depth: Int { lock.withLock { deepest } }

        func hold(_ answer: LoopbackServer.Answer) {
            answer.abandoned = { [self] in lock.withLock { left += 1 } }
            lock.withLock { answers.append(answer) }
        }

        func whole(_ answer: LoopbackServer.Answer) {
            lock.withLock {
                nested += 1
                deepest = max(deepest, nested)
            }
            answer.whole("text/plain", Data("!".utf8))
            lock.withLock { nested -= 1 }
        }
    }

    private let seen = Seen()
    private var server: LoopbackServer!

    private let queue = DispatchQueue(label: "server")

    override func tearDown() async throws { queue.sync { server.stop() } }

    private func started(
        connections: Int = 32, idleMs: Int = 30_000, _ handler: @escaping (Seen, LoopbackServer.Answer) -> Void
    ) async throws -> UInt16 {
        server = LoopbackServer(queue: queue, connections: connections, idleMs: idleMs) { [seen] in
            handler(seen, $1)
        }
        try await server.start()
        return server.port
    }

    /// A great many requests in one piece neither nest, which would exhaust the
    /// stack, nor go on after one was refused.
    func testManyRequestsAtOnce() async throws {
        let port = try await started { $0.whole($1) }
        let wrong = RawClient(port: port)
        wrong.send(String(repeating: "\r\n\r\n", count: 8_000))
        let refusals = await wrong.read()
        XCTAssertLessThanOrEqual(refusals.components(separatedBy: "HTTP/1.1 400").count, 2)
        let one = RawClient(port: port)
        one.send("GET /\r\n\r\n")
        let refusal = await one.read()
        XCTAssertTrue(refusal.hasPrefix("HTTP/1.1 400"), refusal)
        XCTAssertEqual(seen.depth, 0)

        let right = RawClient(port: port)
        right.send(String(repeating: RawClient.request("/", port: port), count: 600))
        let answers = await right.read { $0.components(separatedBy: "\r\n\r\n!").count > 600 }
        XCTAssertEqual(answers.components(separatedBy: "HTTP/1.1 200").count, 601)
        XCTAssertEqual(seen.depth, 1)
        right.leave()
    }

    /// Also before anything of the answer was sent.
    func testAPlayerThatLeavesIsNoticed() async throws {
        let port = try await started { $0.hold($1) }
        let client = RawClient(port: port)
        client.get("/", port: port)
        try await eventually("the request") { seen.held == 1 }
        XCTAssertEqual(seen.abandoned, 0)
        client.leave()
        try await eventually("the player leaving") { seen.abandoned == 1 }
    }

    func testAConnectionWithoutARequestCloses() async throws {
        let port = try await started(idleMs: 200) { $0.hold($1) }
        let silent = RawClient(port: port)
        let unfinished = RawClient(port: port)
        unfinished.send("GET / HTTP/1.1\r\n")
        let waiting = RawClient(port: port)
        waiting.get("/", port: port)
        try await eventually("the request") { seen.held == 1 }
        let nothing = await silent.read() + unfinished.read()
        XCTAssertEqual(nothing, "")
        // One that waits for its answer stays.
        try await Task.sleep(for: .milliseconds(400))
        XCTAssertEqual(seen.abandoned, 0)
        waiting.leave()
    }

    /// Reading is no idling, however long the player takes over a body.
    func testAPlayerThatPausesInABodyGetsTheRest() async throws {
        let size = 16 << 20
        let port = try await started(idleMs: 200) { _, answer in
            answer.whole("text/plain", Data(repeating: UInt8(ascii: "x"), count: size))
        }
        let client = RawClient(port: port)
        client.get("/", port: port)
        try await Task.sleep(for: .milliseconds(800))
        // To its end: after the last of it the connection idles, and closes.
        let all = await client.read()
        let head = try XCTUnwrap(all.range(of: "\r\n\r\n")).upperBound
        XCTAssertEqual(all[head...].utf8.count, size)
    }

    /// Who only connects cannot keep the player out.
    func testAnotherConnectionTakesThePlaceOfAnIdleOne() async throws {
        let port = try await started(connections: 2) { $0.hold($1) }
        let first = RawClient(port: port)
        first.get("/", port: port)
        try await eventually("the first request") { seen.held == 1 }
        let idle = RawClient(port: port)
        idle.send("GET")
        try await Task.sleep(for: .milliseconds(200))
        let second = RawClient(port: port)
        second.get("/", port: port)
        let nothing = await idle.read()
        XCTAssertEqual(nothing, "")
        try await eventually("the second request") { seen.held == 2 }
        XCTAssertEqual(seen.abandoned, 0)
        // Both are in use, so a third is turned away.
        let third = RawClient(port: port)
        third.get("/", port: port)
        let refused = await third.read()
        XCTAssertEqual(refused, "")
        XCTAssertEqual(seen.held, 2)
        first.leave()
        second.leave()
    }
}
#endif
