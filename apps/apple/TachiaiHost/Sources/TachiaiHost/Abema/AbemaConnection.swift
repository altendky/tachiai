import Foundation
import TachiaiCore

/// ABEMA's public requests, each on a connection of its own unless its path
/// shares them (#1749): no cookie, cache or redirect.
public struct AbemaConnection: AbemaConnecting {
    public init() {}

    public func get(_ request: AbemaPublicRequest, through path: RoutePath) async throws -> AbemaPublicAnswer {
        guard let url = URL(string: request.url), url.scheme == "https" else { throw URLError(.badURL) }
        var sent = URLRequest(url: url)
        sent.setValue(request.accept, forHTTPHeaderField: "Accept")
        let watcher = RequestWatcher()
        let answer: LoneAnswer
        do {
            answer = try await sendOnce(
                sent, through: path, timeoutMs: request.timeoutMs, budgetMs: request.budgetMs, answerBytes: request.answerBytes,
                watcher: watcher, reads: { $0 == 200 })
        } catch let error as URLError {
            throw AbemaUnanswered(transport: TransportRecord(error, watcher, path))
        }
        let fields = answer.response
        return AbemaPublicAnswer(
            status: Int32(fields.statusCode), contentType: fields.value(forHTTPHeaderField: "Content-Type"),
            contentLength: fields.value(forHTTPHeaderField: "Content-Length").flatMap { Int64($0) },
            contentEncoding: fields.value(forHTTPHeaderField: "Content-Encoding"),
            retryAfter: fields.value(forHTTPHeaderField: "Retry-After"), body: answer.body,
            timing: watcher.metrics.flatMap(Self.timing))
    }

    /// How the request got its connection, for a Debug build's notes.
    private static func timing(_ metrics: URLSessionTaskMetrics) -> AbemaRequestTiming? {
        guard let last = metrics.transactionMetrics.last else { return nil }
        func ms(_ start: Date?, _ end: Date?) -> Int64? {
            guard let start, let end else { return nil }
            return Int64((end.timeIntervalSince(start) * 1000).rounded())
        }
        return AbemaRequestTiming(
            dnsMs: ms(last.domainLookupStartDate, last.domainLookupEndDate), connectMs: ms(last.connectStartDate, last.connectEndDate),
            tlsMs: ms(last.secureConnectionStartDate, last.secureConnectionEndDate), reused: last.isReusedConnection)
    }
}
