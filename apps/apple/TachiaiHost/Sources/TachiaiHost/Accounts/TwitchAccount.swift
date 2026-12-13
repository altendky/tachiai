import Foundation
import TachiaiCore

/// How a saved account's checks treat what #1618 asks the user: these are
/// Android's inputs to the core's machine (`twitchUpkeepApply`).
struct TwitchUpkeepPolicy: Sendable {
    /// A check's time limit, and so a refresh's.
    var limit = TwitchUpkeepLimit.check
    /// Whether a check also revokes a token an interrupted Reconnect left.
    var revokesLeftover = false
    /// A Forget's cleared record keeps its token until it is revoked.
    var forgetKeepsToken = true
    /// Leaving the app stops a check, as on Android. A refresh stopped after
    /// its request leaves an account that needs reconnecting. When this is
    /// unset a check goes on; the app must then also ask iOS for time to
    /// finish it (`beginBackgroundTask`), or it is suspended with it.
    var stopsInBackground = true
}

/// The clocks an account reads, and its waits.
struct AccountClock: Sendable {
    /// Milliseconds that go on while the phone sleeps or the app is suspended.
    let monotonicMs: @Sendable () -> Int64
    let wallMs: @Sendable () -> Int64
    let sleep: @Sendable (Int64) async throws -> Void

    static let device: AccountClock = {
        let start = ContinuousClock.now
        return AccountClock(
            monotonicMs: { Int64((ContinuousClock.now - start) / .milliseconds(1)) },
            wallMs: { Int64(Date().timeIntervalSince1970 * 1000) },
            sleep: { try await Task.sleep(for: .milliseconds($0)) })
    }()
}

/// What a sign-in shows while it runs.
public struct TwitchActivation: Equatable, Sendable, Redacted {
    public let userCode: String
    /// Twitch's activation page with the code filled in.
    public let link: String
}

enum TwitchSignInUpdate: Sendable {
    case progress(TwitchSignInProgress)
    case activation(TwitchActivation)
}

/// How a Connect ended.
enum TwitchConnectEnd: Equatable, Sendable {
    /// The sign-in was accepted, and how its saving leaves the account.
    case accepted(TwitchSessionOutcome)
    case failed(TwitchSignInFailure)
    case cancelled
    /// The account's record could not be written, so no sign-in began.
    case notStarted
}

/// Whose account a listing is read with.
struct TwitchHolder: Sendable, Redacted {
    let userId: String
    /// The saved record the token came from: a later one is another.
    let generation: String
    let token: TwitchToken
}

/// One provider instance's saved Twitch account: its sign-in, checks, refresh
/// and Forget (Android's `TwitchCatalogSession`). The app has one for each
/// instance, so its operations take turns: a refresh token is sent by one
/// check only, after its marker is stored, and a later caller or launch finds
/// the marker or the new pair. The core orders the steps and says what each
/// answer, lost request or failed write means; the requests, the record and
/// every token stay here.
public actor TwitchAccount {
    /// The saved pair as its last check left it.
    private struct Lease {
        let token: TwitchToken
        let validatedAtMs: Int64
        /// Until then Twitch's hourly validation, or the pair's own expiry,
        /// is not yet due.
        let deadlineMs: Int64
        /// The record it came from, and its deadline on the wall clock, where
        /// a pair's own expiry does not move with each reading of the clocks.
        let generation: String
        let userId: String
        let wallDeadlineMs: Int64
    }

    /// One check under way.
    private struct Check {
        /// The account's revision it began with.
        let revision: Int
        var state: TwitchUpkeepState?
        var pair: TwitchPair?
        var issued: TwitchIssued?
        /// The lifetime its last validation stated.
        var lifetimeMs: Int64?
        var adopted: TwitchSessionOutcome?
    }

    private let grants: TwitchGrantStore
    private let exchange: any TwitchOAuthExchange
    private let clock: AccountClock
    private let policy: TwitchUpkeepPolicy

    private var lease: Lease?
    /// How the last check left the account.
    private(set) var outcome = TwitchSessionOutcome(state: .unverified, failure: nil)
    /// Connect and Forget end what began before them.
    private var revision = 0
    private var foreground: Bool
    private var pauses: Int64 = 0
    private var returning: [UUID: CheckedContinuation<Void, Never>] = [:]
    private var checking = false
    /// The request of the check under way.
    private var request: Task<TwitchAnswer, any Error>?
    /// When a check a playing feed asked for may run again.
    private var maintenanceDueMs: Int64 = 0
    /// That check was made, and the pair's expiry leaves no later one.
    private var maintained = false
    private var maintaining = false

    init(
        grants: TwitchGrantStore, exchange: any TwitchOAuthExchange, clock: AccountClock, policy: TwitchUpkeepPolicy,
        foreground: Bool
    ) {
        self.grants = grants
        self.exchange = exchange
        self.clock = clock
        self.policy = policy
        self.foreground = foreground
    }

    // MARK: Turns

    private var taken = false
    private var waiting: [CheckedContinuation<Void, Never>] = []

    /// Runs `operation` once every one before it has ended, and to its end
    /// even when its caller is gone.
    private func turn<T: Sendable>(_ operation: @escaping @Sendable (isolated TwitchAccount) async -> T) async -> T {
        await Task { await self.next(operation) }.value
    }

    private func next<T: Sendable>(_ operation: @Sendable (isolated TwitchAccount) async -> T) async -> T {
        if taken { await withCheckedContinuation { waiting.append($0) } } else { taken = true }
        defer { if waiting.isEmpty { taken = false } else { waiting.removeFirst().resume() } }
        return await operation(self)
    }

    /// Who asked for a check: the account's revision then, and whether they
    /// still want it.
    private final class Asker: @unchecked Sendable {
        let revision: Int
        private let lock = NSLock()
        private var left = false

        init(revision: Int) { self.revision = revision }
        var gone: Bool { lock.withLock { left } }
        func leave() { lock.withLock { left = true } }
    }

    /// A turn for an operation that may check the account. A caller cancelled
    /// before that turn comes needs no check; one that began goes on.
    private func asking<T: Sendable>(
        _ operation: @escaping @Sendable (isolated TwitchAccount, Asker) async -> T
    ) async -> T {
        let asker = Asker(revision: revision)
        return await withTaskCancellationHandler {
            await turn { account in await operation(account, asker) }
        } onCancel: {
            asker.leave()
        }
    }

    /// Waits for the operations accepted so far.
    func settled() async { await turn { _ in } }

    private var forgets = 0
    private var afterForgets: [CheckedContinuation<Void, Never>] = []

    /// Waits for the Forgets accepted so far, and for no check.
    func forgotten() async {
        while forgets > 0 { await withCheckedContinuation { afterForgets.append($0) } }
    }

    // MARK: The app's foreground

    func setForeground(_ value: Bool) {
        guard value != foreground else { return }
        foreground = value
        if value {
            for waiter in returning.values { waiter.resume() }
            returning = [:]
        } else {
            pauses += 1
            if policy.stopsInBackground { request?.cancel() }
        }
    }

    /// Waits until the app is in the foreground or the task is cancelled.
    private func returned() async {
        let id = UUID()
        await withTaskCancellationHandler {
            await withCheckedContinuation { waiter in
                if foreground || Task.isCancelled { waiter.resume() } else { returning[id] = waiter }
            }
        } onCancel: {
            Task { await self.release(id) }
        }
    }

    private func release(_ id: UUID) { returning.removeValue(forKey: id)?.resume() }

    // MARK: Reading the account

    /// How the record stands, without asking Twitch. The marker of a refresh
    /// under way does not say yet how that ends.
    func summary() async -> TwitchSessionOutcome {
        do throws(TwitchGrantStoreError) {
            switch try await grants.read() {
            case .missing: return TwitchSessionOutcome(state: .missing, failure: nil)
            case .marker: return TwitchSessionOutcome(state: checking ? .unverified : .reconnectRequired, failure: nil)
            case .pair: return TwitchSessionOutcome(state: .unverified, failure: nil)
            }
        } catch { return Self.outcome(error) }
    }

    /// A Forget has to be repeated before anything else.
    func clearing() async -> Bool { await grants.clearing() }

    /// Validates the saved pair with Twitch, refreshing it when it has to be.
    func validate() async -> TwitchSessionOutcome {
        await asking { account, asker in await account.check(unauthorized: false, asker) }
    }

    /// The account as its last check left it while that still holds, else as
    /// a new one does.
    func current() async -> TwitchSessionOutcome {
        await asking { account, asker in
            if let lease = account.lease, account.clock.monotonicMs() < lease.deadlineMs {
                return TwitchSessionOutcome(state: .connected, failure: nil)
            }
            return await account.check(unauthorized: false, asker)
        }
    }

    /// The access token. For playback it is validated again once a playback's
    /// preparation could have ended since its validation (`playbackLimits`),
    /// as each of Android's preparations validates; other requests use it
    /// until its hourly validation. `refused` is one Twitch answered 401 to,
    /// which is never given again.
    func token(refused: TwitchToken?, playback: Bool) async throws(TwitchAccessRefusal) -> TwitchToken {
        try await leased(refused: refused, playback: playback).token
    }

    /// The connected user, for the lists only they can read.
    func holder() async throws(TwitchAccessRefusal) -> TwitchHolder {
        let lease = try await leased(refused: nil, playback: false)
        return TwitchHolder(userId: lease.userId, generation: lease.generation, token: lease.token)
    }

    private func leased(refused: TwitchToken?, playback: Bool) async throws(TwitchAccessRefusal) -> Lease {
        let result: Result<Lease, TwitchAccessRefusal> = await asking { account, asker in
            var unauthorized = false
            if let lease = account.lease {
                let now = account.clock.monotonicMs()
                unauthorized = lease.token == refused
                let fresh = !playback || now - lease.validatedAtMs < Int64(playbackLimits().preparationMs)
                if !unauthorized, fresh, now < lease.deadlineMs { return .success(lease) }
            }
            let outcome = await account.check(unauthorized: unauthorized, asker)
            if outcome.state == .connected, let lease = account.lease { return .success(lease) }
            return .failure(
                TwitchAccessRefusal(twitchAccountPreparationStep(state: outcome.state, failure: outcome.failure) ?? .loginExpired))
        }
        return try result.get()
    }

    /// Whether the account is connected, without waiting for anything. Once
    /// its scheduled validation is due this also starts it.
    func connected() -> Bool {
        let now = clock.monotonicMs()
        guard let lease, now < lease.deadlineMs else { return false }
        if foreground, !maintaining, !maintained, now >= maintenanceDueMs {
            maintaining = true
            maintained = true
            Task {
                if await validate().state == .temporaryFailure {
                    maintained = false
                    maintenanceDueMs = twitchMaintenanceRetryAtMs(nowMs: clock.monotonicMs())
                }
                maintaining = false
            }
        }
        return true
    }

    // MARK: A check

    /// The caller has the turn, so no other operation reads or writes the
    /// record between these steps: it holds the core's lock throughout. A
    /// check asked for before a Connect or Forget, whose turn comes after it
    /// was accepted, sends nothing, and neither does one nobody waits for.
    private func check(unauthorized: Bool, _ asker: Asker) async -> TwitchSessionOutcome {
        guard revision == asker.revision, !asker.gone else { return TwitchSessionOutcome(state: .superseded, failure: nil) }
        checking = true
        defer { checking = false }
        let outcome = await checked(unauthorized: unauthorized)
        self.outcome = outcome
        return outcome
    }

    private func checked(unauthorized: Bool) async -> TwitchSessionOutcome {
        var check = Check(revision: revision)
        var event = TwitchUpkeepEvent.start(
            at: moment(check),
            operation: .check(
                unauthorized: unauthorized, allowRefresh: true, limit: policy.limit, revokeLeftover: policy.revokesLeftover))
        while true {
            let applied = twitchUpkeepApply(state: check.state, events: [event])
            check.state = applied.state
            switch applied.actions.last {
            case .ended(let end): return ended(end, check, unauthorized: unauthorized)
            // The core awaits nothing, which no step here leads to.
            case nil, .some(.none): return Self.outcome(.storage)
            case .some(let action):
                do throws(TwitchGrantStoreError) {
                    event = try await perform(action, &check)
                } catch {
                    event = .storageFailed(clientMismatch: error == .clientMismatch)
                }
            }
        }
    }

    /// The operation may still use and change the account.
    private func open(_ revision: Int) -> Bool {
        revision == self.revision && (foreground || !policy.stopsInBackground)
    }

    private func moment(_ check: Check) -> TwitchUpkeepMoment {
        let open = open(check.revision)
        return TwitchUpkeepMoment(nowMs: clock.monotonicMs(), nowWallMs: clock.wallMs(), open: open, current: open)
    }

    /// The refresh's time limit has not passed, when there is one.
    private func inTime(_ check: Check) -> Bool {
        guard let state = check.state, let deadline = state.deadlineMs else { return true }
        let now = clock.monotonicMs()
        return now >= state.beganMs && now < deadline && state.tokenDeadlineMs.map { now < $0 } ?? true
    }

    private func perform(
        _ action: TwitchUpkeepAction, _ check: inout Check
    ) async throws(TwitchGrantStoreError) -> TwitchUpkeepEvent {
        switch action {
        case .read:
            return .record(at: moment(check), record: try await record(&check))
        case .confirm, .readForExpiry, .readForRefresh:
            let generation = check.pair?.generation
            let record = try await record(&check)
            return .record(at: moment(check), record: check.pair?.generation == generation ? record : .changed)
        case .validate:
            guard let pair = check.pair else { throw .storage }
            return await validation(of: pair.access, &check)
        case .validateRefreshed:
            guard let issued = check.issued else { throw .storage }
            return await validation(of: issued.access, &check)
        case .refresh:
            guard let pair = check.pair else { throw .storage }
            return await refresh(pair, &check)
        case .saveExpiry(let expiresAtWallMs):
            return try await saved(&check) { (pair) async throws(TwitchGrantStoreError) in
                try await self.grants.saveExpiry(pair, expiresAtWallMs)
            }
        case .saveRefreshMarker:
            guard let pair = check.pair else { throw .storage }
            let saved = try await grants.saveRefreshMarker(pair)
            return saved ? .saved(at: moment(check)) : .changed(at: moment(check))
        case .saveRefreshed(let savedAtWallMs, let expiresAtWallMs):
            guard let issued = check.issued else { throw .storage }
            // The app may have left, or Forget begun, since the answer.
            guard moment(check).current, inTime(check) else { return .changed(at: moment(check)) }
            let lifetimeMs = check.lifetimeMs
            return try await saved(&check) { (marker) async throws(TwitchGrantStoreError) in
                try await self.grants.saveRefreshed(
                    marker, token: issued.grant, lifetimeMs: lifetimeMs, savedAtMs: savedAtWallMs,
                    expiresAtMs: expiresAtWallMs)
            }
        case .abandon:
            guard let pair = check.pair else { throw .storage }
            let saved = try await grants.abandon(pair)
            return saved ? .saved(at: moment(check)) : .changed(at: moment(check))
        case .saveReconnect:
            guard let pair = check.pair else { throw .storage }
            let saved = try await grants.requireReconnect(pair)
            return saved ? .saved(at: moment(check)) : .changed(at: moment(check))
        case .adopt(let validatedAtMs, let freshUntilMs):
            guard let pair = check.pair else { throw .storage }
            check.adopted = adopt(pair, validatedAtMs: validatedAtMs, freshUntilMs: freshUntilMs)
            return .adopted(at: moment(check))
        // Only with `revokesLeftover`.
        case .readRetiring:
            return .retiring(held: try await grants.retiringToken() != nil)
        case .revoke:
            guard let token = try await grants.retiringToken() else { return .revoked(confirmed: false) }
            return .revoked(confirmed: await revoke(token))
        case .saveRetired:
            if let token = try await grants.retiringToken() { try await grants.dropRetiring(token) }
            return .saved(at: moment(check))
        case .none, .replace, .ended: throw .storage
        }
    }

    private func record(_ check: inout Check) async throws(TwitchGrantStoreError) -> TwitchUpkeepRecord {
        switch try await grants.read() {
        case .missing: return .missing
        case .marker: return .marker
        case .pair(let pair):
            check.pair = pair
            return .ready(savedAtWallMs: pair.savedAtMs, expiresAtWallMs: pair.expiresAtMs)
        }
    }

    /// Saves what `write` makes of the pair, whose rules may refuse it.
    private func saved(
        _ check: inout Check, _ write: (TwitchPair) async throws(TwitchGrantStoreError) -> TwitchPair?
    ) async throws(TwitchGrantStoreError) -> TwitchUpkeepEvent {
        guard let pair = check.pair else { throw .storage }
        do throws(TwitchGrantStoreError) {
            guard let saved = try await write(pair) else { return .changed(at: moment(check)) }
            check.pair = saved
            return .saved(at: moment(check))
        } catch {
            guard case .refused(let failure) = error else { throw error }
            return .refused(at: moment(check), failure: failure)
        }
    }

    private func validation(of token: TwitchToken, _ check: inout Check) async -> TwitchUpkeepEvent {
        guard inTime(check) else { return .unanswered(at: moment(check), late: true) }
        guard let answer = await send(.validate(token), check) else { return .unanswered(at: moment(check), late: false) }
        switch twitchValidationAnswer(status: answer.status, body: answer.body, expectedUserId: check.pair?.userId) {
        case .accepted(_, _, let lifetimeMs):
            check.lifetimeMs = lifetimeMs
            return .answer(at: moment(check), status: answer.status, answer: .accepted(lifetimeMs: lifetimeMs))
        case .failed(let failure):
            return .answer(at: moment(check), status: answer.status, answer: .failed(failure: failure))
        }
    }

    private func refresh(_ pair: TwitchPair, _ check: inout Check) async -> TwitchUpkeepEvent {
        guard inTime(check) else { return .unanswered(at: moment(check), late: true) }
        guard let answer = await send(.refresh(pair.refresh), check) else {
            return .unanswered(at: moment(check), late: false)
        }
        let read: TwitchUpkeepAnswer
        switch revealTwitchTokenAnswer(status: answer.status, body: answer.body) {
        case .accepted(let access, let refresh, let lifetimeMs):
            check.issued = TwitchIssued(access: access, refresh: refresh, lifetimeMs: lifetimeMs)
            read = check.issued == nil ? .failed(failure: .invalidResponse) : .accepted(lifetimeMs: lifetimeMs)
        case .failed(let failure):
            read = .failed(failure: failure)
        }
        return .answer(at: moment(check), status: answer.status, answer: read)
    }

    /// The check's request, which leaving the app or a Forget stops. Nil
    /// without an answer.
    private func send(_ request: TwitchOAuthRequest?, _ check: Check) async -> TwitchAnswer? {
        guard let request, open(check.revision) else { return nil }
        let sent = Task { [exchange] in try await exchange.send(request) as TwitchAnswer }
        self.request = sent
        defer { self.request = nil }
        return try? await sent.value
    }

    /// Hands the saved pair out, unless the time it took outlasted it.
    private func adopt(_ pair: TwitchPair, validatedAtMs: Int64, freshUntilMs: Int64) -> TwitchSessionOutcome {
        let now = clock.monotonicMs()
        let wall = clock.wallMs()
        let remaining = pair.expiresAtMs.map { $0 - wall }
        guard wall >= pair.savedAtMs, remaining.map({ $0 > 0 }) ?? true else {
            return twitchSessionOutcome(event: .expired)
        }
        let deadline = min(freshUntilMs, remaining.map { now + $0 } ?? .max)
        guard deadline > now else { return twitchSessionOutcome(event: .unverified(refused: false)) }
        let wallDeadline = min(wall + (freshUntilMs - now), pair.expiresAtMs ?? .max)
        maintained = lease.map {
            twitchMaintenanceAttempted(
                attempted: maintained, samePair: $0.generation == pair.generation, previousDeadlineMs: $0.wallDeadlineMs,
                deadlineMs: wallDeadline)
        } ?? false
        lease = Lease(
            token: pair.access, validatedAtMs: validatedAtMs, deadlineMs: deadline, generation: pair.generation,
            userId: pair.userId, wallDeadlineMs: wallDeadline)
        maintenanceDueMs = twitchMaintenanceDueMs(validatedMs: validatedAtMs, deadlineMs: deadline)
        return TwitchSessionOutcome(state: .connected, failure: nil)
    }

    private func ended(_ end: TwitchUpkeepEnd, _ check: Check, unauthorized: Bool) -> TwitchSessionOutcome {
        let outcome: TwitchSessionOutcome
        switch end {
        case .adopted: outcome = check.adopted ?? Self.outcome(.storage)
        case .noPair(let state): outcome = TwitchSessionOutcome(state: state, failure: nil)
        case .failed(let event): outcome = twitchSessionOutcome(event: event)
        case .superseded, .replaced:
            outcome = TwitchSessionOutcome(state: foreground ? .superseded : .paused, failure: nil)
        }
        // No answer says nothing about a pair still in its time.
        let keeps = outcome.state == .temporaryFailure || (outcome.state == .paused && check.state?.deadlineMs == nil)
        if outcome.state != .connected, unauthorized || !keeps, check.revision == revision { lease = nil }
        return outcome
    }

    private static func outcome(_ error: TwitchGrantStoreError) -> TwitchSessionOutcome {
        twitchSessionOutcome(event: .storageFailed(clientMismatch: error == .clientMismatch))
    }

    // MARK: Connect

    /// Signs in with a device code, in place of the account saved now
    /// (Android's `connect` and `requestTwitchCatalogAuthorization`).
    /// Cancelling the task cancels the sign-in.
    func connect(_ report: @escaping @MainActor @Sendable (TwitchSignInUpdate) -> Void) async -> TwitchConnectEnd {
        end()
        let began = revision
        let marker: String? = await turn { account in
            guard account.revision == began else { return nil }
            let generation = Generation()
            do throws(TwitchGrantStoreError) {
                _ = try await account.replace(.connect) { () async throws(TwitchGrantStoreError) in
                    generation.value = try await account.grants.beginConnection()
                }
                return generation.value
            } catch { return nil }
        }
        guard let marker else { return .notStarted }
        var issued: TwitchToken?
        let end = await signIn(marker: marker, issued: &issued, report)
        if let issued {
            // Twitch is asked to revoke a token this sign-in did not keep,
            // however it ended; nothing stops that request.
            Task {
                // A record that cannot be read may hold this token.
                guard let stored = try? await grants.read() else { return }
                let saved = if case .pair(let pair) = stored { pair.access == issued } else { false }
                if twitchSignInRevokes(tokenIssued: true, tokenSaved: saved) { _ = await revoke(issued) }
            }
        }
        return end
    }

    private func signIn(
        marker: String, issued: inout TwitchToken?, _ report: @escaping @MainActor @Sendable (TwitchSignInUpdate) -> Void
    ) async -> TwitchConnectEnd {
        let began = revision
        var state: TwitchSignInState?
        var challenge: TwitchDeviceChallenge?
        var granted: TwitchAnswer?
        var token: TwitchIssued?
        var user: (id: String, lifetimeMs: Int64?)?
        var event = TwitchSignInEvent.start(at: signInMoment())
        while true {
            if Task.isCancelled || revision != began {
                // A token in an answer not read yet is revoked too.
                if let granted, case .accepted(let access, _, _) = revealTwitchTokenAnswer(status: granted.status, body: granted.body) {
                    issued = TwitchToken(access)
                }
                event = .cancel
            }
            let applied = twitchSignInApply(state: state, events: [event])
            state = applied.state
            guard let outcome = applied.outcomes.last else { return .cancelled }
            for progress in outcome.progress { await report(.progress(progress)) }
            switch outcome.action {
            case .awaitForeground:
                await returned()
                event = .tick(at: signInMoment())
            case .requestDeviceCode:
                guard let answer = try? await exchange.send(.device) else {
                    event = .failed(failure: .auth(failure: .network))
                    continue
                }
                challenge = revealTwitchDeviceChallenge(status: answer.status, body: answer.body)
                event = .deviceCode(at: signInMoment(), status: answer.status, timing: challenge?.timing)
            case .showActivation:
                guard let challenge else { return .failed(.auth(failure: .invalidResponse)) }
                await report(.activation(TwitchActivation(userCode: challenge.userCode, link: challenge.activationLink)))
                event = .tick(at: signInMoment())
            case .wait(let untilMs):
                try? await clock.sleep(max(0, untilMs - clock.monotonicMs()))
                event = .tick(at: signInMoment())
            case .poll:
                guard let code = challenge?.deviceCode, let request = TwitchOAuthRequest.poll(code) else {
                    event = .failed(failure: .auth(failure: .invalidResponse))
                    continue
                }
                let answer: TwitchAnswer
                do { answer = try await exchange.send(request) } catch {
                    // The app may just have returned from the browser, with no
                    // network yet: the core then asks for another poll.
                    event = error.unreached ? .pollUnreached(at: signInMoment()) : .pollUnanswered(at: signInMoment(), held: false)
                    continue
                }
                granted = answer
                if let fields = twitchDevicePollFields(status: answer.status, body: answer.body) {
                    event = .pollAnswer(at: signInMoment(), status: answer.status, error: fields.error, message: fields.message)
                } else {
                    event = .failed(failure: .auth(failure: .invalidResponse))
                }
            case .readToken:
                var failure = TwitchAuthFailure.invalidResponse
                switch revealTwitchTokenAnswer(status: granted?.status ?? 0, body: granted?.body) {
                case .accepted(let access, let refresh, let lifetimeMs):
                    token = TwitchIssued(access: access, refresh: refresh, lifetimeMs: lifetimeMs)
                case .failed(let reason): failure = reason
                }
                granted = nil
                issued = token?.access
                event = token.map { .token(at: signInMoment(), lifetimeMs: $0.lifetimeMs) } ?? .failed(failure: .auth(failure: failure))
            case .validate:
                guard let access = token?.access, let request = TwitchOAuthRequest.validate(access) else {
                    event = .failed(failure: .auth(failure: .invalidResponse))
                    continue
                }
                guard let answer = try? await exchange.send(request) else {
                    event = .validationUnanswered(at: signInMoment(), held: false)
                    continue
                }
                switch twitchValidationAnswer(status: answer.status, body: answer.body, expectedUserId: nil) {
                case .accepted(let userId, _, let lifetimeMs):
                    user = (userId, lifetimeMs)
                    event = .validation(at: signInMoment(), lifetimeMs: lifetimeMs)
                case .failed(let failure):
                    event = .failed(failure: .auth(failure: failure))
                }
            case .approved(let validatedAtMs, let providerDeadlineMs):
                guard let token, let user, let state else { return .failed(.auth(failure: .invalidResponse)) }
                return .accepted(
                    await turn { account in
                        await account.accept(
                            token, userId: user.id, lifetimeMs: user.lifetimeMs, marker: marker, began: began,
                            validatedAtMs: validatedAtMs, providerDeadlineMs: providerDeadlineMs,
                            acceptanceDeadlineMs: state.acceptanceDeadlineMs)
                    })
            case .ended(let failure): return failure.map { .failed($0) } ?? .cancelled
            case .none: return .cancelled
            }
        }
    }

    private func signInMoment() -> TwitchSignInMoment {
        TwitchSignInMoment(nowMs: clock.monotonicMs(), foreground: foreground, pauses: pauses)
    }

    /// Saves a sign-in's pair in place of its marker.
    private func accept(
        _ token: TwitchIssued, userId: String, lifetimeMs: Int64?, marker: String, began: Int, validatedAtMs: Int64,
        providerDeadlineMs: Int64?, acceptanceDeadlineMs: Int64
    ) async -> TwitchSessionOutcome {
        let superseded = TwitchSessionOutcome(state: .superseded, failure: nil)
        guard revision == began else { return superseded }
        let now = clock.monotonicMs()
        let savedAtMs = clock.wallMs()
        guard now < acceptanceDeadlineMs,
            case .current(_, let expiresAtMs, let freshUntilMs) = twitchValidatedExpiry(
                tokenDeadlineMs: providerDeadlineMs, validationStartedMs: validatedAtMs, validationLifetimeMs: nil, nowMs: now,
                nowWallMs: savedAtMs)
        else { return twitchSessionOutcome(event: .expired) }
        do throws(TwitchGrantStoreError) {
            guard
                let pair = try await grants.completeConnection(
                    marker, token: token.grant, userId: userId, lifetimeMs: lifetimeMs, savedAtMs: savedAtMs,
                    expiresAtMs: expiresAtMs)
            else { return superseded }
            return adopt(pair, validatedAtMs: validatedAtMs, freshUntilMs: freshUntilMs)
        } catch {
            guard case .refused(let failure) = error else { return Self.outcome(error) }
            return twitchSessionOutcome(event: .replacementFailed(failure: failure))
        }
    }

    // MARK: Forget

    /// Clears the saved account and asks Twitch to revoke its token. It goes
    /// on when its page closes or the app leaves. `confirmed`: Twitch
    /// confirmed the revocation, or none was needed.
    func forget() async -> (cleared: Bool, confirmed: Bool) {
        end()
        forgets += 1
        defer {
            forgets -= 1
            if forgets == 0 {
                for waiter in afterForgets { waiter.resume() }
                afterForgets = []
            }
        }
        return await turn { account in
            do throws(TwitchGrantStoreError) {
                let confirmed = try await account.replace(.forget(keepsToken: account.policy.forgetKeepsToken)) {
                    () async throws(TwitchGrantStoreError) in try await account.grants.forget()
                }
                return (true, confirmed)
            } catch { return (false, true) }
        }
    }

    /// Ends every operation that began before now.
    private func end() {
        revision += 1
        lease = nil
        request?.cancel()
    }

    /// Replaces the record, asking Twitch to revoke the token it held, in the
    /// core's order. Returns whether Twitch confirmed that.
    private func replace(
        _ operation: TwitchUpkeepOperation, _ write: () async throws(TwitchGrantStoreError) -> Void
    ) async throws(TwitchGrantStoreError) -> Bool {
        func moment() -> TwitchUpkeepMoment {
            TwitchUpkeepMoment(nowMs: clock.monotonicMs(), nowWallMs: clock.wallMs(), open: true, current: true)
        }
        var state: TwitchUpkeepState?
        var token: TwitchToken?
        var event = TwitchUpkeepEvent.start(at: moment(), operation: operation)
        while true {
            let applied = twitchUpkeepApply(state: state, events: [event])
            state = applied.state
            do throws(TwitchGrantStoreError) {
                switch applied.actions.last {
                case .readRetiring:
                    token = try await grants.retiringToken()
                    event = .retiring(held: token != nil)
                case .revoke:
                    let confirmed = if let token { await revoke(token) } else { false }
                    event = .revoked(confirmed: confirmed)
                case .saveRetired:
                    if let token { try await grants.dropRetiring(token) }
                    event = .saved(at: moment())
                case .replace:
                    try await write()
                    event = .saved(at: moment())
                case .ended(.replaced(let confirmed)): return confirmed
                default: break
                }
            } catch { event = .storageFailed(clientMismatch: error == .clientMismatch) }
            switch applied.actions.last {
            case .readRetiring, .revoke, .saveRetired, .replace: continue
            case .ended(.failed(.storageFailed(clientMismatch: true))): throw .clientMismatch
            default: throw .storage
            }
        }
    }

    private func revoke(_ token: TwitchToken) async -> Bool {
        guard let request = TwitchOAuthRequest.revoke(token), let answer = try? await exchange.send(request) else {
            return false
        }
        return answer.status == 200
    }

    /// A value a write gives its caller.
    private final class Generation: @unchecked Sendable { var value: String? }
}
