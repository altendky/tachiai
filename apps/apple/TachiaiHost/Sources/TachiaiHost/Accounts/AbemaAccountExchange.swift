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

/// An answer to a TV sign-in's device-token poll or its device session's
/// renewal (#1989; Android's `AbemaDeviceTokenReply`): its status, its body
/// when it was read (a 200, or a 4xx refusal that is JSON) and its
/// `Set-Cookie` headers. The body and cookies are secret and stay in memory.
struct AbemaDeviceReply: Sendable, Redacted {
    let status: Int32
    let body: String?
    let cookies: [String]
}

/// Why an account request has no answer: nothing about the account or the
/// request is kept.
struct AbemaAccountUnanswered: Error {}

/// ABEMA's account requests (the profile and the email registration) of one
/// instance: a GET with only the bearer. A TV sign-in also polls ABEMA's
/// device token with the guest's bearer, and its device session renews
/// with its cookie and no bearer (`post`).
protocol AbemaAccountExchange: Sendable {
    func get(_ instance: String, url: String, bearer: String, timeoutMs: Int64) async throws -> AbemaAccountReply
    /// One POST of a JSON `body`, with `bearer` or `cookie` when given.
    func post(
        _ instance: String, url: String, body: String, bearer: String?, cookie: String?, timeoutMs: Int64
    ) async throws -> AbemaDeviceReply
}

extension AbemaAccountExchange {
    /// None by default (Android's transport refuses it).
    func post(
        _ instance: String, url: String, body: String, bearer: String?, cookie: String?, timeoutMs: Int64
    ) async throws -> AbemaDeviceReply {
        throw AbemaAccountUnanswered()
    }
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

    /// As Android's transport sends a device-token poll or a renewal: no
    /// cookie but `cookie` is sent and none is kept, and the answer's
    /// `Set-Cookie` headers are returned. A 200's body, or a 4xx's that is
    /// JSON, is read when it is strict UTF-8 within the core's size; any
    /// other body is not.
    func post(
        _ instance: String, url: String, body: String, bearer: String?, cookie: String?, timeoutMs: Int64
    ) async throws -> AbemaDeviceReply {
        let sent = Data(body.utf8)
        guard let parsed = URL(string: url), parsed.scheme == "https", sent.count <= Int(abemaAccountBytes().requestBytes)
        else { throw AbemaAccountUnanswered() }
        var request = URLRequest(url: parsed)
        request.httpMethod = "POST"
        request.httpBody = sent
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        if let bearer { request.setValue("Bearer \(bearer)", forHTTPHeaderField: "Authorization") }
        if let cookie { request.setValue(cookie, forHTTPHeaderField: "Cookie") }
        let limit = Int(abemaAccountBytes().responseBytes)
        do {
            return try await routes.through(instance, for: .abemaAccountSession) { path in
                let answer = try await sendOnce(
                    request, through: path, timeoutMs: timeoutMs, budgetMs: timeoutMs, answerBytes: limit,
                    reads: { $0 == 200 || (400...499).contains($0) })
                let status = Int32(answer.response.statusCode)
                // The client joins repeated headers into one; the core splits them.
                let cookies =
                    answer.response.value(forHTTPHeaderField: "Set-Cookie").map { revealAbemaSetCookieHeaders(joined: $0) } ?? []
                let json = abemaAccountContentType(value: answer.response.value(forHTTPHeaderField: "Content-Type"))
                let text = json ? answer.body.flatMap { String(data: $0, encoding: .utf8) } : nil
                return AbemaDeviceReply(status: status, body: text, cookies: cookies)
            }
        } catch { throw AbemaAccountUnanswered() }
    }
}
