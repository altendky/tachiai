import Foundation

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
    do {
        let answer = try await sendOnce(
            request, through: path, timeoutMs: timeoutMs, budgetMs: budgetMs, answerBytes: answerBytes, reads: reads)
        return TwitchAnswer(
            status: Int32(answer.response.statusCode), body: answer.body.flatMap { String(data: $0, encoding: .utf8) },
            rateReset: answer.response.value(forHTTPHeaderField: "Ratelimit-Reset"),
            contentType: answer.response.value(forHTTPHeaderField: "Content-Type"))
    } catch {
        throw TwitchUnanswered(unreached: (error as? URLError).map { unreached.contains($0.code) } ?? false)
    }
}

/// The network is not there, or not yet, or the connection broke.
private let unreached: Set<URLError.Code> = [
    .notConnectedToInternet, .cannotFindHost, .dnsLookupFailed, .cannotConnectToHost, .networkConnectionLost, .timedOut,
]

struct LoneAnswer {
    let response: HTTPURLResponse
    let body: Data?
}

/// `sendAlone` for any service, with the error as it came.
func sendOnce(
    _ request: URLRequest, through path: RoutePath, timeoutMs: Int64, budgetMs: Int64?, answerBytes: Int, reads: (Int32) -> Bool
) async throws -> LoneAnswer {
    let configuration = URLSessionConfiguration.ephemeral
    configuration.httpCookieStorage = nil
    configuration.httpShouldSetCookies = false
    configuration.urlCache = nil
    configuration.urlCredentialStorage = nil
    configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
    configuration.timeoutIntervalForRequest = Double(timeoutMs) / 1000
    if let budgetMs { configuration.timeoutIntervalForResource = Double(budgetMs) / 1000 }
    configuration.proxyConfigurations = try path.proxies()
    let session = URLSession(configuration: configuration)
    defer { session.invalidateAndCancel() }
    var request = request
    request.httpShouldHandleCookies = false
    let (bytes, response) = try await session.bytes(for: request, delegate: NoRedirects())
    guard let response = response as? HTTPURLResponse, !(300..<400).contains(response.statusCode) else {
        throw URLError(.badServerResponse)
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

private final class NoRedirects: NSObject, URLSessionTaskDelegate {
    func urlSession(
        _ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest
    ) async -> URLRequest? {
        nil
    }
}
