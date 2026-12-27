import Foundation
import TachiaiCore

/// Time the system gives the app to finish work after it leaves the screen,
/// where it would otherwise be suspended at once.
public struct BackgroundTime: Sendable {
    /// Asks for that time, and returns what gives it back.
    let begin: @Sendable () async -> @Sendable () async -> Void

    public init(begin: @escaping @Sendable () async -> @Sendable () async -> Void) { self.begin = begin }

    /// No such time is asked for.
    public static let none = BackgroundTime { {} }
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
    /// The account's record could not be written, and is as it was.
    case notSaved
}

/// One provider instance's saved Twitch account: its sign-in, checks, refresh
/// and Forget (Android's `TwitchCatalogSession`). The app has one for each
/// instance, so its operations take turns: a refresh token is sent by one
/// check only, after its marker is stored, and a later caller or launch finds
/// the marker or the new pair. From that marker on the refresh goes on until
/// its pair is saved, whether its caller cancels or the app leaves; only a
/// Forget stops it. The core orders the steps and says what each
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
        let wallDeadlineMs: Int64
    }

    /// One check under way.
    private struct Check {
        let asker: Asker
        var state: TwitchUpkeepState?
        var pair: TwitchPair?
        var issued: TwitchIssued?
        /// The lifetime its last validation stated.
        var lifetimeMs: Int64?
        var adopted: TwitchSessionOutcome?
        var retiring: TwitchToken?

        /// The account's revision it began with.
        var revision: Int { asker.revision }
        var finishing: Bool { state?.finishing ?? false }
    }

    private let grants: TwitchGrantStore
    private let exchange: any TwitchOAuthExchange
    private let clock: AccountClock
    private let background: BackgroundTime

    private var lease: Lease?
    /// How the last check left the account.
    private(set) var outcome = TwitchSessionOutcome(state: .unverified, failure: nil)
    /// How the last request of a check failed, if its connection did.
    private(set) var transport: TransportRecord?
    /// Forget ends what began before it.
    private var revision = 0
    /// Who asked for the latest sign-in, which Forget and a newer Connect end.
    private var signer: Asker?
    private var foreground: Bool
    private var pauses: Int64 = 0
    private var returning: [UUID: CheckedContinuation<Void, Never>] = [:]
    /// Who asked for the check under way.
    private var checking: Asker?
    /// That check has begun a refresh, which nothing but a Forget stops, and
    /// what gives back the background time it was begun with.
    private var finishing = false
    private var giveBack: (@Sendable () async -> Void)?
    /// Those waiting for both to end.
    private var afterRefresh: [CheckedContinuation<Void, Never>] = []
    /// The request of the check under way.
    private var request: Task<TwitchAnswer, any Error>?
    /// When a check a playing feed asked for may run again.
    private var maintenanceDueMs: Int64 = 0
    /// That check was made, and the pair's expiry leaves no later one.
    private var maintained = false
    private var maintaining = false

    init(
        grants: TwitchGrantStore, exchange: any TwitchOAuthExchange, clock: AccountClock, background: BackgroundTime,
        foreground: Bool
    ) {
        self.grants = grants
        self.exchange = exchange
        self.clock = clock
        self.background = background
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

    /// Who asked for a check or a sign-in: the account's revision then, and
    /// whether it is still wanted.
    private final class Asker: @unchecked Sendable {
        let revision: Int
        private let lock = NSLock()
        private var left = false

        init(revision: Int) { self.revision = revision }
        var gone: Bool { lock.withLock { left } }
        func leave() { lock.withLock { left = true } }
    }

    /// A turn for an operation that may check the account. A caller cancelled
    /// before that turn comes needs no check, and one under way for them
    /// stops, unless it has begun a refresh. Others make their own check.
    private func asking<T: Sendable>(
        _ operation: @escaping @Sendable (isolated TwitchAccount, Asker) async -> T
    ) async -> T {
        let asker = Asker(revision: revision)
        return await withTaskCancellationHandler {
            await turn { account in await operation(account, asker) }
        } onCancel: {
            asker.leave()
            // A screen ends all its checks at once on the main actor. Stopping
            // before it is done would give the next its turn (#1681).
            Task { @MainActor in await self.stop(asker) }
        }
    }

    private func stop(_ asker: Asker) {
        if checking === asker, !finishing { request?.cancel() }
    }

    /// Waits for the operations accepted so far.
    func settled() async { await turn { _ in } }

    private var forgets = 0
    private var afterForgets: [CheckedContinuation<Void, Never>] = []

    /// Waits for the Forgets accepted so far, and for no check.
    func forgotten() async {
        while forgets > 0 { await withCheckedContinuation { afterForgets.append($0) } }
    }

    /// Waits for a refresh that has begun, and for nothing else. Its
    /// background time has been given back by then.
    func refreshed() async {
        while finishing || giveBack != nil { await withCheckedContinuation { afterRefresh.append($0) } }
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
            if !finishing { request?.cancel() }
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
            case .marker:
                return TwitchSessionOutcome(state: checking != nil ? .unverified : .reconnectRequired, failure: nil)
            case .pair(let pair):
                // A check that was cancelled leaves what the last one found.
                let holds = lease.map { $0.generation == pair.generation && clock.monotonicMs() < $0.deadlineMs } ?? false
                return TwitchSessionOutcome(state: holds ? .connected : .unverified, failure: nil)
            }
        } catch { return Self.outcome(error) }
    }

    /// A Forget has to be repeated before anything else.
    func clearing() async -> Bool { await grants.clearing() }

    /// Validates the saved pair with Twitch, refreshing it when it has to be.
    func validate() async -> TwitchSessionOutcome {
        await asking { account, asker in await account.check(unauthorized: false, asker) }
    }

    /// Whether Twitch answers for the account on the route its instance has
    /// now. This asks Twitch to validate the pair and changes nothing: one that
    /// has to be refreshed waits for its next use.
    func startup() async -> AttemptOutcome {
        await asking { account, asker in
            let outcome = await account.check(unauthorized: false, refreshes: false, asker)
            switch outcome.state {
            case .connected: return .admitted
            case .missing, .reconnectRequired, .unverified: return .requiresMutation
            case .paused, .superseded:
                return .rejected(rejection: StartupRejection(reason: .cancelled, transport: nil))
            default:
                return .rejected(
                    rejection: providerStartupRejection(
                        read: StartupRead(
                            transport: account.transport.map { transportRecordEvidence(record: $0) },
                            failure: twitchStartupReadFailure(state: outcome.state, failure: outcome.failure),
                            httpStatusSeen: false, cleanupConfirmed: true)))
            }
        }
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
        let result: Result<TwitchToken, TwitchAccessRefusal> = await asking { account, asker in
            var unauthorized = false
            if let lease = account.lease {
                let now = account.clock.monotonicMs()
                unauthorized = lease.token == refused
                let fresh = !playback || now - lease.validatedAtMs < Int64(playbackLimits().preparationMs)
                if !unauthorized, fresh, now < lease.deadlineMs { return .success(lease.token) }
            }
            let outcome = await account.check(unauthorized: unauthorized, asker)
            if outcome.state == .connected, let token = account.lease?.token { return .success(token) }
            return .failure(
                TwitchAccessRefusal(
                    twitchAccountPreparationStep(state: outcome.state, failure: outcome.failure) ?? .loginExpired,
                    transport: account.transport))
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
    /// check asked for before a Forget, whose turn comes after it was
    /// accepted, sends nothing, and neither does one nobody waits for.
    private func check(
        unauthorized: Bool, refreshes: Bool = true, _ asker: Asker
    ) async -> TwitchSessionOutcome {
        guard revision == asker.revision, !asker.gone else { return TwitchSessionOutcome(state: .superseded, failure: nil) }
        checking = asker
        transport = nil
        let outcome = await checked(unauthorized: unauthorized, refreshes: refreshes, asker)
        checking = nil
        finishing = false
        // Giving it back leaves the actor, where a waiter woken before would
        // already go on (#1832).
        await giveBack?()
        giveBack = nil
        afterRefresh.forEach { $0.resume() }
        afterRefresh = []
        self.outcome = outcome
        return outcome
    }

    private func checked(unauthorized: Bool, refreshes: Bool, _ asker: Asker) async -> TwitchSessionOutcome {
        var check = Check(asker: asker)
        var event = TwitchUpkeepEvent.start(
            at: moment(check),
            operation: .check(unauthorized: unauthorized, allowRefresh: refreshes))
        while true {
            let applied = twitchUpkeepApply(state: check.state, events: [event])
            check.state = applied.state
            if check.finishing != finishing {
                finishing = check.finishing
                // Before its marker is stored.
                if finishing, giveBack == nil { giveBack = await background.begin() }
            }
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

    /// The check may still use and change the account.
    private func open(_ check: Check) -> Bool {
        check.revision == revision && (check.finishing || foreground && !check.asker.gone)
    }

    private func moment(_ check: Check) -> TwitchUpkeepMoment {
        let open = open(check)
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
            // Forget may have begun since the answer.
            guard open(check) else { return .changed(at: moment(check)) }
            let lifetimeMs = check.lifetimeMs
            return try await saved(&check) { (marker) async throws(TwitchGrantStoreError) in
                try await self.grants.saveRefreshed(
                    marker, token: issued.grant, lifetimeMs: lifetimeMs, savedAtMs: savedAtWallMs,
                    expiresAtMs: expiresAtWallMs)
            }
        case .saveReconnect:
            guard let pair = check.pair else { throw .storage }
            let saved = try await grants.requireReconnect(pair)
            return saved ? .saved(at: moment(check)) : .changed(at: moment(check))
        case .adopt(let validatedAtMs, let freshUntilMs):
            guard let pair = check.pair else { throw .storage }
            // Forget may have begun since the pair was accepted.
            check.adopted = open(check)
                ? adopt(pair, validatedAtMs: validatedAtMs, freshUntilMs: freshUntilMs)
                : TwitchSessionOutcome(state: foreground ? .superseded : .paused, failure: nil)
            return .adopted(at: moment(check))
        // A token an interrupted Connect or Forget left. One whose request was
        // stopped stays for the next check.
        case .readRetiring:
            check.retiring = try await grants.retiringToken()
            return .retiring(held: check.retiring != nil)
        case .revoke:
            let answer = await send(check.retiring.flatMap(TwitchOAuthRequest.revoke), check)
            if answer == nil, !open(check) { return .unanswered(at: moment(check), late: false) }
            return .revoked(confirmed: answer?.status == 200)
        case .saveRetired:
            if let token = check.retiring { try await grants.dropRetiring(token) }
            return open(check) ? .saved(at: moment(check)) : .changed(at: moment(check))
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

    /// The check's request, which its caller's Cancel, leaving the app or a
    /// Forget stops, and for a refresh only a Forget. Nil without an answer.
    private func send(_ request: TwitchOAuthRequest?, _ check: Check) async -> TwitchAnswer? {
        guard let request, open(check) else { return nil }
        let sent = Task { [exchange] in try await exchange.send(request) as TwitchAnswer }
        self.request = sent
        defer { self.request = nil }
        do {
            let answer = try await sent.value
            transport = nil
            return answer
        } catch {
            transport = (error as? TwitchUnanswered)?.transport
            return nil
        }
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
            wallDeadlineMs: wallDeadline)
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
        // No answer says nothing about a pair still in its time, and neither
        // does a check that was stopped.
        let stopped = !foreground || check.asker.gone
        let keeps = outcome.state == .temporaryFailure
            || (stopped && [.paused, .superseded].contains(outcome.state) && check.state?.deadlineMs == nil)
        if outcome.state != .connected, unauthorized || !keeps, check.revision == revision { lease = nil }
        return outcome
    }

    private static func outcome(_ error: TwitchGrantStoreError) -> TwitchSessionOutcome {
        twitchSessionOutcome(event: .storageFailed(clientMismatch: error == .clientMismatch))
    }

    // MARK: Connect

    /// Signs in with a device code, in place of the account saved now
    /// (Android's `connect` and `requestTwitchCatalogAuthorization`), which
    /// stays as it is until Twitch accepted the new one. Cancelling the task
    /// cancels the sign-in.
    func connect(_ report: @escaping @MainActor @Sendable (TwitchSignInUpdate) -> Void) async -> TwitchConnectEnd {
        signer?.leave()
        let asker = Asker(revision: revision)
        signer = asker
        return await withTaskCancellationHandler { await connect(asker, report) } onCancel: { asker.leave() }
    }

    private func connect(
        _ asker: Asker, _ report: @escaping @MainActor @Sendable (TwitchSignInUpdate) -> Void
    ) async -> TwitchConnectEnd {
        guard let replacing = await connecting(asker) else { return .notSaved }
        var issued: TwitchToken?
        let end = await signIn(asker, replacing, issued: &issued, report)
        if let issued {
            // Twitch is asked to revoke a token this sign-in did not keep,
            // however it ended; nothing stops that request.
            Task {
                // A record that cannot be read may hold this token, and one
                // being cleared can be read only after that.
                await forgotten()
                guard let stored = try? await grants.read() else { return }
                let saved = if case .pair(let pair) = stored { pair.access == issued } else { false }
                if twitchSignInRevokes(tokenIssued: true, tokenSaved: saved) { _ = await revoke(issued) }
            }
        }
        return end
    }

    /// Begins the core's Connect, which then waits to replace the record. Only
    /// a token an earlier replacement left needs a turn: it is revoked first.
    /// Nil when the account may not be replaced.
    private func connecting(_ asker: Asker) async -> TwitchUpkeepState? {
        guard await !grants.clearing() else { return nil }
        let start = twitchUpkeepApply(state: nil, events: [.start(at: openMoment(), operation: .connect)]).state
        // Connect may replace a record that cannot be read.
        guard (try? await grants.retiringToken()) != nil else {
            return twitchUpkeepApply(state: start, events: [.retiring(held: false)]).state
        }
        return await turn { account in
            guard !asker.gone else { return nil }
            return try? await account.replace(.connect, write: nil).state
        }
    }

    private func signIn(
        _ asker: Asker, _ replacing: TwitchUpkeepState, issued: inout TwitchToken?,
        _ report: @escaping @MainActor @Sendable (TwitchSignInUpdate) -> Void
    ) async -> TwitchConnectEnd {
        var state: TwitchSignInState?
        var challenge: TwitchDeviceChallenge?
        var granted: TwitchAnswer?
        var token: TwitchIssued?
        var user: (id: String, lifetimeMs: Int64?)?
        var event = TwitchSignInEvent.start(at: signInMoment())
        while true {
            if asker.gone {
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
                guard let token, let user else { return .failed(.auth(failure: .invalidResponse)) }
                return await turn { account in
                    await account.accept(
                        token, userId: user.id, lifetimeMs: user.lifetimeMs, asker, replacing,
                        validatedAtMs: validatedAtMs, providerDeadlineMs: providerDeadlineMs)
                }
            case .ended(let failure): return failure.map { .failed($0) } ?? .cancelled
            case .none: return .cancelled
            }
        }
    }

    private func signInMoment() -> TwitchSignInMoment {
        TwitchSignInMoment(nowMs: clock.monotonicMs(), foreground: foreground, pauses: pauses)
    }

    /// Saves a sign-in's pair in place of the record, then asks Twitch to
    /// revoke the token that one held. A pair that cannot be saved, or whose
    /// sign-in was cancelled before its write, leaves it. The sign-in's own
    /// time limit ended with Twitch's acceptance: the turn this waited for,
    /// such as a refresh of the earlier account, does not count against it.
    private func accept(
        _ token: TwitchIssued, userId: String, lifetimeMs: Int64?, _ asker: Asker, _ replacing: TwitchUpkeepState,
        validatedAtMs: Int64, providerDeadlineMs: Int64?
    ) async -> TwitchConnectEnd {
        guard !asker.gone else { return .cancelled }
        let now = clock.monotonicMs()
        let savedAtMs = clock.wallMs()
        guard case .current(_, let expiresAtMs, let freshUntilMs) = twitchValidatedExpiry(
                tokenDeadlineMs: providerDeadlineMs, validationStartedMs: validatedAtMs, validationLifetimeMs: nil, nowMs: now,
                nowWallMs: savedAtMs)
        else { return .failed(.auth(failure: .expired)) }
        let end = End()
        do throws(TwitchGrantStoreError) {
            _ = try await replace(.connect, from: replacing) { () async throws(TwitchGrantStoreError) in
                do throws(TwitchGrantStoreError) {
                    guard let pair = try await self.grants.saveConnection(
                        token: token.grant, userId: userId, lifetimeMs: lifetimeMs, savedAtMs: savedAtMs,
                        expiresAtMs: expiresAtMs, wanted: { !asker.gone })
                    else { return false }
                    // A Forget accepted during the write clears this pair next.
                    guard asker.revision == self.revision else { return true }
                    end.value = .accepted(self.adopt(pair, validatedAtMs: validatedAtMs, freshUntilMs: freshUntilMs))
                    return true
                } catch {
                    guard case .refused(let failure) = error else { throw error }
                    end.value = .failed(.auth(failure: failure))
                    return false
                }
            }
        } catch {
            // The new pair may be saved already, with the old token still to
            // be revoked.
            if case .accepted = end.value { return end.value }
            return .notSaved
        }
        return end.value
    }

    /// What a write gives its caller.
    private final class End: @unchecked Sendable { var value = TwitchConnectEnd.cancelled }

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
                let ended = try await account.replace(.forget(keepsToken: true)) { () async throws(TwitchGrantStoreError) in
                    try await account.grants.forget()
                    return true
                }
                return (true, ended.confirmed)
            } catch { return (false, true) }
        }
    }

    /// Ends every operation that began before now.
    private func end() {
        revision += 1
        signer?.leave()
        lease = nil
        request?.cancel()
    }

    private func openMoment() -> TwitchUpkeepMoment {
        TwitchUpkeepMoment(nowMs: clock.monotonicMs(), nowWallMs: clock.wallMs(), open: true, current: true)
    }

    /// Replaces the record, asking Twitch to revoke the token it held, in the
    /// core's order, and returns whether Twitch confirmed that. `write`
    /// answers whether it replaced the record; without one this returns the
    /// state that waits to, for a later call to go on `from`.
    private func replace(
        _ operation: TwitchUpkeepOperation, from waiting: TwitchUpkeepState? = nil,
        write: (() async throws(TwitchGrantStoreError) -> Bool)?
    ) async throws(TwitchGrantStoreError) -> (state: TwitchUpkeepState, confirmed: Bool) {
        var token: TwitchToken?
        var applied: (state: TwitchUpkeepState, action: TwitchUpkeepAction?)
        func apply(_ state: TwitchUpkeepState?, _ event: TwitchUpkeepEvent) -> (TwitchUpkeepState, TwitchUpkeepAction?) {
            let applied = twitchUpkeepApply(state: state, events: [event])
            return (applied.state, applied.actions.last)
        }
        applied = waiting.map { ($0, .replace) } ?? apply(nil, .start(at: openMoment(), operation: operation))
        while true {
            var event: TwitchUpkeepEvent
            do throws(TwitchGrantStoreError) {
                switch applied.action {
                case .readRetiring:
                    token = try await grants.retiringToken()
                    event = .retiring(held: token != nil)
                case .revoke:
                    let confirmed = if let token { await revoke(token) } else { false }
                    event = .revoked(confirmed: confirmed)
                case .saveRetired:
                    if let token { try await grants.dropRetiring(token) }
                    event = .saved(at: openMoment())
                case .replace:
                    guard let write else { return (applied.state, false) }
                    event = try await write() ? .saved(at: openMoment()) : .changed(at: openMoment())
                case .ended(.replaced(let confirmed)): return (applied.state, confirmed)
                case .ended(.superseded): return (applied.state, false)
                case .ended(.failed(.storageFailed(clientMismatch: true))): throw TwitchGrantStoreError.clientMismatch
                default: throw TwitchGrantStoreError.storage
                }
            } catch {
                if case .ended = applied.action { throw error }
                event = .storageFailed(clientMismatch: error == .clientMismatch)
            }
            applied = apply(applied.state, event)
        }
    }

    private func revoke(_ token: TwitchToken) async -> Bool {
        guard let request = TwitchOAuthRequest.revoke(token), let answer = try? await exchange.send(request) else {
            return false
        }
        return answer.status == 200
    }
}
