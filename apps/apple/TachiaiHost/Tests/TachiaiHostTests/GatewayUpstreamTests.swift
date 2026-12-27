#if canImport(Network)
import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
import Network
import TachiaiCore
@testable import TachiaiHost
import XCTest

/// The gateway's requests to a provider that answers badly.
final class GatewayUpstreamTests: XCTestCase {
    /// Answers each path with the given bytes, and then closes or goes silent.
    private final class Provider: @unchecked Sendable {
        private let queue = DispatchQueue(label: "raw-provider")
        private let listener: NWListener
        private let answers: [String: (text: String, closes: Bool)]
        private let lock = NSLock()
        private var paths: [String] = []
        private var links: [NWConnection] = []

        init(_ answers: [String: (text: String, closes: Bool)]) throws {
            self.answers = answers
            let parameters = NWParameters.tcp
            parameters.requiredLocalEndpoint = .hostPort(host: .ipv4(.loopback), port: .any)
            listener = try NWListener(using: parameters)
        }

        var asked: [String] { lock.withLock { paths } }

        func start() async -> URL {
            listener.newConnectionHandler = { [self] link in
                links.append(link)
                link.start(queue: queue)
                link.receive(minimumIncompleteLength: 1, maximumLength: 65_536) { [self] data, _, _, _ in
                    let path = data.flatMap { String(decoding: $0, as: UTF8.self).split(separator: " ").dropFirst().first }
                    guard let path = path.map(String.init), let answer = answers[path] else { return link.cancel() }
                    lock.withLock { paths.append(path) }
                    link.send(content: Data(answer.text.utf8), completion: .contentProcessed { [self] _ in
                        guard answer.closes else { return }
                        // URLSession may drop bytes that a break follows at once.
                        guard path == "/cut" else { return link.cancel() }
                        queue.asyncAfter(deadline: .now() + 1) { link.cancel() }
                    })
                }
            }
            await withCheckedContinuation { started in
                listener.stateUpdateHandler = { [listener] state in
                    guard case .ready = state else { return }
                    listener.stateUpdateHandler = nil
                    started.resume()
                }
                listener.start(queue: queue)
            }
            return URL(string: "http://127.0.0.1:\(listener.port!.rawValue)")!
        }

        func stop() {
            listener.cancel()
            queue.sync { links.forEach { $0.cancel() } }
        }
    }

    private struct Outcome: Equatable {
        var body = ""
        var failure: LiveGatewayFailure?
        var evidence: RequestEvidence?
    }

    private let queue = DispatchQueue(label: "upstream")

    /// With limits a test reaches, and waiting no longer than `waitMs`; on
    /// `connections` when given, as a feed whose start shared its own (#1749).
    private func upstream(waitMs: Int32? = nil, connections: SharedConnections? = nil) -> GatewayUpstream {
        var limits = mediaRequestLimits()
        limits.headersMs = waitMs ?? limits.headersMs
        limits.stallMs = waitMs ?? limits.stallMs
        limits.manifestBytes = 100
        limits.responseBytes = 200
        return GatewayUpstream(queue: queue, limits: limits, connections: connections) { address, _ in address.host == "127.0.0.1" }
    }

    private func get(_ upstream: GatewayUpstream, _ address: URL, as request: GatewayRequest = .segment) async -> Outcome {
        await withCheckedContinuation { ended in
            queue.async {
                var body = Data()
                _ = upstream.get(address, as: request) { body.append($0) } done: {
                    ended.resume(
                        returning: Outcome(
                            body: String(decoding: body, as: UTF8.self), failure: $0, evidence: upstream.evidence))
                }
            }
        }
    }

    func testABadAnswerIsNamed() async throws { try await badAnswersAreNamed(sharing: false) }

    /// The same on the connections a feed's start shared (#1749), whose
    /// callbacks come through each request's own delegate.
    func testABadAnswerIsNamedOnSharedConnections() async throws { try await badAnswersAreNamed(sharing: true) }

    private func badAnswersAreNamed(sharing: Bool) async throws {
        let ok = "HTTP/1.1 200 OK\r\nContent-Type: video/mp2t\r\nConnection: close\r\n"
        let many = String(repeating: "x", count: 150)
        let provider = try Provider([
            "/whole": (ok + "Content-Length: 5\r\n\r\nwhole", true),
            "/empty": (ok + "Content-Length: 0\r\n\r\n", true),
            "/elsewhere": ("HTTP/1.1 302 Found\r\nConnection: close\r\nLocation: /whole\r\nContent-Length: 0\r\n\r\n", true),
            "/declared": (ok + "Content-Length: 150\r\n\r\n\(many)", true),
            "/undeclared": (ok + "\r\n\(many)", true),
            "/cut": (ok + "Content-Length: 100\r\n\r\nhalf", true),
            "/nothing": ("", true),
            "/silent": ("", false),
            "/stalls": (ok + "Content-Length: 100\r\n\r\nhalf", false),
            "/stallsatonce": (ok + "Content-Length: 100\r\n\r\n", false),
        ])
        let base = await provider.start()
        defer { provider.stop() }
        let shared = sharing ? [RoutePath.system.sharingConnections(), RoutePath.system.sharingConnections()] : []
        defer { shared.forEach { $0.connections?.end() } }
        let patient = upstream(connections: shared.first?.connections)
        let impatient = upstream(waitMs: 1_000, connections: shared.last?.connections)
        for (path, manifest, body, failure) in [
            ("whole", true, "whole", nil), ("empty", false, "", nil),
            // A redirect is never followed.
            ("elsewhere", false, "", .noAnswer),
            // A playlist's limit is smaller than a segment's.
            ("declared", true, "", .tooLarge), ("undeclared", true, nil, .tooLarge), ("declared", false, many, nil),
            ("cut", false, nil, .partialBody), ("nothing", false, "", .noAnswer),
            ("silent", false, "", .noAnswer), ("stalls", false, "half", .partialBody), ("stallsatonce", false, "", .noAnswer),
        ] as [(String, Bool, String?, LiveGatewayFailure?)] {
            let before = provider.asked.count
            let began = Date()
            let silent = path.hasPrefix("s")
            let outcome = await get(silent ? impatient : patient, base.appending(path: path), as: manifest ? .playlist : .segment)
            XCTAssertEqual(outcome.failure, failure, path)
            let evidence = outcome.evidence
            XCTAssertNil(evidence?.httpStatus, path)
            if silent { XCTAssertEqual(evidence?.transport?.failure, .timeout, path) }
            if ["cut", "nothing"].contains(path) { XCTAssertEqual(evidence?.transport?.localCancellation, false, path) }
            #if !canImport(FoundationNetworking)
            // Elsewhere Foundation has no name for it.
            if path == "cut" {
                XCTAssertEqual(evidence?.forRecovery.transport?.cause, .connectionLost, "\(String(describing: evidence))")
            }
            #endif
            if [nil, .tooLarge].contains(failure) || path == "elsewhere" { XCTAssertNil(evidence, path) }
            let read = ["cut", "stalls", "stallsatonce"].contains(path)
            XCTAssertEqual(
                evidence?.stage, evidence.map { _ in read ? .requestRead : .requestOpen },
                "\(path) \(String(describing: evidence))")
            if let body { XCTAssertEqual(outcome.body, body, path) }
            XCTAssertLessThan(outcome.body.count, 151, path)
            XCTAssertLessThan(Date().timeIntervalSince(began), 5, path)
            XCTAssertEqual(Set(provider.asked.dropFirst(before)), ["/\(path)"])
        }
        queue.sync {
            patient.close()
            impatient.close()
        }
    }

    func testAFailureSaysHowItsRequestFailed() async throws {
        let provider = try Provider(["/gone": ("HTTP/1.1 503 Gone\r\nConnection: close\r\nContent-Length: 0\r\n\r\n", true)])
        let base = await provider.start()
        let upstream = upstream()
        let refused = await get(upstream, base.appending(path: "gone"))
        XCTAssertEqual(refused.evidence?.httpStatus, 503)
        provider.stop()
        let unreached = await get(upstream, base.appending(path: "gone"))
        XCTAssertEqual(unreached.evidence?.transport?.failure, .connect)
        XCTAssertEqual(unreached.evidence?.forRecovery.transport?.stage, .requestOpen)
        queue.sync { upstream.close() }
    }

    /// What arrived within the same millisecond counts with the next transfer,
    /// as in Media3's bandwidth meter, or with one that ended in it.
    func testBytesOfAnInstantTransferAreKept() async throws {
        let provider = try Provider(["/": ("HTTP/1.1 200 OK\r\nContent-Type: video/mp2t\r\nConnection: close\r\n\r\nten bytes.", true)])
        let base = await provider.start().appending(path: "/")
        defer { provider.stop() }
        nonisolated(unsafe) var nowMs: Int64 = 5
        let upstream = GatewayUpstream(queue: queue, clock: { nowMs }) { _, _ in true }
        for step in [0, 0, 3, 0] as [Int64] {
            let failure: LiveGatewayFailure? = await withCheckedContinuation { ended in
                queue.async {
                    _ = upstream.get(base, as: .segment, measured: true) { _ in nowMs += step } done: { ended.resume(returning: $0) }
                }
            }
            XCTAssertNil(failure)
        }
        let speed = queue.sync { upstream.speed }
        XCTAssertEqual(speed.transfers.map(\.bytes), [40])
        XCTAssertEqual(speed.transfers.map(\.elapsedMs), [3])
        queue.sync { upstream.close() }
    }

    /// Stands in for a route: it answers every request of its session.
    private final class Route: URLProtocol {
        private static let lock = NSLock()
        nonisolated(unsafe) private static var asked: [String] = []
        static var paths: [String] { lock.withLock { asked } }

        override class func canInit(with request: URLRequest) -> Bool { true }
        override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
        override func startLoading() {
            Self.lock.withLock { Self.asked.append(request.url!.path) }
            let answer = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: [:])!
            client?.urlProtocol(self, didReceive: answer, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: Data("routed".utf8))
            client?.urlProtocolDidFinishLoading(self)
        }
        override func stopLoading() {}
    }

    func testEveryRequestTakesTheRouteItIsGiven() async {
        let upstream = GatewayUpstream(queue: queue, configure: { $0.protocolClasses = [Route.self] }) { _, _ in true }
        for request in [GatewayRequest.playlist, .segment, .key] {
            let body: String = await withCheckedContinuation { ended in
                queue.async {
                    var body = Data()
                    _ = upstream.get(URL(string: "https://provider.invalid/\(request)")!, as: request) { body.append($0) } done: {
                        ended.resume(returning: $0 == nil ? String(decoding: body, as: UTF8.self) : "")
                    }
                }
            }
            XCTAssertEqual(body, "routed")
        }
        XCTAssertEqual(Route.paths, ["/playlist", "/segment", "/key"])
        queue.sync { upstream.close() }
    }

    func testWhatIsNotAdmittedIsNotAskedFor() async throws {
        let upstream = upstream()
        let outcome = await get(upstream, URL(string: "http://localhost:9/")!)
        XCTAssertEqual(outcome, Outcome(failure: .notAdmitted))
        queue.sync { upstream.close() }
    }

    /// Asking a session that ended would end the app.
    func testNothingIsAskedForOnceClosed() async throws {
        let provider = try Provider(["/silent": ("", false)])
        let base = await provider.start()
        defer { provider.stop() }
        let upstream = upstream(waitMs: 300)
        let called = NSLock()
        nonisolated(unsafe) var calls = 0
        queue.sync {
            _ = upstream.get(base.appending(path: "silent"), as: .segment) { _ in } done: { _ in called.withLock { calls += 1 } }
            upstream.close()
            let task = upstream.get(base.appending(path: "silent"), as: .segment) { _ in } done: { _ in called.withLock { calls += 1 } }
            XCTAssertNil(task)
            upstream.close()
        }
        try await Task.sleep(for: .milliseconds(500))
        XCTAssertEqual(called.withLock { calls }, 0)
    }
}
#endif
