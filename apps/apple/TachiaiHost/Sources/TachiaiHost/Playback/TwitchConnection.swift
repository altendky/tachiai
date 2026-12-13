import Foundation
import TachiaiCore

/// Sends Twitch requests over the device's own connection. Nothing is cached,
/// no cookie is sent or kept, and a redirect is not followed.
public final class TwitchConnection: NSObject, TwitchExchange, URLSessionTaskDelegate {
    private let helix: URLSession
    private let gql: URLSession

    public override init() {
        func session(_ api: TwitchApiRequest) -> URLSession {
            let limits = twitchRequestLimits(request: api)
            let configuration = URLSessionConfiguration.ephemeral
            configuration.httpCookieStorage = nil
            configuration.httpShouldSetCookies = false
            configuration.urlCache = nil
            configuration.urlCredentialStorage = nil
            configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
            // URLSession times no connection apart: both waits are one.
            configuration.timeoutIntervalForRequest = Double(max(limits.connectTimeoutMs, limits.readTimeoutMs)) / 1000
            if let budget = limits.budgetMs { configuration.timeoutIntervalForResource = Double(budget) / 1000 }
            return URLSession(configuration: configuration)
        }
        helix = session(.helix)
        gql = session(.gql)
    }

    deinit {
        helix.invalidateAndCancel()
        gql.invalidateAndCancel()
    }

    public func send(_ request: TwitchRequest) async throws(TwitchUnanswered) -> TwitchAnswer {
        let method = request.body == nil ? "GET" : "POST"
        let admitted = switch request.api {
        case .helix: twitchHelixUrlValid(url: request.url)
        case .gql: twitchApiRequestAdmitted(method: method, url: request.url)
        }
        guard admitted, let url = URL(string: request.url) else { throw TwitchUnanswered() }
        var sent = URLRequest(url: url)
        sent.httpMethod = method
        sent.httpBody = request.body.map { Data($0.utf8) }
        sent.httpShouldHandleCookies = false
        for header in request.headers { sent.setValue(header.value, forHTTPHeaderField: header.name) }
        do {
            let session = request.api == .helix ? helix : gql
            let (bytes, response) = try await session.bytes(for: sent, delegate: self)
            guard let response = response as? HTTPURLResponse, !(300..<400).contains(response.statusCode) else {
                bytes.task.cancel()
                throw TwitchUnanswered()
            }
            var body = Data()
            for try await byte in bytes {
                body.append(byte)
                if body.count > request.answerBytes { break }
            }
            let complete = body.count <= request.answerBytes
            if !complete { bytes.task.cancel() }
            return TwitchAnswer(
                status: Int32(response.statusCode), body: complete ? String(data: body, encoding: .utf8) : nil,
                rateReset: response.value(forHTTPHeaderField: "Ratelimit-Reset"))
        } catch {
            throw TwitchUnanswered()
        }
    }

    public func urlSession(
        _ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest
    ) async -> URLRequest? {
        nil
    }
}
