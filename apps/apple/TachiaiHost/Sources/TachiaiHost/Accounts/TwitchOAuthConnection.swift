import Foundation
import TachiaiCore

/// Sends account requests over the device's own connection. Nothing is
/// cached, no cookie is sent or kept, and a redirect is not followed.
public final class TwitchOAuthConnection: NSObject, TwitchOAuthExchange, URLSessionTaskDelegate {
    private let session: URLSession
    private let answerBytes: Int

    public override init() {
        let policy = twitchAccountPolicy()
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpCookieStorage = nil
        configuration.httpShouldSetCookies = false
        configuration.urlCache = nil
        configuration.urlCredentialStorage = nil
        configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
        // URLSession times no connection apart: both waits are one.
        configuration.timeoutIntervalForRequest = Double(max(policy.connectTimeoutMs, policy.readTimeoutMs)) / 1000
        configuration.timeoutIntervalForResource = Double(policy.responseBudgetMs) / 1000
        session = URLSession(configuration: configuration)
        answerBytes = Int(policy.responseLimitBytes)
    }

    deinit { session.invalidateAndCancel() }

    public func send(_ request: TwitchOAuthRequest) async throws(TwitchUnanswered) -> TwitchAnswer {
        guard let url = URL(string: twitchOauthUrl(endpoint: request.endpoint)) else { throw TwitchUnanswered() }
        var sent = URLRequest(url: url)
        sent.httpMethod = request.form == nil ? "GET" : "POST"
        sent.httpBody = request.form.map { Data($0.utf8) }
        sent.httpShouldHandleCookies = false
        sent.setValue("application/json", forHTTPHeaderField: "Accept")
        if request.form != nil {
            sent.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
        }
        if let authorization = request.authorization { sent.setValue(authorization, forHTTPHeaderField: "Authorization") }
        do {
            let (bytes, response) = try await session.bytes(for: sent, delegate: self)
            guard let response = response as? HTTPURLResponse, !(300..<400).contains(response.statusCode) else {
                bytes.task.cancel()
                throw TwitchUnanswered()
            }
            let status = Int32(response.statusCode)
            guard twitchOauthReadsBody(endpoint: request.endpoint, status: status) else {
                bytes.task.cancel()
                return TwitchAnswer(status: status, body: nil)
            }
            var body = Data()
            for try await byte in bytes {
                body.append(byte)
                if body.count > answerBytes { break }
            }
            let complete = body.count <= answerBytes
            if !complete { bytes.task.cancel() }
            return TwitchAnswer(status: status, body: complete ? String(data: body, encoding: .utf8) : nil)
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
