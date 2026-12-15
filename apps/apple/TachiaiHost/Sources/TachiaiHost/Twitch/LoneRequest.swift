import Foundation
import TachiaiCore

/// Sends one request over a connection of its own, as Android does. A
/// connection kept from before iOS suspended the app may be dead without the
/// app knowing, and a sign-in's poll or a refresh sent over it would be lost.
/// Nothing is cached, no cookie is sent or kept, and a redirect is not
/// followed. The answer has a body only when `reads` its status and it is no
/// longer than `answerBytes`.
func sendAlone(
    _ request: URLRequest, through path: RoutePath = .system, timeoutMs: Int64, budgetMs: Int64?, answerBytes: Int,
    reads: (Int32) -> Bool = { _ in true }
) async throws(TwitchUnanswered) -> TwitchAnswer {
    let watcher = RequestWatcher()
    do {
        let answer = try await sendOnce(
            request, through: path, timeoutMs: timeoutMs, budgetMs: budgetMs, answerBytes: answerBytes, watcher: watcher, reads: reads)
        return TwitchAnswer(
            status: Int32(answer.response.statusCode), body: answer.body.flatMap { String(data: $0, encoding: .utf8) },
            rateReset: answer.response.value(forHTTPHeaderField: "Ratelimit-Reset"),
            contentType: answer.response.value(forHTTPHeaderField: "Content-Type"))
    } catch {
        guard let error = error as? URLError else { throw TwitchUnanswered() }
        throw TwitchUnanswered(unreached: unreached.contains(error.code), transport: TransportRecord(error, watcher, path))
    }
}

extension TransportRecord {
    /// How a request of `sendOnce` failed.
    init(_ error: URLError, _ watcher: RequestWatcher, _ path: RoutePath) {
        self.init(
            urlError: error.code.rawValue, metrics: watcher.metrics, bodyReadStarted: false, usingProxy: path.route != nil,
            localCancellation: error.code == .cancelled)
    }
}

/// The network is not there, or not yet, or the connection broke.
private let unreached: Set<URLError.Code> = [
    .notConnectedToInternet, .cannotFindHost, .dnsLookupFailed, .cannotConnectToHost, .networkConnectionLost, .timedOut,
]

/// A redirect, or no HTTP answer.
private struct NoAnswer: Error {}

struct LoneAnswer {
    let response: HTTPURLResponse
    let body: Data?
}

/// `sendAlone` for any service, with the error as it came. On a path that
/// shares its connections (`RoutePath.sharingConnections`, #1749) it is sent
/// on the path's one session instead, with the same limits.
func sendOnce(
    _ request: URLRequest, through path: RoutePath, timeoutMs: Int64, budgetMs: Int64?, answerBytes: Int,
    watcher: RequestWatcher = RequestWatcher(), reads: (Int32) -> Bool
) async throws -> LoneAnswer {
    var request = request
    request.httpShouldHandleCookies = false
    guard let shared = path.connections else {
        let session = URLSession(configuration: try loneConfiguration(path, timeoutMs: timeoutMs, budgetMs: budgetMs))
        defer { session.invalidateAndCancel() }
        return try await answer(request, session, answerBytes: answerBytes, watcher: watcher, reads: reads)
    }
    // The session's limits are the first request's: each has its own.
    request.timeoutInterval = Double(timeoutMs) / 1000
    guard let session = try shared.session({
        URLSession(configuration: try loneConfiguration(path, timeoutMs: timeoutMs, budgetMs: nil))
    }) else { throw URLError(.cancelled) }
    if let budgetMs { watcher.cancel(afterMs: budgetMs) }
    do {
        return try await answer(request, session, answerBytes: answerBytes, watcher: watcher, reads: reads)
    } catch let error as URLError where error.code == .cancelled && watcher.late {
        throw URLError(.timedOut)
    }
}

/// Nothing is cached, and no cookie or credential kept.
private func loneConfiguration(_ path: RoutePath, timeoutMs: Int64, budgetMs: Int64?) throws -> URLSessionConfiguration {
    let configuration = URLSessionConfiguration.ephemeral
    configuration.httpCookieStorage = nil
    configuration.httpShouldSetCookies = false
    configuration.urlCache = nil
    configuration.urlCredentialStorage = nil
    configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
    configuration.timeoutIntervalForRequest = Double(timeoutMs) / 1000
    if let budgetMs { configuration.timeoutIntervalForResource = Double(budgetMs) / 1000 }
    configuration.proxyConfigurations = try path.proxies()
    return configuration
}

private func answer(
    _ request: URLRequest, _ session: URLSession, answerBytes: Int, watcher: RequestWatcher, reads: (Int32) -> Bool
) async throws -> LoneAnswer {
    let (bytes, response) = try await session.bytes(for: request, delegate: watcher)
    watcher.created(bytes.task)
    // A shared session goes on: what is left unread ends here.
    defer { bytes.task.cancel() }
    guard let response = response as? HTTPURLResponse, !(300..<400).contains(response.statusCode) else {
        throw NoAnswer()
    }
    var body: Data?
    if reads(Int32(response.statusCode)) {
        var read = Data()
        for try await byte in bytes {
            read.append(byte)
            if read.count > answerBytes { break }
        }
        if read.count <= answerBytes { body = read }
    }
    return LoneAnswer(response: response, body: body)
}

/// Follows no redirect, and keeps how far the request got.
final class RequestWatcher: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    private let lock = NSLock()
    private var collected: URLSessionTaskMetrics?
    var metrics: URLSessionTaskMetrics? { lock.withLock { collected } }
    private var task: URLSessionTask?
    private var overdue = false
    /// Its time was over, and it was cancelled for that.
    var late: Bool { lock.withLock { overdue } }

    func urlSession(_ session: URLSession, didCreateTask task: URLSessionTask) { created(task) }

    func created(_ task: URLSessionTask) {
        if lock.withLock({ self.task = task; return overdue }) { task.cancel() }
    }

    /// Cancels the request once `ms` passed, as its own session's limit on
    /// its whole time would.
    func cancel(afterMs ms: Int64) {
        DispatchQueue.global().asyncAfter(deadline: .now() + .milliseconds(Int(ms))) { [weak self] in
            guard let self else { return }
            lock.withLock {
                overdue = true
                return task
            }?.cancel()
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didFinishCollecting metrics: URLSessionTaskMetrics) {
        lock.withLock { collected = metrics }
    }

    func urlSession(
        _ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest
    ) async -> URLRequest? {
        nil
    }
}
