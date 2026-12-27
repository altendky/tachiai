import Foundation
import TachiaiCore

/// Sends Twitch requests over the device's own connection, or a route.
public struct TwitchConnection: TwitchExchange {
    public init() {}

    public func send(_ request: TwitchRequest) async throws(TwitchUnanswered) -> TwitchAnswer {
        try await Self.send(request, through: .system)
    }

    static func send(_ request: TwitchRequest, through path: RoutePath) async throws(TwitchUnanswered) -> TwitchAnswer {
        let method = request.body == nil ? "GET" : "POST"
        let admitted = switch request.api {
        case .helix: twitchHelixUrlValid(url: request.url)
        case .gql: twitchApiRequestAdmitted(method: method, url: request.url)
        }
        guard admitted, let url = URL(string: request.url) else { throw TwitchUnanswered() }
        var sent = URLRequest(url: url)
        sent.httpMethod = method
        sent.httpBody = request.body.map { Data($0.utf8) }
        for header in request.headers { sent.setValue(header.value, forHTTPHeaderField: header.name) }
        let limits = twitchRequestLimits(request: request.api)
        // URLSession times no connection apart: both waits are one.
        return try await sendAlone(
            sent, through: path, timeoutMs: max(limits.connectTimeoutMs, limits.readTimeoutMs), budgetMs: limits.budgetMs,
            answerBytes: request.answerBytes)
    }
}
