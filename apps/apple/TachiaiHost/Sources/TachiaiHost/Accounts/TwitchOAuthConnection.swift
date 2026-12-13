import Foundation
import TachiaiCore

/// Sends account requests over the device's own connection.
public struct TwitchOAuthConnection: TwitchOAuthExchange {
    public init() {}

    public func send(_ request: TwitchOAuthRequest) async throws(TwitchUnanswered) -> TwitchAnswer {
        let policy = twitchAccountPolicy()
        guard let url = URL(string: twitchOauthUrl(endpoint: request.endpoint)) else { throw TwitchUnanswered() }
        var sent = URLRequest(url: url)
        sent.httpMethod = request.form == nil ? "GET" : "POST"
        sent.httpBody = request.form.map { Data($0.utf8) }
        sent.setValue("application/json", forHTTPHeaderField: "Accept")
        if request.form != nil {
            sent.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
        }
        if let authorization = request.authorization { sent.setValue(authorization, forHTTPHeaderField: "Authorization") }
        // URLSession times no connection apart: both waits are one.
        return try await sendAlone(
            sent, timeoutMs: max(policy.connectTimeoutMs, policy.readTimeoutMs), budgetMs: policy.responseBudgetMs,
            answerBytes: Int(policy.responseLimitBytes), patienceMs: request.patienceMs
        ) { twitchOauthReadsBody(endpoint: request.endpoint, status: $0) }
    }
}
