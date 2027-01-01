import Foundation
import TachiaiCore

/// A TV sign-in's challenge (#1989; Android's `AbemaPreparedDeviceLink`),
/// prepared on ABEMA's page by a fresh guest: the guest, the token request
/// body the page built (it holds the device code) and what the screen shows.
/// Memory only: never logged or saved, and shown only as the verification
/// link (a QR code) and the user code.
struct AbemaPreparedDeviceLink: Sendable, Redacted {
    let guestId: String
    let guestBearer: String
    let tokenBody: String
    let userCode: String
    let verificationUri: String
    /// The challenge's lifetime in seconds.
    let expiresIn: Int64

    var activation: AbemaDeviceActivation { AbemaDeviceActivation(verificationUri: verificationUri, userCode: userCode) }
}

/// What a TV sign-in's screen shows while the user approves it in ABEMA's
/// phone app: the complete verification link with the code in it (the
/// challenge's `verification_uri_complete`, which the core checks) as a QR
/// code, and the user code beside it.
public struct AbemaDeviceActivation: Equatable, Sendable, Redacted {
    public let verificationUri: String
    public let userCode: String
}

/// The device session a TV sign-in saves with its account (#1989): the
/// device ID its bearers name and ABEMA's `user_session` cookie, which
/// renew it. Secret.
struct AbemaDeviceSessionValues: Equatable, Sendable, Redacted {
    let deviceId: String
    let cookie: String
}

/// A TV sign-in's display (Android's `AbemaDeviceSignInView`): the core's
/// progress, and the activation while the core shows it; for an ID and
/// one-time password sign-in (#2040) its own progress alone. Nothing else of
/// the sign-in reaches a screen.
public struct AbemaDeviceSignInView: Equatable, Sendable {
    public let progress: AbemaDeviceSignInProgress?
    public let activation: AbemaDeviceActivation?
    public let oneTime: AbemaOneTimeSignInProgress?

    init(progress: AbemaDeviceSignInProgress?, activation: AbemaDeviceActivation?, oneTime: AbemaOneTimeSignInProgress? = nil) {
        self.progress = progress
        self.activation = activation
        self.oneTime = oneTime
    }
}

/// How a TV sign-in ended.
enum AbemaDeviceSignInResult: Sendable, Redacted {
    /// The account passed the checks; the caller saves it with its device
    /// session.
    case approved(AbemaCandidate, AbemaDeviceSessionValues)
    /// Without an account: the core's failure, or nil when cancelled.
    case failed(AbemaAccountFailure?)
}

/// Whether the account section is on screen, for a TV sign-in: it pauses
/// while the app is away (Twitch's sign-in keeps the same in its account).
/// Leaving counts a pause and stops the request in flight, which the core
/// then reads as held.
@MainActor
final class AbemaDeviceForeground {
    private(set) var shown: Bool
    /// How many times the app has left.
    private(set) var pauses: Int64 = 0
    private var returning: [UUID: CheckedContinuation<Void, Never>] = [:]
    private var requests: [UUID: @Sendable () -> Void] = [:]

    init(shown: Bool) { self.shown = shown }

    func set(_ value: Bool) {
        guard value != shown else { return }
        shown = value
        if value {
            for waiter in returning.values { waiter.resume() }
            returning = [:]
        } else {
            pauses += 1
            for stop in requests.values { stop() }
        }
    }

    /// Waits until the section is on screen or the task is cancelled.
    func returned() async {
        let id = UUID()
        await withTaskCancellationHandler {
            await withCheckedContinuation { waiter in
                if shown || Task.isCancelled { waiter.resume() } else { returning[id] = waiter }
            }
        } onCancel: {
            Task { @MainActor in self.release(id) }
        }
    }

    private func release(_ id: UUID) { returning.removeValue(forKey: id)?.resume() }

    /// Runs one request, which leaving the screen or cancelling stops.
    func request<T: Sendable>(_ work: @escaping @Sendable () async throws -> T) async throws -> T {
        let task = Task { try await work() }
        let id = UUID()
        requests[id] = { task.cancel() }
        defer { requests[id] = nil }
        return try await withTaskCancellationHandler { try await task.value } onCancel: { task.cancel() }
    }
}

/// ABEMA's TV sign-in (#1989; Android's `requestAbemaDeviceSignIn`), as
/// Twitch's device sign-in runs: the core's `abemaDeviceSignInApply` decides
/// each step (when to ask for the code, poll, pause and check the account)
/// and what each answer means. `prepare` asks ABEMA's page for a fresh
/// guest's challenge; the instance's route then polls ABEMA's device token
/// and checks the approved account (not the guest's, with a registered
/// email). The approved answer must name the guest's device and set the
/// `user_session` cookie that renews it; without it nothing is kept. The
/// code, tokens, device ID and cookie stay here and in the result; only
/// progress and the activation reach the caller. Cancelling the task
/// cancels the sign-in.
@MainActor
func requestAbemaDeviceSignIn(
    prepare: @escaping @Sendable () async -> AbemaPreparedDeviceLink?, exchange: any AbemaAccountExchange,
    instance: String, foreground: AbemaDeviceForeground, clock: AccountClock,
    log: (String) -> Void = AbemaAccountLog.write,
    onProgress: (AbemaDeviceSignInProgress) -> Void = { _ in },
    onActivation: (AbemaDeviceActivation) -> Void = { _ in }
) async -> AbemaDeviceSignInResult {
    let requestMs = abemaAccountLimits().requestMs
    var state: AbemaDeviceSignInState?
    var link: AbemaPreparedDeviceLink?
    var granted: AbemaDeviceReply?
    var grant: AbemaCandidate?
    var session: AbemaDeviceSessionValues?
    func at() -> AbemaDeviceSignInMoment {
        AbemaDeviceSignInMoment(nowMs: clock.monotonicMs(), foreground: foreground.shown, pauses: foreground.pauses)
    }
    func apply(_ event: AbemaDeviceSignInEvent) -> AbemaDeviceSignInAction {
        let applied = abemaDeviceSignInApply(state: state, events: [Task.isCancelled ? .cancel : event])
        state = applied.state
        guard let outcome = applied.outcomes.last else { return .ended(failure: nil) }
        for progress in outcome.progress { onProgress(progress) }
        return outcome.action
    }
    /// A request stopped because the section left the screen was held by
    /// the pause; any other went unanswered.
    func held(since pauses: Int64) -> Bool { !foreground.shown || foreground.pauses != pauses }
    /// One POST or GET over the instance's route, within one request's time.
    func post(_ url: String, _ body: String, bearer: String) async throws -> AbemaDeviceReply {
        try await foreground.request {
            try await exchange.post(instance, url: url, body: body, bearer: bearer, cookie: nil, timeoutMs: requestMs)
        }
    }
    func get(_ phase: AbemaAccountLog.Phase, _ request: AbemaRequest, bearer: String) async throws -> AbemaAccountReply {
        guard let url = abemaRequestUrl(request: request) else { throw AbemaAccountUnanswered() }
        let reply = try await foreground.request {
            try await exchange.get(instance, url: url, bearer: bearer, timeoutMs: requestMs)
        }
        log(AbemaAccountLog.request(phase, http: reply.status))
        return reply
    }

    var action = apply(.start(at: at()))
    while true {
        switch action {
        case .awaitForeground:
            await foreground.returned()
            action = apply(.tick(at: at()))
        case .requestDeviceCode:
            let prepared = await prepare()
            // The page ends without a challenge for any refusal or lost
            // route; it is temporary.
            guard let prepared else {
                action = apply(.failed(failure: .temporary))
                continue
            }
            link = prepared
            action = apply(.deviceCode(at: at(), status: 200, expiresIn: prepared.expiresIn))
        case .showActivation:
            guard let link else {
                action = apply(.failed(failure: .refused))
                continue
            }
            onActivation(link.activation)
            action = apply(.tick(at: at()))
        case .wait(let untilMs):
            try? await clock.sleep(max(0, untilMs - clock.monotonicMs()))
            action = apply(.tick(at: at()))
        case .poll:
            guard let link, let url = abemaRequestUrl(request: .deviceToken) else {
                action = apply(.failed(failure: .refused))
                continue
            }
            let pauses = foreground.pauses
            do {
                let reply = try await post(url, link.tokenBody, bearer: link.guestBearer)
                granted = reply
                // A refusal's code as the core reads it, when it has one.
                let refusal = reply.status == 200 ? nil : reply.body.map { abemaDeviceTokenRefusal(body: $0) }
                action = apply(.pollAnswer(at: at(), status: reply.status, refusal: refusal))
            } catch {
                action = held(since: pauses) ? apply(.pollUnanswered(at: at(), held: true)) : apply(.pollUnreached(at: at()))
            }
        case .readToken:
            let reply = granted
            granted = nil
            guard let link, let reply, let body = reply.body else {
                action = apply(.failed(failure: .refused))
                continue
            }
            let now = clock.wallMs()
            // The core's checks: the approved account is not the guest's,
            // its bearer names the guest's device with an expiry ahead, and
            // the answer set the renewal cookie.
            let check = abemaDeviceSignInGrantCheck(
                body: body, setCookie: reply.cookies, guestId: link.guestId, guestBearer: link.guestBearer, nowMs: now)
            guard check.accepted,
                let bearer = try? revealAbemaDeviceTokenValue(body: body, field: .accessToken),
                let userId = try? revealAbemaDeviceTokenValue(body: body, field: .userId),
                let expiresAtMs = try? abemaBearerExpiryMs(bearer: bearer, userId: userId, nowMs: now),
                let deviceId = try? revealAbemaDeviceGrantDeviceId(body: body, guestId: link.guestId, nowMs: now),
                let cookie = revealAbemaDeviceSessionCookie(answer: .token, setCookie: reply.cookies, previous: nil)
            else {
                action = apply(.failed(failure: check.failure ?? .refused))
                continue
            }
            grant = AbemaCandidate(userId: userId, bearer: bearer, expiresAtMs: expiresAtMs)
            session = AbemaDeviceSessionValues(deviceId: deviceId, cookie: cookie)
            action = apply(.token(at: at(), lifetimeMs: expiresAtMs - now))
        case .validate:
            guard let link, let grant else {
                action = apply(.failed(failure: .refused))
                continue
            }
            let pauses = foreground.pauses
            do {
                let failure = try await abemaNewAccountFailure(grant, guestId: link.guestId, get: get)
                action = apply(.validation(at: at(), failure: failure))
            } catch {
                action = apply(.validationUnanswered(at: at(), held: held(since: pauses)))
            }
        case .approved:
            guard let grant, let session else { return .failed(.refused) }
            return .approved(grant, session)
        case .ended(let failure): return .failed(failure)
        case .none: return .failed(Task.isCancelled ? nil : .temporary)
        }
    }
}

/// The email sign-in's checks of a TV sign-in's new account (#1989, #2040):
/// the profile names the account and not the guest, then an email is
/// registered. An inconclusive answer does not verify a new sign-in. Nil
/// when both passed. `get` sends one request with the account's bearer.
@MainActor
func abemaNewAccountFailure(
    _ account: AbemaCandidate, guestId: String,
    get: (AbemaAccountLog.Phase, AbemaRequest, String) async throws -> AbemaAccountReply
) async throws -> AbemaAccountFailure? {
    let profile: AbemaAccountProfile
    let reply = try await get(.profile, .profile(userId: account.userId), account.bearer)
    switch abemaProfileAnswer(status: reply.status) {
    case .read:
        guard let body = reply.body, let named = try? abemaProfileUserId(body: body) else { return .refused }
        profile = .identity(userId: named)
    case .rejected: profile = .rejected
    case .inconclusive: profile = .inconclusive
    }
    let profileCheck = abemaAccountProfileCheck(profile: profile, userId: account.userId, guestId: guestId)
    if let failure = abemaAccountCheckFailure(check: profileCheck, inconclusiveTemporary: false) { return failure }
    let email = try await get(.email, .email(userId: account.userId), account.bearer)
    guard let registration = try? abemaEmailRegistration(status: email.status, body: email.status == 200 ? email.body : nil)
    else { return .refused }
    return abemaAccountCheckFailure(check: abemaAccountEmailCheck(registration: registration), inconclusiveTemporary: false)
}
