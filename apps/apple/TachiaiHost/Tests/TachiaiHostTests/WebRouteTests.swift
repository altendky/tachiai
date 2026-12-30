#if canImport(Routebridge) && canImport(WebKit)
import Foundation
import Network
import TachiaiCore
@testable import TachiaiHost
import WebKit
import XCTest

/// A web view whose store sends its requests through a proxy on this device,
/// as ABEMA's pages do. The page is made up, the proxy connects to nothing, and
/// no request leaves the device.
@MainActor
final class WebRouteTests: XCTestCase {
    private func page(_ proxy: ProxyConfiguration, at host: String) async throws -> WKWebView {
        let settings = WKWebViewConfiguration()
        let store = WKWebsiteDataStore.nonPersistent()
        store.proxyConfigurations = [proxy]
        settings.websiteDataStore = store
        let web = WKWebView(frame: CGRect(x: 0, y: 0, width: 1, height: 1), configuration: settings)
        web.loadHTMLString("<!doctype html><title>Made up</title>", baseURL: URL(string: "https://\(host)/"))
        let end = ContinuousClock.now + .seconds(30)
        while try await evaluate("return location.hostname + document.title;", in: web) != "\(host)Made up" {
            guard ContinuousClock.now < end else {
                XCTFail("The page never loaded")
                throw CancellationError()
            }
            try await Task.sleep(for: .milliseconds(50))
        }
        return web
    }

    private func evaluate(_ script: String, _ arguments: [String: Any] = [:], in web: WKWebView) async throws -> String? {
        try await web.callAsyncJavaScript(script, arguments: arguments, in: nil, contentWorld: .page) as? String
    }

    /// Asks for a page of `host`, which nothing answers.
    private func ask(_ host: String, in web: WKWebView) async throws {
        let outcome = try await evaluate(
            """
            try { await fetch(address, {signal: AbortSignal.timeout(10000)}); return 'answered'; }
            catch { return 'failed'; }
            """, ["address": "https://\(host)/"], in: web)
        XCTAssertEqual(outcome, "failed")
    }

    func testAWebViewGivesARoutesCredentialsAndUsesNothingElse() async throws {
        let peer = try AskingProxy()
        let port = try await peer.start()
        defer { peer.stop() }

        // A name that no server has, so that a web view without its proxy
        // could not reach anyone either.
        let unknown = "route-test.invalid"
        var direct = ProxyConfiguration(
            httpCONNECTProxy: .hostPort(host: "127.0.0.1", port: try XCTUnwrap(NWEndpoint.Port(rawValue: port))))
        direct.applyCredential(username: "viewer", password: "test-secret")
        direct.allowFailover = false
        try await ask(unknown, in: try await page(direct, at: unknown))
        let seen = peer.take()
        guard !seen.isEmpty else { return XCTFail("The web view did not use its proxy") }
        XCTAssertEqual(Set(seen.map(\.target)), ["\(unknown):443"])
        XCTAssertTrue(seen.contains(where: \.admitted), "The web view did not give its proxy the credentials")

        // The app's own listener, which lets nothing through without its
        // credentials, and the route's peer behind it.
        let owner = RouteEngineOwner(bridge: NativeRoutes(), idle: .milliseconds(50)) { _ in }
        let route = try SavedRoutes.admit(Data("http://viewer:test-secret@127.0.0.1:\(port)".utf8))
        let host = try XCTUnwrap(routePurposeHosts(purpose: .playback).first { $0.contains("*") })
            .replacingOccurrences(of: "*", with: "route-test")
        let open = try await owner.open(route, for: .playback)
        let web = try await page(try open.proxy(), at: host)
        try await ask(host, in: web)
        XCTAssertEqual(Set(peer.take().filter(\.admitted).map(\.target)), ["\(host):443"])
        // A host the purpose does not have never reaches the peer.
        try await ask(unknown, in: web)
        XCTAssertEqual(peer.take().map(\.target), [])
        // Nor does anything once the route is closed.
        try await open.close()
        try await ask(host, in: web)
        XCTAssertEqual(peer.take().map(\.target), [])
    }
}

/// A proxy that asks for credentials, writes down where it was asked to
/// connect, and refuses.
private final class AskingProxy: @unchecked Sendable {
    struct Request: Sendable {
        let target: String
        /// Whether it came with the right credentials.
        let admitted: Bool
    }

    private let listener: NWListener
    private let queue = DispatchQueue(label: "asking-proxy")
    private let lock = NSLock()
    private var requests: [Request] = []

    init() throws {
        let parameters = NWParameters.tcp
        parameters.requiredInterfaceType = .loopback
        listener = try NWListener(using: parameters)
    }

    func start() async throws -> UInt16 {
        listener.newConnectionHandler = { [self] connection in
            connection.start(queue: queue)
            read(connection, Data())
        }
        return try await withCheckedThrowingContinuation { (started: CheckedContinuation<UInt16, any Error>) in
            listener.stateUpdateHandler = { [listener] state in
                switch state {
                case .ready: started.resume(returning: listener.port?.rawValue ?? 0)
                case .failed(let error): started.resume(throwing: error)
                default: return
                }
                listener.stateUpdateHandler = nil
            }
            listener.start(queue: queue)
        }
    }

    func stop() { listener.cancel() }

    /// What it was asked since the last look.
    func take() -> [Request] {
        lock.withLock {
            defer { requests = [] }
            return requests
        }
    }

    private func read(_ connection: NWConnection, _ received: Data) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 4096) { [self] data, _, done, error in
            let received = received + (data ?? Data())
            guard received.range(of: Data("\r\n\r\n".utf8)) != nil else {
                if done || error != nil { connection.cancel() } else { read(connection, received) }
                return
            }
            let text = String(decoding: received, as: UTF8.self)
            let words = text.split(separator: " ")
            let credentials = "Basic " + Data("viewer:test-secret".utf8).base64EncodedString()
            let admitted = text.contains(credentials)
            lock.withLock {
                requests.append(
                    Request(target: words.first == "CONNECT" ? String(words[1]) : "another request", admitted: admitted))
            }
            let answer = admitted
                ? "HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n"
                : "HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm=\"test\"\r\n"
                    + "Content-Length: 0\r\n\r\n"
            connection.send(content: Data(answer.utf8), completion: .contentProcessed { [self] _ in
                if admitted { connection.cancel() } else { read(connection, Data()) }
            })
        }
    }
}
#endif
