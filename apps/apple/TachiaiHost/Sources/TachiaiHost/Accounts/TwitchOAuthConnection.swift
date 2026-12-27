import Foundation
import TachiaiCore

/// Sends account requests over the device's own connection, or a route.
public struct TwitchOAuthConnection: TwitchOAuthExchange {
    public init() {}

    public func send(_ request: TwitchOAuthRequest) async throws(TwitchUnanswered) -> TwitchAnswer {
        try await Self.send(request, through: .system)
    }

    static func send(_ request: TwitchOAuthRequest, through path: RoutePath) async throws(TwitchUnanswered) -> TwitchAnswer {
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
            sent, through: path, timeoutMs: max(policy.connectTimeoutMs, policy.readTimeoutMs), budgetMs: policy.responseBudgetMs,
            answerBytes: Int(policy.responseLimitBytes)
        ) { twitchOauthReadsBody(endpoint: request.endpoint, status: $0) }
    }
}
