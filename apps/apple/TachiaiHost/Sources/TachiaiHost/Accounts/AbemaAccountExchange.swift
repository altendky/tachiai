import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
import TachiaiCore

/// An answer to an account request: its status, and a 200's body, already
/// checked (Android's `AbemaAccountTransport`).
struct AbemaAccountReply: Sendable {
    let status: Int32
    let body: String?
}

/// Why an account request has no answer: nothing about the account or the
/// request is kept.
struct AbemaAccountUnanswered: Error {}

/// ABEMA's account requests (the profile and the email registration) of one
/// instance: a GET with only the bearer.
protocol AbemaAccountExchange: Sendable {
    func get(_ instance: String, url: String, bearer: String, timeoutMs: Int64) async throws -> AbemaAccountReply
}

/// Each request on the instance's route for account checks, as Android's
/// `AbemaAccountTransport`: no cookie, cache or redirect; a 200 must be JSON
/// of at most the core's size, in strict UTF-8.
struct RoutedAbemaAccount: AbemaAccountExchange {
    let routes: ProviderRoutes

    func get(_ instance: String, url: String, bearer: String, timeoutMs: Int64) async throws -> AbemaAccountReply {
        guard let parsed = URL(string: url), parsed.scheme == "https" else { throw AbemaAccountUnanswered() }
        var request = URLRequest(url: parsed)
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.setValue("Bearer \(bearer)", forHTTPHeaderField: "Authorization")
        let limit = Int(abemaAccountBytes().responseBytes)
        do {
            return try await routes.through(instance, for: .abemaAccountSession) { path in
                let answer = try await sendOnce(
                    request, through: path, timeoutMs: timeoutMs, budgetMs: timeoutMs, answerBytes: limit, reads: { $0 == 200 })
                let status = Int32(answer.response.statusCode)
                guard status == 200 else { return AbemaAccountReply(status: status, body: nil) }
                guard abemaAccountContentType(value: answer.response.value(forHTTPHeaderField: "Content-Type")),
                    let body = answer.body, let text = String(data: body, encoding: .utf8)
                else { throw AbemaAccountUnanswered() }
                return AbemaAccountReply(status: status, body: text)
            }
        } catch { throw AbemaAccountUnanswered() }
    }
}
