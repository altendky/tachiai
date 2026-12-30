import Foundation
import TachiaiCore

/// Opens ABEMA's account page out of sight, for a renewal: `page`'s store,
/// route and observation, as a sign-in page has them, with nothing shown and
/// nothing entered. Gives what closes it, or nil when it cannot open.
public typealias AbemaRenewalPages = @MainActor (_ page: AbemaSignIn) -> (@MainActor () -> Void)?

/// A saved account's readiness (Android's readiness answers): ready, a
/// record that cannot be renewed, or a renewal's result.
enum AbemaReadiness: Equatable, Sendable {
    case ready
    case failure
    case result(AbemaRenewalResult)

    var status: AbemaReadinessStatus {
        switch self {
        case .ready: .ready
        case .failure: .failure
        case .result(let result): abemaRenewalReadinessStatus(result: result)
        }
    }

    /// What a screen shows for it (Android's `AbemaAccountReadinessResult`).
    var screen: AbemaAccountReadiness {
        switch status {
        case .ready: .ready
        case .failure: .failure
        case .temporaryFailure: .temporaryFailure
        case .interactionRequired: .interactionRequired
        case .storageFailure: .storageFailure
        case .cleanupUnconfirmed: .cleanupUnconfirmed
        case .launch, .wait: .handoff
        }
    }

    /// A remembered or refused readiness status.
    init(_ status: AbemaReadinessStatus) {
        switch status {
        case .ready: self = .ready
        case .interactionRequired: self = .result(.interactionRequired)
        case .temporaryFailure, .cleanupUnconfirmed: self = .result(.temporaryFailure)
        case .storageFailure: self = .result(.storageFailure)
        default: self = .failure
        }
    }
}

/// One renewal of one saved grant, which every caller joins.
@MainActor
private final class AbemaRenewal {
    let work: Int64
    let record: AbemaSavedAccount
    let epoch: Int
    /// What its save may still write.
    let gate = AbemaCommitGate()
    var ended = false
    /// Its owner stopped it.
    var aborted = false
    /// Its time limit stopped it.
    var expired = false
    /// A request failed before ABEMA answered: evidence that ABEMA was
    /// temporarily unavailable, which lets a plan retry after expiry.
    var transport = false
    var task: Task<AbemaRenewalResult, Never>?

    init(work: Int64, record: AbemaSavedAccount, epoch: Int) {
        self.work = work
        self.record = record
        self.epoch = epoch
    }

    func abort() {
        aborted = true
        gate.close()
        task?.cancel()
    }
}

/// The pre-expiry timer's window for one grant generation (Android's
/// `AbemaRenewalTimer` slot).
@MainActor
private final class AbemaTimerSlot {
    let generation: AbemaGrantGeneration
    var fired = false
    var retries = 0
    var task: Task<Void, Never>?

    init(generation: AbemaGrantGeneration) {
        self.generation = generation
    }
}

@MainActor
private final class AbemaRenewalEntry {
    let id: String
    var record: AbemaSavedAccount?
    var loaded = false
    var loading: Task<Void, Never>?
    /// Forget takes a new epoch; a renewal from before it adopts nothing.
    var epoch = 0
    /// Sign-in pages of the instance that are open: they hold its website
    /// data, so no renewal runs.
    var signIns = 0
    var forgetting = false
    var renewal: AbemaRenewal?
    var timer: AbemaTimerSlot?
    /// The timer's attempt is running.
    var timing = false
    var job: Task<Void, Never>?
    var jobRunning = false
    /// Each grant a renewal replaced, by the grant that replaced it.
    var renewed: [(from: AbemaSavedAccount, to: AbemaSavedAccount)] = []

    init(id: String) {
        self.id = id
    }
}

/// What a renewal request is answered with.
private enum AbemaAdmission {
    /// `observed`: existing work's remembered or refused result.
    case result(AbemaReadiness, observed: Bool)
    /// Wait for the retry loop's backoff or another renewal.
    case wait
    case join(AbemaRenewal)
    case launch(relaunch: Bool, work: Int64)
}

/// ABEMA's automatic renewal (#1777), ported from Android's
/// `AbemaAutomaticRenewal`, `AbemaRenewalJobLedger`, `AbemaRenewalJobRun`,
/// `AbemaRenewalTimer`, `AbemaRenewalRetryLoop`,
/// `AbemaRenewalReadinessCoordinator` and `AbemaAccountRenewalOperation`, as
/// desktop ports them in `abema-account.ts`. The rules are the shared core's:
/// when renewal is due, how a plan's attempts are counted and retried, which
/// results are tried again and what a result means.
///
/// A renewal opens ABEMA's account page out of sight with the instance's own
/// website data on its route, where ABEMA's remembered login makes its own
/// email request; the app's extension observes that request's grant, as on
/// a sign-in. The grant must decode, name an account whose profile and
/// registered email ABEMA confirms, be the saved account's and expire later;
/// it then replaces the saved grant, unless the grant, Forget or a sign-in
/// changed first. Nothing is entered on the page, and the grant goes only to
/// ABEMA's own account requests over the instance's route.
///
/// It runs only while the app is open: the pre-expiry timer and the plan's
/// job wait in the app, and a renewal ends when the app leaves the screen.
@MainActor
public final class AbemaRenewals {
    private let records: RecordStore
    private let exchange: any AbemaAccountExchange
    private let route: @Sendable (String) async -> AbemaSignInRoute?
    private let clock: AccountClock
    private let ledger: AbemaRenewalLedger
    private let log: (String) -> Void
    private let policy = abemaRenewalPolicy()
    private let admissionConfig = abemaRenewalAdmissionConfig()
    private let limits = abemaAccountLimits()
    /// The page a renewal opens; without one, no grant is delivered.
    public var pages: AbemaRenewalPages?
    /// The account page's first page, in place of ABEMA's (UI tests).
    var start: URL?

    private var entries: [String: AbemaRenewalEntry] = [:]
    /// The core's renewal admission (Android's readiness coordinator and
    /// retry loop): one renewal at a time per instance's website data, each
    /// result remembered for a cooldown, and each instance's foreground
    /// retries. The renewals and scopes are kept here under the numbers and
    /// ids the core knows them by, for as long as it names them.
    private var admission: AbemaRenewalAdmissionState?
    private var renewals: [Int64: AbemaRenewal] = [:]
    private var scopes: [(instance: String, record: AbemaSavedAccount, epoch: Int, id: String)] = []
    private var nextScope = 0
    /// The timers and jobs run (`start`); a failed ledger stops them for this
    /// run of the app, as Android disables its jobs and timer.
    private var automatic = false
    /// The app is on screen.
    private var foreground = true
    /// Each section showing an instance's account, told of a renewed grant.
    private var watchers: [UUID: (instance: String, renewed: @MainActor (AbemaSavedAccount, AbemaSavedAccount) -> Void)] = [:]

    init(
        records: RecordStore, exchange: any AbemaAccountExchange, route: @escaping @Sendable (String) async -> AbemaSignInRoute?,
        clock: AccountClock, ledger: (any AbemaRenewalLedgerStorage)? = nil, log: @escaping (String) -> Void = AbemaAccountLog.write
    ) {
        self.records = records
        self.exchange = exchange
        self.route = route
        self.clock = clock
        self.ledger = AbemaRenewalLedger(storage: ledger ?? AbemaRenewalLedgerRecord(records: records))
        self.log = log
    }

    // MARK: What the app tells it

    /// At launch, each saved account's timer and plan, as Android reconciles
    /// its timer and jobs with the saved grants. A plan whose instance has no
    /// saved account is removed.
    public func start(_ instances: [String]) async {
        automatic = true
        for instance in instances {
            let entry = entry(instance)
            await entry.loading?.value
            schedule(entry)
        }
        do {
            for instance in try await ledger.instances() where entries[instance]?.record == nil {
                try await ledger.reconcile(instance, nil)
            }
        } catch { disable() }
    }

    /// The app leaves or returns to the screen. Away, a renewal in flight
    /// ends and nothing starts.
    public func setForeground(_ shown: Bool) {
        foreground = shown
        guard !shown else { return }
        for entry in entries.values { endRenewal(entry) }
    }

    /// A sign-in page of the instance opened: it holds the website data, and
    /// a renewal in flight ends.
    func signInOpened(_ instance: String) {
        let entry = entry(instance)
        entry.signIns += 1
        endRenewal(entry)
    }

    func signInClosed(_ instance: String) {
        guard let entry = entries[instance] else { return }
        entry.signIns = max(0, entry.signIns - 1)
    }

    /// Forget began: a renewal in flight ends and saves nothing.
    func forgetting(_ instance: String) {
        let entry = entry(instance)
        entry.epoch += 1
        entry.forgetting = true
        entry.record = nil
        entry.renewed = []
        endRenewal(entry)
        schedule(entry)
    }

    /// The saved account changed (a sign-in saved one, or Forget ended): it
    /// is read again.
    func changed(_ instance: String) async {
        let entry = entry(instance)
        entry.forgetting = false
        await entry.loading?.value
        let read = try? await store(instance).read()
        if read != entry.record {
            endRenewal(entry)
            entry.renewed = []
        }
        entry.record = read
        schedule(entry)
    }

    /// A deleted instance's plan goes with it.
    func removed(_ instance: String) async {
        forgetting(instance)
        dropSchedules(entry(instance))
        entries[instance] = nil
        try? await ledger.reconcile(instance, nil)
    }

    /// `renewed` is told of each grant a renewal saves for `instance`, and
    /// the grant it replaced, until the returned value is passed to `unwatch`.
    func watch(_ instance: String, renewed: @escaping @MainActor (AbemaSavedAccount, AbemaSavedAccount) -> Void) -> UUID {
        let id = UUID()
        watchers[id] = (instance, renewed)
        return id
    }

    func unwatch(_ id: UUID) { watchers[id] = nil }

    /// Whether `later` is the saved grant a chain of renewals made of
    /// `earlier`, each verified as the same account's (Android keeps the
    /// leases of a renewed account).
    func succeeds(_ later: AbemaSavedAccount, _ earlier: AbemaSavedAccount, of instance: String) -> Bool {
        guard let entry = entries[instance] else { return false }
        var current = earlier
        while let next = entry.renewed.first(where: { $0.from == current })?.to {
            if next == later { return true }
            current = next
        }
        return false
    }

    // MARK: Readiness

    /// Android's foreground readiness and its retry loop. Within `leadMs` of
    /// natural expiry the saved grant is renewed, joining any renewal in
    /// flight; before it the answer is ready at once, even while an early
    /// renewal runs. The core's retry loop relaunches a temporary failure,
    /// or a cancellation the caller did not ask for, within its window and
    /// while enough of `deadline` (monotonic) remains. `renewing` runs once a
    /// renewal is in flight or waiting.
    func ready(
        _ instance: String, leadMs: Int64 = 0, deadline: Int64, current: @escaping () -> Bool, renewing: () -> Void
    ) async -> AbemaReadiness {
        let entry = entry(instance)
        await entry.loading?.value
        while true {
            if !current() { return .result(.cancelled) }
            let admission = admit(entry, leadMs: leadMs, deadline: deadline, retry: true)
            let renewal: AbemaRenewal
            switch admission {
            case .result(let result, _): return result
            case .wait:
                renewing()
                try? await clock.sleep(limits.renewalPollMs)
                continue
            case .join(let joined):
                renewing()
                renewal = joined
            case .launch(let relaunch, let work):
                renewing()
                renewal = launch(entry, deadline: deadline, work: work, loop: relaunch ? .relaunch : .ordinary)
            }
            let result = await renewal.task?.value ?? .cancelled
            if result == .success || !current() { return .result(result) }
            // A failure the loop does not retry is final.
            if retries(entry.id)?.reason == nil { return .result(result) }
        }
    }

    /// Android's wait of an account access for its expired saved grant's
    /// renewal (`AbemaAccountAccessRefresh`), for the account's lists
    /// (#1838): a renewal is started or joined, within the renewal's time.
    /// Whether it renewed the grant.
    func renewsExpired(_ instance: String) async -> Bool {
        let deadline = clock.monotonicMs() + limits.renewalMs
        let result = await ready(
            instance, deadline: deadline, current: { [clock] in !Task.isCancelled && clock.monotonicMs() < deadline },
            renewing: {})
        return result == .result(.success)
    }

    /// Android's readiness before the viewer opens, for each ABEMA instance
    /// whose startup kept a route: an expired saved account is renewed first,
    /// and `show` gets the renewing line once while one runs or waits. Nil
    /// when every one is ready (or the task was cancelled); otherwise the
    /// line the streams screen shows, and the viewer does not open.
    public func viewer(_ instances: [String], show: (String) -> Void) async -> String? {
        let deadline = clock.monotonicMs() + limits.renewalMs
        var shown = false
        for instance in instances {
            // Past the limit, a renewal still running is a temporary failure.
            let result = await ready(
                instance, deadline: deadline, current: { [clock] in !Task.isCancelled && clock.monotonicMs() < deadline },
                renewing: {
                    guard !shown, let line = abemaAccountReadinessText(readiness: .handoff) else { return }
                    shown = true
                    show(line.render())
                })
            if Task.isCancelled { return nil }
            if let line = abemaAccountReadinessText(readiness: result.screen) { return line.render() }
        }
        return nil
    }

    /// The instance's retry loop's state.
    private func retries(_ instance: String) -> AbemaRenewalRetryState? {
        admission?.retries.first { $0.instance == instance }?.state
    }

    // MARK: Admission

    /// Android's renewal admission, the core's: one renewal per saved grant,
    /// which every caller joins; a changed grant supersedes it, and one
    /// renewal at a time holds the instance's website data. A recent result
    /// for the same grant is replayed instead of starting again. Nothing
    /// saved answers ready, a saved grant whose token no longer decodes to
    /// its saved expiry a failure, one before its renewal lead ready; then
    /// the retry loop (with `retry`), then the memo. An open sign-in page
    /// holds the website data, so no renewal starts. A `probe` launches
    /// nothing: it answers whether a renewal would start.
    private func admit(_ entry: AbemaRenewalEntry, leadMs: Int64, deadline: Int64, retry: Bool, probe: Bool = false) -> AbemaAdmission {
        let record = entry.record
        let now = clock.wallMs()
        if let existing = entry.renewal, !existing.ended, !(existing.record == record && existing.epoch == entry.epoch) {
            endRenewal(entry)
        }
        let present = record != nil && !entry.forgetting && entry.loaded
        // A previously accepted record whose token still decodes to its
        // saved expiry.
        var consistent = false
        if present, let record, now >= record.acceptedAtMs {
            consistent =
                (try? abemaBearerExpiryMs(bearer: record.bearer, userId: record.userId, nowMs: record.acceptedAtMs))
                == record.expiresAtMs
        }
        let elapsed = clock.monotonicMs()
        let answer = apply(
            .reserve(
                instance: entry.id, profile: entry.id, route: nil,
                scope: record.map { scopeId(entry.id, $0, entry.epoch) } ?? "",
                facts: AbemaRenewalFacts(
                    poisoned: false, ownerCurrent: true, recordCurrent: true, recordPresent: present, recordConsistent: consistent,
                    leadReached: present
                        && abemaRenewalLeadReached(expiresWallMs: record?.expiresAtMs ?? 0, nowWallMs: now, leadMs: leadMs),
                    snapshotMatches: true),
                claimed: [], target: [], foreground: leadMs == 0, retry: retry, probe: probe, nowMs: elapsed,
                deadlineMs: max(elapsed, deadline)))
        switch answer {
        case .launch(let work, let relaunch):
            if probe { return .launch(relaunch: relaunch != nil, work: work) }
            // Refused before it is claimed, no renewal failed.
            if entry.signIns > 0 || !foreground {
                apply(.cancelUnclaimed(work: work))
                return .result(.result(.temporaryFailure), observed: false)
            }
            guard case .holds(let claimed) = apply(.claim(work: work, nowMs: clock.monotonicMs())), claimed else {
                apply(.finish(work: work, result: .failure, cleanupConfirmed: true, nowMs: clock.monotonicMs()))
                return .result(.failure, observed: false)
            }
            return .launch(relaunch: relaunch != nil, work: work)
        // The scope's renewal in flight is joined; otherwise the caller waits.
        case .wait(let join):
            if let join, let renewal = renewals[join], !renewal.ended { return .join(renewal) }
            return .wait
        case .observed(let status, _):
            return status == .wait ? .wait : .result(AbemaReadiness(status), observed: true)
        case .ready: return .result(.ready, observed: false)
        case .noWork(let status): return .result(AbemaReadiness(status), observed: false)
        default: return .result(.failure, observed: false)
        }
    }

    /// The opaque id the core knows a scope by, while its works or retries
    /// name it.
    private func scopeId(_ instance: String, _ record: AbemaSavedAccount, _ epoch: Int) -> String {
        if let known = scopes.first(where: { $0.instance == instance && $0.record == record && $0.epoch == epoch }) {
            return known.id
        }
        nextScope += 1
        let id = String(nextScope)
        scopes.append((instance, record, epoch, id))
        return id
    }

    /// Applies one event to the core's admission, forgetting the renewals
    /// and scopes it no longer names.
    @discardableResult
    private func apply(_ event: AbemaRenewalAdmissionEvent) -> AbemaRenewalAdmissionAnswer {
        let applied = abemaRenewalAdmissionApply(config: admissionConfig, state: admission, events: [event])
        admission = applied.state
        let kept = Set(applied.state.works.map(\.work))
        renewals = renewals.filter { kept.contains($0.key) }
        let named = Set(applied.state.works.map(\.scope) + applied.state.retries.map(\.scope))
        scopes.removeAll { !named.contains($0.id) }
        return applied.answers.first ?? .done
    }

    // MARK: The renewal

    private enum Loop { case relaunch, ordinary }

    /// Starts the renewal. A relaunch continues the retry loop; an ordinary
    /// readiness launch starts a fresh loop for its own result; a job's
    /// launch leaves it. Every result is the loop's receipt before the memo
    /// publishes it, and one its owner cancelled is then retired.
    private func launch(_ entry: AbemaRenewalEntry, deadline: Int64, work: Int64, loop: Loop? = nil) -> AbemaRenewal {
        // Admitted only with a saved record.
        let record = entry.record!
        let renewal = AbemaRenewal(work: work, record: record, epoch: entry.epoch)
        let scope = scopeId(entry.id, record, entry.epoch)
        entry.renewal = renewal
        if admission?.works.contains(where: { $0.work == work }) == true { renewals[work] = renewal }
        if let loop { apply(.started(instance: entry.id, scope: scope, relaunch: loop == .relaunch)) }
        let limit = min(clock.monotonicMs() + limits.renewalMs, deadline)
        renewal.task = Task { [weak self] in
            guard let self else { return .cancelled }
            let result = await self.operation(entry, renewal, deadline: limit)
            self.completed(entry, renewal, scope: scope, result: result)
            return result
        }
        return renewal
    }

    private func completed(_ entry: AbemaRenewalEntry, _ renewal: AbemaRenewal, scope: String, result: AbemaRenewalResult) {
        renewal.ended = true
        renewal.gate.close()
        if entry.renewal === renewal { entry.renewal = nil }
        let ownerCancelled = renewal.aborted && !renewal.expired
        let success = result == .success
        let now = clock.monotonicMs()
        // The hidden page has closed when it answers, so cleanup is confirmed.
        let outcome = AbemaRenewalOutcome(result: result, cleanupConfirmed: true)
        log(
            AbemaAccountLog.renewal(
                "OPERATION_RESULT",
                [
                    DiagnosticField(key: .result, value: .name(value: "\(result)")),
                    DiagnosticField(key: .cleanupConfirmed, value: .flag(value: true)),
                ]))
        apply(
            .completed(
                instance: entry.id, scope: scope, nowMs: now, success: success,
                reason: success
                    ? nil
                    : abemaRenewalRetryReason(
                        outcome: outcome, ownerCancelled: ownerCancelled, clockRefused: false, admissionRefused: false)))
        // The memo remembers its result (a cancellation as a temporary
        // failure); one its owner cancelled did not fail and is retired.
        apply(
            .finish(
                work: renewal.work, result: AbemaReadiness.result(result).status, cleanupConfirmed: outcome.cleanupConfirmed, nowMs: now))
        if abemaRenewalRetired(result: result, cleanupConfirmed: outcome.cleanupConfirmed, ownerCancelled: ownerCancelled) {
            apply(.retireCancelled(work: renewal.work))
        }
    }

    /// Ends the renewal in flight, if any; it adopts nothing afterwards.
    private func endRenewal(_ entry: AbemaRenewalEntry) {
        guard let renewal = entry.renewal else { return }
        entry.renewal = nil
        renewal.abort()
    }

    /// The operation (Android's `AbemaAccountRenewalOperation`): the hidden
    /// page's grant must decode, name an identity the profile confirms with a
    /// registered email over the instance's route, belong to the saved
    /// account and expire later; then it replaces the saved grant, unless
    /// the grant or epoch changed first. A grant with a TV sign-in's device
    /// session renews with it instead (the core's `abemaRenewalMethod`,
    /// #1989), with no page, so a TV without WebKit renews too.
    private func operation(_ entry: AbemaRenewalEntry, _ renewal: AbemaRenewal, deadline: Int64) async -> AbemaRenewalResult {
        let record = renewal.record
        let instance = entry.id
        func current() -> Bool {
            !renewal.ended && !renewal.aborted && entry.renewal === renewal && entry.epoch == renewal.epoch && !entry.forgetting
                && entry.signIns == 0 && entry.record == record && foreground && clock.monotonicMs() < deadline
        }
        func stopped() -> AbemaRenewalResult {
            renewal.expired || clock.monotonicMs() >= deadline ? .temporaryFailure : .cancelled
        }
        let limit = Task { [weak renewal, clock] in
            try? await clock.sleep(max(0, deadline - clock.monotonicMs()))
            guard !Task.isCancelled, let renewal, !renewal.ended else { return }
            renewal.expired = true
            renewal.abort()
        }
        defer { limit.cancel() }
        // The core's outcome for each candidate step.
        func verdict(_ step: AbemaRenewalCandidateStep) -> AbemaRenewalResult? { abemaRenewalCandidateVerdict(step: step) }
        do {
            await Task.yield()
            guard current() else { return stopped() }
            if abemaRenewalMethod(deviceSession: record.device != nil) == .deviceSession {
                return try await device(entry, renewal, deadline: deadline, current: current, stopped: stopped)
            }
            let delivered = await deliver(instance, current: current)
            guard current() else { return stopped() }
            guard let candidate = delivered else { return verdict(.delivered(present: false)) ?? .temporaryFailure }
            let consistent =
                (try? abemaBearerExpiryMs(bearer: candidate.bearer, userId: candidate.userId, nowMs: clock.wallMs()))
                == candidate.expiresAtMs
            if let refused = verdict(.decoded(consistent: consistent)) { return refused }
            func eligible() -> Bool { current() && clock.wallMs() < candidate.expiresAtMs }
            let profile = try await self.profile(instance, candidate, renewal, deadline: deadline, eligible: eligible)
            let profileCheck = abemaAccountProfileCheck(profile: profile, userId: candidate.userId, guestId: nil)
            if let refused = verdict(.profile(check: profileCheck)) { return refused }
            let email = try await self.email(instance, candidate, renewal, deadline: deadline, eligible: eligible)
            if let refused = verdict(.email(check: abemaAccountEmailCheck(registration: email))) { return refused }
            let sameUser = candidate.userId == record.userId
            let stillEligible = eligible()
            let extends = sameUser && stillEligible && candidate.expiresAtMs > record.expiresAtMs
            if let refused = verdict(.adoption(sameUser: sameUser, eligible: stillEligible, extends: extends)) { return refused }
            let saved: (saved: AbemaSavedAccount, replaced: Data?)?
            do {
                saved = try await store(instance).replace(
                    candidate, acceptedAtMs: clock.wallMs(), gate: renewal.gate, expected: record)
            } catch {
                throw AbemaFeedAccountFailed(failure: .storageFailed)
            }
            guard let saved else { throw AbemaFeedAccountFailed(failure: .cancelled) }
            if entry.epoch == renewal.epoch, entry.record == record { adoptRenewed(entry, from: record, to: saved.saved) }
            return .success
        } catch {
            // A storage failure stands; otherwise one no longer current stopped.
            let failure = (error as? AbemaFeedAccountFailed)?.failure ?? .temporary
            let result = verdict(.failed(failure: failure)) ?? .temporaryFailure
            return result == .storageFailure || current() ? result : stopped()
        }
    }

    /// A device session's renewal (#1989; Android's
    /// `AbemaDeviceRenewalOperation`): one POST of the device ID with the
    /// session cookie and no bearer over the instance's route. ABEMA may
    /// replace the cookie with each renewal, so a renewed bearer and the
    /// newest cookie are saved as soon as ABEMA answers, before the account
    /// checks; only ABEMA refusing the renewed bearer for the account undoes
    /// the write (the core's `abemaDeviceRenewalUndone`). An inconclusive
    /// check, a failed request or a cancellation keeps it. The device ID,
    /// cookie and bearer are never logged; only the answer's name is.
    private func device(
        _ entry: AbemaRenewalEntry, _ renewal: AbemaRenewal, deadline: Int64, current: @escaping () -> Bool,
        stopped: @escaping () -> AbemaRenewalResult
    ) async throws -> AbemaRenewalResult {
        let record = renewal.record
        let instance = entry.id
        func verdict(_ step: AbemaRenewalCandidateStep) -> AbemaRenewalResult? { abemaRenewalCandidateVerdict(step: step) }
        func ended(_ result: String) {
            log(AbemaAccountLog.renewal("DEVICE_RESULT", [DiagnosticField(key: .result, value: .name(value: result))]))
        }
        guard let session = record.device, let body = try? revealAbemaDeviceRenewalBody(deviceId: session.deviceId) else {
            return .temporaryFailure
        }
        let remaining = min(limits.requestMs, deadline - clock.monotonicMs())
        guard remaining > 0 else { return stopped() }
        let reply: AbemaDeviceReply
        do {
            reply = try await exchange.post(
                instance, url: abemaDeviceRenewalUrl(), body: body, bearer: nil, cookie: session.cookie, timeoutMs: remaining)
        } catch {
            if !renewal.aborted, !Task.isCancelled { renewal.transport = true }
            throw AbemaFeedAccountFailed(failure: renewal.aborted || Task.isCancelled ? .cancelled : .temporary)
        }
        guard current() else { return stopped() }
        let answeredWall = clock.wallMs()
        let answer = abemaDeviceRenewalAnswer(
            status: reply.status, body: reply.body, userId: record.userId, deviceId: session.deviceId, nowMs: answeredWall)
        // The newest session cookie after this answer: the saved one unless it set another.
        let newest =
            answer == .renewed
            ? revealAbemaDeviceSessionCookie(answer: .renewal, setCookie: reply.cookies, previous: session.cookie) : nil
        let outcome = abemaDeviceRenewalSession(renewal: answer, sessionKept: newest != nil)
        ended("\(outcome)")
        if abemaDeviceRenewalRetryable(renewal: outcome) { renewal.transport = true }
        if let refused = verdict(.deviceAnswer(renewal: outcome)) { return refused }
        guard let newest, let answered = reply.body,
            let bearer = try? revealAbemaDeviceRenewalBearer(
                body: answered, userId: record.userId, deviceId: session.deviceId, nowMs: answeredWall),
            let expiresAtMs = try? abemaBearerExpiryMs(bearer: bearer, userId: record.userId, nowMs: answeredWall)
        else { return verdict(.decoded(consistent: false)) ?? .interactionRequired }
        let candidate = AbemaCandidate(userId: record.userId, bearer: bearer, expiresAtMs: expiresAtMs)
        func eligible() -> Bool { current() && clock.wallMs() < candidate.expiresAtMs }
        let stillEligible = eligible()
        let extends = stillEligible && candidate.expiresAtMs > record.expiresAtMs
        if let refused = verdict(.adoption(sameUser: true, eligible: stillEligible, extends: extends)) { return refused }
        // Saved at once: a cancellation before this write saves nothing.
        let saved: (saved: AbemaSavedAccount, replaced: Data?)?
        do {
            saved = try await store(instance).replace(
                candidate, device: AbemaDeviceSessionValues(deviceId: session.deviceId, cookie: newest),
                acceptedAtMs: clock.wallMs(), gate: renewal.gate, expected: record)
        } catch {
            throw AbemaFeedAccountFailed(failure: .storageFailed)
        }
        guard let saved else { throw AbemaFeedAccountFailed(failure: .cancelled) }
        // The account checks on the saved renewal. One that ends it undoes the
        // write only when ABEMA refused the bearer for the account.
        func ends(_ step: AbemaRenewalCandidateStep) async -> AbemaRenewalResult? {
            guard let result = verdict(step) else { return nil }
            if abemaDeviceRenewalUndone(step: step) {
                // A failed restoration is a storage failure.
                do { _ = try await store(instance).restore(saved.replaced, over: saved.saved) } catch { return .storageFailure }
            } else {
                kept(entry, renewal, saved.saved)
            }
            return result
        }
        do {
            let profile = try await self.profile(instance, candidate, renewal, deadline: deadline, eligible: eligible)
            let profileCheck = abemaAccountProfileCheck(profile: profile, userId: candidate.userId, guestId: nil)
            if let result = await ends(.profile(check: profileCheck)) { return result }
            let email = try await self.email(instance, candidate, renewal, deadline: deadline, eligible: eligible)
            if let result = await ends(.email(check: abemaAccountEmailCheck(registration: email))) { return result }
        } catch {
            kept(entry, renewal, saved.saved)
            throw error
        }
        guard eligible() else {
            kept(entry, renewal, saved.saved)
            return stopped()
        }
        adoptRenewed(entry, from: record, to: saved.saved)
        return .success
    }

    /// A device renewal saved, then ended without verifying it: the saved
    /// grant stays, unverified, and is planned for; no screen adopts it.
    private func kept(_ entry: AbemaRenewalEntry, _ renewal: AbemaRenewal, _ saved: AbemaSavedAccount) {
        guard entry.epoch == renewal.epoch, entry.record == renewal.record else { return }
        entry.record = saved
        schedule(entry)
    }

    /// The grant ABEMA's own email request carries on the instance's account
    /// page, opened out of sight; nil when the page cannot open, refuses or
    /// ends without one.
    private func deliver(_ instance: String, current: @escaping () -> Bool) async -> AbemaCandidate? {
        guard let pages, let opened = await route(instance) else {
            log(Self.browser("UNAVAILABLE"))
            return nil
        }
        defer { Task { try? await opened.path.route?.close() } }
        guard current() else { return nil }
        let delivery = AbemaDelivery()
        let page = AbemaSignIn(
            store: AbemaSignIn.store(for: instance), fresh: false, path: opened.path, start: start, wallMs: clock.wallMs,
            current: { current() && !delivery.done },
            captured: { delivery.finish($0) }, closed: { delivery.finish(nil) }, refused: { delivery.finish(nil) },
            step: { [log] in log(AbemaAccountLog.renewal($0.rawValue)) })
        guard let close = pages(page) else {
            log(Self.browser("UNAVAILABLE"))
            return nil
        }
        let candidate = await withTaskCancellationHandler {
            await delivery.value()
        } onCancel: {
            Task { @MainActor in delivery.finish(nil) }
        }
        close()
        // A grant from a route that changed meanwhile is not used.
        guard candidate != nil, await opened.holds() else {
            log(Self.browser("NONE"))
            return nil
        }
        log(Self.browser("CANDIDATE"))
        return candidate
    }

    private static func browser(_ result: String) -> String {
        AbemaAccountLog.renewal("BROWSER_RESULT", [DiagnosticField(key: .result, value: .name(value: result))])
    }

    private func profile(
        _ instance: String, _ candidate: AbemaCandidate, _ renewal: AbemaRenewal, deadline: Int64, eligible: () -> Bool
    ) async throws -> AbemaAccountProfile {
        let reply = try await request(instance, .profile(userId: candidate.userId), candidate, renewal, deadline, eligible)
        switch abemaProfileAnswer(status: reply.status) {
        case .read:
            guard let body = reply.body, let named = try? abemaProfileUserId(body: body) else {
                throw AbemaFeedAccountFailed(failure: .refused)
            }
            return .identity(userId: named)
        case .rejected: return .rejected
        case .inconclusive: return .inconclusive
        }
    }

    private func email(
        _ instance: String, _ candidate: AbemaCandidate, _ renewal: AbemaRenewal, deadline: Int64, eligible: () -> Bool
    ) async throws -> AbemaEmailRegistration {
        let reply = try await request(instance, .email(userId: candidate.userId), candidate, renewal, deadline, eligible)
        do { return try abemaEmailRegistration(status: reply.status, body: reply.status == 200 ? reply.body : nil) } catch {
            throw AbemaFeedAccountFailed(failure: .refused)
        }
    }

    /// One account request for a renewal: its own limit within the
    /// renewal's.
    private func request(
        _ instance: String, _ request: AbemaRequest, _ candidate: AbemaCandidate, _ renewal: AbemaRenewal, _ deadline: Int64,
        _ eligible: () -> Bool
    ) async throws -> AbemaAccountReply {
        guard eligible() else { throw AbemaFeedAccountFailed(failure: .cancelled) }
        guard let url = abemaRequestUrl(request: request) else { throw AbemaFeedAccountFailed(failure: .refused) }
        let remaining = min(limits.requestMs, deadline - clock.monotonicMs())
        guard remaining > 0 else { throw AbemaFeedAccountFailed(failure: .cancelled) }
        let reply: AbemaAccountReply
        do { reply = try await exchange.get(instance, url: url, bearer: candidate.bearer, timeoutMs: remaining) } catch {
            if !renewal.aborted, !Task.isCancelled { renewal.transport = true }
            throw AbemaFeedAccountFailed(failure: renewal.aborted || Task.isCancelled ? .cancelled : .temporary)
        }
        log(AbemaAccountLog.renewalCheck(http: reply.status))
        guard eligible() else { throw AbemaFeedAccountFailed(failure: .cancelled) }
        return reply
    }

    /// The direct same-account successor, whose profile and email the
    /// renewal verified: playing feeds and the account section keep it.
    private func adoptRenewed(_ entry: AbemaRenewalEntry, from previous: AbemaSavedAccount, to saved: AbemaSavedAccount) {
        entry.record = saved
        entry.renewed.append((previous, saved))
        for watcher in watchers.values where watcher.instance == entry.id { watcher.renewed(previous, saved) }
        schedule(entry)
    }

    // MARK: Automatic renewal

    /// A saved grant's timer and job, both in the app while it runs.
    private func schedule(_ entry: AbemaRenewalEntry) {
        guard automatic, entries[entry.id] === entry else { return }
        reconcileTimer(entry)
        Task { await reconcileJob(entry) }
    }

    private func dropSchedules(_ entry: AbemaRenewalEntry) {
        entry.timer?.task?.cancel()
        entry.timer = nil
        entry.job?.cancel()
        entry.job = nil
    }

    /// The ledger failed: automatic renewal stops for this run of the app.
    private func disable() {
        automatic = false
        for entry in entries.values { dropSchedules(entry) }
    }

    /// An attempt waits without being spent while a sign-in page holds the
    /// website data, Forget runs or the app is away.
    private func held(_ entry: AbemaRenewalEntry) -> Bool {
        !entry.loaded || entry.signIns > 0 || entry.forgetting || !foreground
    }

    private static func generation(_ record: AbemaSavedAccount) -> AbemaGrantGeneration {
        AbemaGrantGeneration(generation: record.generation, acceptedWallMs: record.acceptedAtMs, expiresWallMs: record.expiresAtMs)
    }

    /// Android's `AbemaRenewalTimer`: each grant generation gets one attempt
    /// through the readiness path at its plan's first due time, tried again
    /// after one that ended without a result. A held attempt looks again
    /// after the core's recheck time.
    private func reconcileTimer(_ entry: AbemaRenewalEntry) {
        let generation = entry.record.flatMap { $0.expiresAtMs > $0.acceptedAtMs ? Self.generation($0) : nil }
        if let slot = entry.timer, let generation, slot.generation == generation { return }
        entry.timer?.task?.cancel()
        entry.timer = nil
        guard automatic, let generation else { return }
        let slot = AbemaTimerSlot(generation: generation)
        entry.timer = slot
        log(scheduled("TIMER_SCHEDULED", generation, dueWallMs: abemaRenewalDueWallMs(generation: generation)))
        armTimer(entry, slot)
    }

    /// A waiting timer looks at the clock again at least every few minutes.
    private func armTimer(_ entry: AbemaRenewalEntry, _ slot: AbemaTimerSlot, wait: Int64? = nil) {
        slot.task?.cancel()
        let remaining = wait ?? abemaRenewalDueWallMs(generation: slot.generation) - clock.wallMs()
        let delay = abemaRenewalTimerWaitMs(remainingMs: remaining, maximumWaitMs: policy.timer.maximumWaitMs) ?? 0
        slot.task = Task { [weak self, clock] in
            do { try await clock.sleep(delay) } catch { return }
            guard !Task.isCancelled else { return }
            self?.timerDue(entry, slot)
        }
    }

    private func timerDue(_ entry: AbemaRenewalEntry, _ slot: AbemaTimerSlot) {
        guard entry.timer === slot, !slot.fired, automatic, entries[entry.id] === entry else { return }
        if clock.wallMs() < abemaRenewalDueWallMs(generation: slot.generation) { return armTimer(entry, slot) }
        // An earlier window's attempt still running holds it too.
        if entry.timing || held(entry) { return armTimer(entry, slot, wait: policy.timer.manualRecheckMs) }
        slot.fired = true
        entry.timing = true
        log(AbemaAccountLog.renewal("TIMER_FIRED"))
        let generation = slot.generation
        let current = { [weak self] () -> Bool in
            guard let self else { return false }
            return self.automatic && self.entries[entry.id] === entry && entry.timer?.generation == generation
        }
        Task {
            // As Android's `AbemaRenewalTimerRun`, only a grant that changed
            // before the attempt makes it stale. Its own renewal replaces the
            // generation it fired for (#1813), so its result stands.
            var timed = AbemaRenewalTimerResult.stale
            if current() {
                let result = await ready(
                    entry.id, leadMs: policy.leadMs, deadline: clock.monotonicMs() + limits.renewalMs, current: current,
                    renewing: {})
                timed = abemaRenewalTimerResult(status: result.status, current: true)
            }
            entry.timing = false
            log(AbemaAccountLog.renewal("TIMER_RESULT", [DiagnosticField(key: .result, value: .name(value: "\(timed)"))]))
            // Only the same window retries; a replaced one has its own schedule.
            guard entry.timer === slot, slot.retries < policy.timer.retryMs.count, abemaRenewalTimerRetries(result: timed) else {
                return
            }
            slot.fired = false
            let wait = policy.timer.retryMs[slot.retries]
            slot.retries += 1
            armTimer(entry, slot, wait: wait)
        }
    }

    /// Android's renewal job (`AbemaRenewalJobRun`) and its ledger: the
    /// saved grant's plan runs at its due time, joining a renewal in flight
    /// or starting one without the readiness retries, and the core settles
    /// what its result means. An early attempt that did not renew moves to
    /// the next early time, then natural expiry; at or after expiry a
    /// retry-safe failure is tried again later, up to the core's attempts.
    /// The plan is kept across runs of the app. A held job looks again after
    /// the core's recheck time without spending an attempt.
    private func reconcileJob(_ entry: AbemaRenewalEntry) async {
        let generation = entry.record.flatMap { $0.expiresAtMs > $0.acceptedAtMs ? Self.generation($0) : nil }
        let prior = ledger.plan(entry.id)
        let plan: AbemaRenewalPlan?
        do { plan = try await ledger.reconcile(entry.id, generation) } catch { return disable() }
        if let plan, plan != prior, plan.pending {
            log(scheduled("JOB_SCHEDULED", plan.generation, dueWallMs: plan.dueWallMs))
        }
        armJob(entry)
    }

    /// A renewal plan's line. Debug builds also give the whole minutes until
    /// the grant expires and until the renewal is due, for timing a device
    /// test; Release builds name the event only.
    private func scheduled(_ event: String, _ generation: AbemaGrantGeneration, dueWallMs: Int64) -> String {
        #if DEBUG
        let now = clock.wallMs()
        return AbemaAccountLog.renewal(
            event,
            [
                DiagnosticField(key: .expiresInMin, value: .number(value: (generation.expiresWallMs - now) / 60_000)),
                DiagnosticField(key: .dueInMin, value: .number(value: (dueWallMs - now) / 60_000)),
            ])
        #else
        return AbemaAccountLog.renewal(event)
        #endif
    }

    private func armJob(_ entry: AbemaRenewalEntry) {
        entry.job?.cancel()
        entry.job = nil
        guard automatic, !entry.jobRunning, entries[entry.id] === entry else { return }
        if let plan = ledger.plan(entry.id), plan.pending { waitJob(entry, plan.dueWallMs - clock.wallMs()) }
    }

    private func waitJob(_ entry: AbemaRenewalEntry, _ remaining: Int64) {
        let delay = abemaRenewalTimerWaitMs(remainingMs: remaining, maximumWaitMs: policy.timer.maximumWaitMs) ?? 0
        entry.job = Task { [weak self, clock] in
            do { try await clock.sleep(delay) } catch { return }
            guard !Task.isCancelled else { return }
            await self?.runJob(entry)
        }
    }

    func runJob(_ instance: String) async {
        let entry = entry(instance)
        await entry.loading?.value
        await runJob(entry)
    }

    private func runJob(_ entry: AbemaRenewalEntry) async {
        guard !entry.jobRunning, entries[entry.id] === entry, let plan = ledger.plan(entry.id), plan.pending else { return }
        let now = clock.wallMs()
        if now < plan.dueWallMs { return armJob(entry) }
        if held(entry) { return waitJob(entry, policy.timer.manualRecheckMs) }
        // A changed or removed grant gets its own plan.
        guard let record = entry.record, Self.generation(record) == plan.generation else { return await reconcileJob(entry) }
        entry.jobRunning = true
        defer {
            entry.jobRunning = false
            armJob(entry)
        }
        let epoch = entry.epoch
        let deadline = clock.monotonicMs() + limits.renewalMs
        let current = { [weak self] () -> Bool in
            guard let self else { return false }
            return self.automatic && self.entries[entry.id] === entry && entry.epoch == epoch && entry.record == record
        }
        do {
            let probed = admit(entry, leadMs: policy.leadMs, deadline: deadline, retry: false, probe: true)
            if case .result(let result, let observed) = probed {
                // Not due after all (or nothing saved); a refusal, or another
                // renewal's remembered result, defers the plan.
                if result != .ready || observed {
                    try await ledger.postpone(
                        entry.id, !observed && result == .result(.storageFailure) ? .deferredStorage : .deferredFailure)
                }
                return
            }
            // Only a renewal in flight for this exact grant is joined and
            // counts as this job's attempt; other work holding the website
            // data defers the plan.
            var joined: AbemaRenewal?
            if case .launch = probed {} else {
                let evidence = apply(.scopeEvidence(instance: entry.id, scope: scopeId(entry.id, record, epoch)))
                if case .join(let renewal) = probed, case .evidence(let found) = evidence, found.completion == .pending {
                    joined = renewal
                }
                guard joined != nil else { return try await ledger.postpone(entry.id, .deferredFailure) }
            }
            // The attempt is recorded before it starts.
            guard let attempt = try await ledger.consume(entry.id, plan.generation, wallMs: clock.wallMs()) else { return }
            log(AbemaAccountLog.renewal(joined == nil ? "JOB_STARTED" : "JOB_JOINED"))
            let started: AbemaAdmission? =
                if let joined { .join(joined) } else if current() && !held(entry) {
                    admit(entry, leadMs: policy.leadMs, deadline: deadline, retry: false)
                } else { nil }
            var outcome = AbemaRenewalOutcome(result: .cancelled, cleanupConfirmed: true)
            var transport = false
            var observed = true
            switch started {
            case .launch(_, let work):
                let renewal = launch(entry, deadline: deadline, work: work)
                let result = await renewal.task?.value ?? .cancelled
                outcome = AbemaRenewalOutcome(result: result, cleanupConfirmed: true)
                transport = renewal.transport
            case .join(let renewal):
                // Another caller's renewal counts as this attempt; the result
                // it published is adopted.
                _ = await renewal.task?.value
                let published = apply(.evidence(instance: entry.id, matching: [renewal.work]))
                let completion: AbemaRenewalCompletion? = if case .evidence(let found) = published { found.completion } else { nil }
                if let adopted = abemaJoinedRenewalOutcome(completion: completion) {
                    outcome = adopted.outcome
                    transport = adopted.diagnostic && renewal.transport
                }
            default: observed = false
            }
            // Anything else that changed while the attempt was recorded stops it.
            let verdict = abemaRenewalVerdict(outcome: outcome, attemptCurrent: observed && current(), transportRetryable: transport)
            try await ledger.settle(entry.id, attempt, verdict.disposition, wallMs: clock.wallMs(), retrySafe: verdict.retrySafe)
            log(AbemaAccountLog.renewal("JOB_SETTLED", [DiagnosticField(key: .outcome, value: .name(value: "\(outcome.result)"))]))
        } catch { disable() }
    }

    // MARK: Entries

    private func store(_ instance: String) -> AbemaGrantStore { AbemaGrantStore(instance: instance, records: records) }

    private func entry(_ instance: String) -> AbemaRenewalEntry {
        if let entry = entries[instance] { return entry }
        let entry = AbemaRenewalEntry(id: instance)
        entries[instance] = entry
        entry.loading = Task {
            entry.record = try? await store(instance).read()
            entry.loaded = true
            schedule(entry)
        }
        return entry
    }
}

/// The first grant a hidden page delivers, or nil once it ends without one.
@MainActor
private final class AbemaDelivery {
    private(set) var done = false
    private var candidate: AbemaCandidate?
    private var waiting: CheckedContinuation<AbemaCandidate?, Never>?

    func finish(_ candidate: AbemaCandidate?) {
        guard !done else { return }
        done = true
        self.candidate = candidate
        waiting?.resume(returning: candidate)
        waiting = nil
    }

    func value() async -> AbemaCandidate? {
        if done { return candidate }
        return await withCheckedContinuation { waiting = $0 }
    }
}
