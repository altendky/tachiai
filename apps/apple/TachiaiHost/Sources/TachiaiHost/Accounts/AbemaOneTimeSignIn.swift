import Foundation
import TachiaiCore

/// The fresh guest a TV's ID and one-time password sign-in sends with
/// (#2040; Android's `AbemaAccountValidationContext`), fresh until
/// `deadlineMs` on the monotonic clock. Memory only: never logged or saved.
struct AbemaSignInGuest: Sendable, Redacted {
    let guestId: String
    let guestBearer: String
    let deadlineMs: Int64
}

/// The ABEMA ID and one-time password a TV sign-in sends once (#2040).
/// Memory only: never logged, saved or shown again.
struct AbemaOneTimeCredentials: Sendable, Redacted {
    let id: String
    let password: String
}

/// How a TV's ID and one-time password sign-in ended.
enum AbemaOneTimeSignInResult: Sendable, Redacted {
    /// The account passed the checks; the caller saves it with its device
    /// session, as the QR sign-in's.
    case approved(AbemaCandidate, AbemaDeviceSessionValues)
    /// Without an account: the core's failure, or nil when cancelled.
    case failed(AbemaOneTimeSignInFailure?)
}

/// ABEMA's TV sign-in with the account's ID and a one-time password (#2040;
/// Android's `requestAbemaOneTimeSignIn`), saved and renewed as the QR
/// sign-in's. `prepare` asks ABEMA's page for a fresh guest, whose bearer
/// sends the sign-in once over the instance's route. It is never sent again
/// by itself: the password works once, so a lost answer may have spent it and
/// the user issues a new one. The shared core reads the answer
/// (`abemaOneTimeSignInCheck`: the account's bearer names the guest's
/// device, and the `user_session` cookie that renews it was set); then the
/// QR sign-in's account checks run. The ID, password, tokens, device ID and
/// cookie stay here and in the result; only progress reaches the caller.
/// Cancelling the task cancels the sign-in.
@MainActor
func requestAbemaOneTimeSignIn(
    prepare: @escaping @Sendable () async -> AbemaSignInGuest?, exchange: any AbemaAccountExchange, instance: String,
    credentials: AbemaOneTimeCredentials, clock: AccountClock, log: (String) -> Void = AbemaAccountLog.write,
    onProgress: (AbemaOneTimeSignInProgress) -> Void = { _ in }
) async -> AbemaOneTimeSignInResult {
    let requestMs = abemaAccountLimits().requestMs
    func failed(_ failure: AbemaAccountFailure) -> AbemaOneTimeSignInResult {
        .failed(Task.isCancelled ? nil : .account(failure: failure))
    }
    func get(_ phase: AbemaAccountLog.Phase, _ request: AbemaRequest, _ bearer: String) async throws -> AbemaAccountReply {
        guard let url = abemaRequestUrl(request: request) else { throw AbemaAccountUnanswered() }
        let reply = try await exchange.get(instance, url: url, bearer: bearer, timeoutMs: requestMs)
        log(AbemaAccountLog.request(phase, http: reply.status))
        return reply
    }

    onProgress(.signingIn)
    guard let body = try? revealAbemaOneTimePasswordLoginBody(userId: credentials.id, password: credentials.password),
        let url = abemaRequestUrl(request: .oneTimePasswordLogin)
    else { return failed(.refused) }
    guard let guest = await prepare() else { return failed(.temporary) }
    // The page's guest is fresh for its original deadline only.
    guard !Task.isCancelled else { return .failed(nil) }
    guard clock.monotonicMs() < guest.deadlineMs else { return failed(.temporary) }
    let reply: AbemaDeviceReply
    do {
        reply = try await exchange.post(instance, url: url, body: body, bearer: guest.guestBearer, cookie: nil, timeoutMs: requestMs)
    } catch {
        return failed(.temporary)
    }
    guard !Task.isCancelled else { return .failed(nil) }
    let now = clock.wallMs()
    let check = abemaOneTimeSignInCheck(
        status: reply.status, body: reply.body, setCookie: reply.cookies, guestId: guest.guestId,
        guestBearer: guest.guestBearer, nowMs: now)
    if let failure = check.failure { return .failed(failure) }
    guard let answer = reply.body,
        let bearer = try? revealAbemaDeviceTokenValue(body: answer, field: .accessToken),
        let userId = try? revealAbemaDeviceTokenValue(body: answer, field: .userId),
        let expiresAtMs = try? abemaBearerExpiryMs(bearer: bearer, userId: userId, nowMs: now),
        let deviceId = try? revealAbemaDeviceGrantDeviceId(body: answer, guestId: guest.guestId, nowMs: now),
        let cookie = revealAbemaDeviceSessionCookie(answer: .oneTimePassword, setCookie: reply.cookies, previous: nil)
    else { return failed(.refused) }
    let grant = AbemaCandidate(userId: userId, bearer: bearer, expiresAtMs: expiresAtMs)
    onProgress(.validating)
    let failure: AbemaAccountFailure?
    do {
        failure = try await abemaNewAccountFailure(grant, guestId: guest.guestId, get: get)
    } catch {
        return failed(.temporary)
    }
    guard !Task.isCancelled else { return .failed(nil) }
    if let failure { return failed(failure) }
    guard grant.expiresAtMs > clock.wallMs() else { return failed(.expired) }
    return .approved(grant, AbemaDeviceSessionValues(deviceId: deviceId, cookie: cookie))
}
