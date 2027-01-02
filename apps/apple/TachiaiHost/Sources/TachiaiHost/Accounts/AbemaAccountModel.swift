import Foundation
import Observation
import TachiaiCore

/// Why an ABEMA account action failed.
private struct AbemaActionFailed: Error {
    let failure: AbemaAccountFailure
}

/// One sign-in, from Connect until it ends.
@MainActor
private final class AbemaPendingSignIn {
    let deadlineMs: Int64
    let route: AbemaSignInRoute
    var page: AbemaSignIn?
    /// The latest grant ABEMA's page carried, not yet verified.
    var candidate: AbemaCandidate?
    /// The grant being verified, which leaving the foreground puts back.
    var verifying: AbemaCandidate?
    /// The page returned with a grant, which is verified in the foreground.
    var returned = false
    var ended = false
    /// Its grant was saved: it does not end unsaved.
    var stored = false
    /// What a verification may still save.
    var gate: AbemaCommitGate?
    var timer: Task<Void, Never>?

    init(deadlineMs: Int64, route: AbemaSignInRoute) {
        self.deadlineMs = deadlineMs
        self.route = route
    }
}

/// A TV sign-in by ABEMA's QR code (#1989), from its start until it saved
/// the account or ended. With credentials it is an ID and one-time password
/// sign-in (#2040): they are sent once and dropped as it starts sending.
@MainActor
private final class AbemaPendingDevice {
    let oneTime: Bool
    var credentials: AbemaOneTimeCredentials?
    var task: Task<Void, Never>?
    var progress: AbemaDeviceSignInProgress?
    var activation: AbemaDeviceActivation?
    /// What its save may still write.
    var gate: AbemaCommitGate?
    var ended = false
    /// Its account was saved: it does not end unsaved.
    var stored = false

    init(credentials: AbemaOneTimeCredentials? = nil) {
        oneTime = credentials != nil
        self.credentials = credentials
    }
}

/// The ABEMA account section of a provider's page (Android's
/// `AbemaAccountConnectionController`, as desktop ports it in
/// `abema-account.ts`): the saved account's status, Connect by email or Open
/// account, Sign in again, Check connection, Forget account and a sign-in's
/// Cancel and Finish connection. The rules are the shared core's. An expired
/// account is renewed (`AbemaRenewals`) before the section's first check, and
/// a renewed account replaces the one shown (#1777). A TV also signs in by
/// ABEMA's QR code (`connectDevice`, #1989) and by the account's ID and a
/// one-time password (`connectOneTime`, #2040).
@MainActor
@Observable
public final class AbemaAccountModel {
    /// ABEMA's sign-in can run here (iOS 18.4 or later); otherwise it is not
    /// offered (#1777).
    public let available: Bool
    /// ABEMA's sign-in page while it is open: it covers the app.
    public private(set) var signIn: AbemaSignIn?
    /// The TV sign-in's display while it runs, and how the last one ended
    /// until another starts; nil when there was none.
    public private(set) var deviceSignIn: AbemaDeviceSignInView?

    private var session = abemaAccountSessionStart()
    private var progress = AbemaAccountProgress.reading
    private var busy = true
    private(set) var forgetting = false
    private var record: AbemaSavedAccount?
    private var loaded = false
    /// A sign-in this section started is in progress (Android's
    /// `connectionFlow`).
    private var flow = false
    /// The app shows the page.
    private var shown = false
    /// The core's foreground: shown, and no sign-in page covers it.
    private var foreground = false
    private var pendingElapsedMs: Int64 = 0
    /// A sign-in holds a grant not being verified.
    private var captured = false
    /// Changes when the saved grant expires.
    private var expiries = 0
    /// The TV sign-in in progress.
    private var device: AbemaPendingDevice?

    /// Called when an action the page waits for ended.
    @ObservationIgnored var finished: (() -> Void)?
    @ObservationIgnored var log: (String) -> Void = AbemaAccountLog.write

    @ObservationIgnored private let instance: String
    @ObservationIgnored private let store: AbemaGrantStore
    @ObservationIgnored private let exchange: any AbemaAccountExchange
    @ObservationIgnored private let route: @Sendable (String) async -> AbemaSignInRoute?
    @ObservationIgnored private let clock: AccountClock
    /// The sign-in page's first page, in place of ABEMA's (UI tests).
    @ObservationIgnored private let signInStart: URL?
    @ObservationIgnored private let renewals: AbemaRenewals?
    /// Prepares a TV sign-in's challenge on ABEMA's page; nil where none can.
    @ObservationIgnored private let deviceLinks: (@Sendable () async -> AbemaPreparedDeviceLink?)?
    /// Prepares the fresh guest a TV's ID and one-time password sign-in
    /// sends with; nil where none can.
    @ObservationIgnored private let oneTimeGuests: (@Sendable () async -> AbemaSignInGuest?)?
    @ObservationIgnored private let deviceForeground: AbemaDeviceForeground
    @ObservationIgnored private var watching: UUID?
    @ObservationIgnored private let limits = abemaAccountLimits()
    /// Every action and Cancel takes a new run; work of an older one is
    /// dropped.
    @ObservationIgnored private var run = 0
    /// Forget takes a new epoch; a save that finishes after it is not adopted.
    @ObservationIgnored private var epoch = 0
    @ObservationIgnored private var pending: AbemaPendingSignIn?
    @ObservationIgnored private var acting = false
    @ObservationIgnored private var closed = false
    @ObservationIgnored private var loading: Task<Void, Never>?
    @ObservationIgnored private var work: Task<Void, Never>?
    @ObservationIgnored private var clearing: Task<Void, Never>?
    @ObservationIgnored private var reveal: Task<Void, Never>?
    @ObservationIgnored private var expiry: Task<Void, Never>?

    init(
        instance: String, store: AbemaGrantStore, exchange: any AbemaAccountExchange,
        route: @escaping @Sendable (String) async -> AbemaSignInRoute?, clock: AccountClock, available: Bool,
        signInStart: URL? = nil, renewals: AbemaRenewals? = nil,
        deviceLinks: (@Sendable () async -> AbemaPreparedDeviceLink?)? = nil,
        oneTimeGuests: (@Sendable () async -> AbemaSignInGuest?)? = nil
    ) {
        self.signInStart = signInStart
        self.instance = instance
        self.store = store
        self.exchange = exchange
        self.route = route
        self.clock = clock
        self.available = available
        self.renewals = renewals
        self.deviceLinks = deviceLinks
        self.oneTimeGuests = oneTimeGuests
        deviceForeground = AbemaDeviceForeground(shown: false)
        watching = renewals?.watch(instance) { [weak self] previous, saved in self?.renewed(previous, saved) }
    }

    // MARK: What the section shows

    /// The status, as read now: a connected grant past its expiry, or seen
    /// with the clock set back, needs reconnection.
    private var status: AbemaAccountStatus {
        _ = expiries
        guard session.status == .connected else { return session.status }
        guard let record else { return abemaAccountObservedStatus(status: session.status, usable: false) }
        return abemaAccountObservedStatus(status: session.status, usable: usable(record))
    }

    private var shownBusy: Bool { busy || forgetting }

    /// The section's progress: a TV sign-in's own while it runs (the core's
    /// mapping, as Android publishes it).
    private var shownProgress: AbemaAccountProgress {
        guard device != nil, progress == .idle else { return progress }
        return deviceSignIn?.progress.map { abemaDeviceSignInAccountProgress(progress: $0) }
            ?? deviceSignIn?.oneTime.map { abemaOneTimeSignInAccountProgress(progress: $0) } ?? .preparing
    }

    /// The one-line status.
    public var compact: String {
        abemaAccountCompactText(
            compact: abemaAccountCompact(status: status, progress: shownProgress, busy: shownBusy, ready: loaded)
        ).render()
    }

    public var help: String { abemaAccountHelpText(status: status, progress: shownProgress).render() }

    /// The help on a device that offers ABEMA's QR code sign-in (#1989), with
    /// a TV sign-in's progress line. Without ABEMA's email sign-in here
    /// (Apple TV, #2039) it describes the QR code sign-in and the ID and
    /// one-time password sign-in (#2040).
    public var deviceHelp: String {
        abemaAccountDeviceHelpText(
            status: status, progress: shownProgress, device: deviceSignIn?.progress, oneTime: deviceSignIn?.oneTime,
            webView: available, oneTimePassword: oneTimeAvailable
        ).render()
    }

    /// The ID and one-time password sign-in can run here (#2040).
    public var oneTimeAvailable: Bool { oneTimeGuests != nil }

    /// A TV sign-in is under way: from Sign in with QR code, or with ID and
    /// one-time password, until it saved the account or ended.
    public var deviceSigningIn: Bool { device != nil }

    /// The Finish connection dialog's line.
    public var detail: String { abemaAccountDetailText(status: status, progress: shownProgress).render() }

    /// `enabled`: the page accepts input.
    public func controls(enabled: Bool) -> AbemaAccountControls {
        abemaAccountControls(
            status: status, progress: shownProgress, busy: shownBusy, ready: loaded, enabled: enabled, pending: flow && foreground,
            pendingElapsedMs: pendingElapsedMs)
    }

    /// Finish connection is offered (Android's `canContinue`).
    public var offersFinish: Bool {
        guard let pending, !pending.ended else { return false }
        return abemaSignInOffersFinish(
            grantCaptured: captured, busy: shownBusy, foreground: foreground,
            beforeDeadline: clock.monotonicMs() < pending.deadlineMs)
    }

    /// A sign-in or Forget the page must wait for.
    var holds: Bool { busy || forgetting || pending != nil || device != nil }

    // MARK: The page

    /// The page shows the section: the saved account is read, and checked
    /// when `checks`.
    func enter(checks: Bool) {
        shown = true
        applyForeground()
        load()
        // Just after a sign-in, the account it saved was checked.
        if checks, !session.validated {
            work = Task { await checking(initial: true) }
        } else if loaded, !busy, !forgetting {
            progress = .idle
        }
    }

    /// The app returned to the page during an action. A sign-in's page takes
    /// its route again: iOS may have ended a suspended app's connections.
    public func enter() {
        shown = true
        if let pending, let page = pending.page, !pending.ended {
            Task {
                let path = await pending.route.reopen()
                guard self.pending === pending, !pending.ended else {
                    try? await path?.route?.close()
                    return
                }
                let old = page.path
                page.rerouted(path)
                if path != nil { try? await old.route?.close() }
            }
        }
        applyForeground()
    }

    /// The app left the page. A sign-in goes on when it returns.
    public func leave() {
        shown = false
        applyForeground()
    }

    /// Begins anew, as when the page opens: any check ends and the account
    /// is read again. A sign-in or Forget goes on.
    func reset() {
        acting = false
        guard pending == nil, device == nil, !forgetting else { return }
        run += 1
        work?.cancel()
        if loaded {
            busy = false
            progress = .reading
        }
    }

    /// The page closed: a sign-in and a check end. An accepted Forget goes on.
    func close() {
        acting = false
        run += 1
        work?.cancel()
        if let pending { end(pending) }
        stopDevice()
        flow = false
        closed = true
        expiry?.cancel()
        if let watching { renewals?.unwatch(watching) }
        watching = nil
        updateReveal()
    }

    /// Waits for an accepted Forget.
    func settled() async { await clearing?.value }

    // MARK: Actions

    /// Connect by email, Open account (the main button), or Sign in again
    /// (`fresh`), whose page first clears ABEMA's remembered login.
    public func connect(fresh: Bool) {
        acting = true
        guard available else { return settleAction() }
        work = Task { await opening(fresh: fresh) }
    }

    /// Check connection.
    public func check() {
        acting = true
        work = Task { await checking(initial: false) }
    }

    /// Cancel: the sign-in ends, with any grant it captured, and any check.
    /// The saved account is unchanged.
    public func cancel() {
        acting = true
        guard flow || pending != nil else { return settleAction() }
        stop()
        applyForeground()
    }

    /// Finish connection: the captured grant is verified.
    public func finish() {
        acting = true
        guard let pending, offersFinish else { return settleAction() }
        verify(pending)
    }

    /// Forget deletes this instance's saved grant only. The sign-in page's
    /// remembered login, the routes and the streams are kept.
    public func forget() {
        acting = true
        guard !forgetting else { return }
        run += 1
        let run = run
        epoch += 1
        work?.cancel()
        if let pending { end(pending) }
        stopDevice()
        setFlow(false)
        renewals?.forgetting(instance)
        forgetting = true
        busy = false
        adopt(nil)
        step(.forgotten)
        progress = .forgetting
        loaded = true
        applyForeground()
        clearing = Task {
            do { try await store.forget() } catch { if self.run == run { step(.storageFailed) } }
            await renewals?.changed(instance)
            forgetting = false
            if self.run == run { progress = .idle }
            settleAction()
        }
    }

    // MARK: Reading and checking

    /// Reads the saved account once. Only Forget, which leaves none, makes
    /// what it read stale.
    private func load() {
        guard loading == nil else { return }
        let epoch = epoch
        loading = Task {
            let read: AbemaSavedAccount??
            do { read = .some(try await store.read()) } catch { read = .none }
            guard self.epoch == epoch, !loaded else { return }
            if let read {
                adopt(read)
                step(.unvalidated(saved: read != nil, foreground: foreground))
            } else {
                record = nil
                step(.storageFailed)
            }
            loaded = true
            busy = false
            progress = .idle
        }
    }

    /// Checks the saved account (Android's `validateSaved`): the profile must
    /// name the same user and the email must be registered. `initial` is the
    /// check as the section opens (Reading…); otherwise Checking….
    private func checking(initial: Bool) async {
        await loading?.value
        guard let run = begin(initial ? .reading : .checking, initial ? .load : .check) else { return settleAction() }
        let epoch = epoch
        // Android's readiness before the section opens: an expired saved
        // grant is renewed first, joining any renewal in flight; whatever its
        // result, the check then runs. Check connection does not renew: an
        // expired grant needs reconnection.
        if initial, let renewals, let record, clock.wallMs() >= record.expiresAtMs {
            _ = await renewals.ready(
                instance, deadline: clock.monotonicMs() + limits.renewalMs,
                current: { [weak self] in self?.run == run && self?.epoch == epoch },
                renewing: { if self.run == run, progress != .renewing { progress = .renewing } })
            guard self.run == run, self.epoch == epoch else { return finishRun(run) }
            if progress == .renewing { progress = .reading }
        }
        let deadline = clock.monotonicMs() + limits.checkMs
        step(.unvalidated(saved: record != nil, foreground: foreground))
        do {
            let read: AbemaSavedAccount?
            do { read = try await store.read() } catch { throw AbemaActionFailed(failure: .storageFailed) }
            guard self.run == run, self.epoch == epoch else { throw AbemaActionFailed(failure: .cancelled) }
            adopt(read)
            step(.unvalidated(saved: read != nil, foreground: foreground))
            guard let record = read else { return finishRun(run) }
            // Not usable as the check begins, the account needs reconnection.
            // Once it is under way, an expired grant does too; a clock set
            // back since ends the check as cancelled.
            func current(begun: Bool) throws {
                if clock.monotonicMs() >= deadline { throw AbemaActionFailed(failure: .timeLimitReached) }
                if begun, clock.wallMs() >= record.expiresAtMs { throw AbemaActionFailed(failure: .expired) }
                if !step(.used(grant: record.times, nowWallMs: clock.wallMs(), admitted: usable(record))) {
                    throw AbemaActionFailed(failure: begun ? .cancelled : .expired)
                }
                if self.run != run || self.record != record { throw AbemaActionFailed(failure: .cancelled) }
            }
            guard (try? abemaBearerExpiryMs(bearer: record.bearer, userId: record.userId, nowMs: clock.wallMs())) == record.expiresAtMs
            else { throw AbemaActionFailed(failure: .expired) }
            progress = .checking
            try current(begun: false)
            let profile = try await self.profile(record.userId, record.bearer, run, deadline)
            try current(begun: true)
            try verified(abemaAccountProfileCheck(profile: profile, userId: record.userId, guestId: nil), inconclusiveTemporary: true)
            let email = try await self.email(record.userId, record.bearer, run, deadline)
            try current(begun: true)
            try verified(abemaAccountEmailCheck(registration: email), inconclusiveTemporary: true)
            step(.validated)
            watchExpiry()
        } catch {
            if self.run == run { failed((error as? AbemaActionFailed)?.failure ?? .temporary) }
        }
        finishRun(run)
    }

    private func profile(_ userId: String, _ bearer: String, _ run: Int, _ deadline: Int64) async throws -> AbemaAccountProfile {
        let reply = try await request(.profile, .profile(userId: userId), bearer, run, deadline)
        switch abemaProfileAnswer(status: reply.status) {
        case .read:
            guard let body = reply.body, let named = try? abemaProfileUserId(body: body) else {
                throw AbemaActionFailed(failure: .refused)
            }
            return .identity(userId: named)
        case .rejected: return .rejected
        case .inconclusive: return .inconclusive
        }
    }

    private func email(_ userId: String, _ bearer: String, _ run: Int, _ deadline: Int64) async throws -> AbemaEmailRegistration {
        let reply = try await request(.email, .email(userId: userId), bearer, run, deadline)
        do {
            return try abemaEmailRegistration(status: reply.status, body: reply.status == 200 ? reply.body : nil)
        } catch { throw AbemaActionFailed(failure: .refused) }
    }

    /// One account request over the instance's route, within `deadline`.
    private func request(
        _ phase: AbemaAccountLog.Phase, _ request: AbemaRequest, _ bearer: String, _ run: Int, _ deadline: Int64
    ) async throws -> AbemaAccountReply {
        guard self.run == run else { throw AbemaActionFailed(failure: .cancelled) }
        guard let url = abemaRequestUrl(request: request) else { throw AbemaActionFailed(failure: .refused) }
        let remaining = min(limits.requestMs, deadline - clock.monotonicMs())
        guard remaining > 0 else { throw AbemaActionFailed(failure: .timeLimitReached) }
        let reply: AbemaAccountReply
        do { reply = try await exchange.get(instance, url: url, bearer: bearer, timeoutMs: remaining) } catch {
            if self.run != run { throw AbemaActionFailed(failure: .cancelled) }
            throw AbemaActionFailed(failure: clock.monotonicMs() >= deadline ? .timeLimitReached : .temporary)
        }
        log(AbemaAccountLog.request(phase, http: reply.status))
        guard self.run == run else { throw AbemaActionFailed(failure: .cancelled) }
        return reply
    }

    /// Throws the action's failure for a failed check step.
    private func verified(_ check: AbemaAccountCheck, inconclusiveTemporary: Bool) throws {
        if let failure = abemaAccountCheckFailure(check: check, inconclusiveTemporary: inconclusiveTemporary) {
            throw AbemaActionFailed(failure: failure)
        }
    }

    // MARK: Signing in

    /// Opens ABEMA's account page on the instance's route, over the section.
    private func opening(fresh: Bool) async {
        await loading?.value
        guard let run = begin(.preparing, .signIn) else { return settleAction() }
        // It replaces a TV sign-in, as it replaces a waiting email sign-in.
        stopDevice()
        setFlow(true)
        let deadline = clock.monotonicMs() + limits.signInMs
        let opened = await route(instance)
        guard let opened, self.run == run else {
            try? await opened?.path.route?.close()
            if self.run == run { failed(opened == nil ? .temporary : .cancelled) }
            return finishRun(run)
        }
        let pending = AbemaPendingSignIn(deadlineMs: deadline, route: opened)
        let page = AbemaSignIn(
            store: AbemaSignIn.store(for: instance), fresh: fresh, path: opened.path, start: signInStart, wallMs: clock.wallMs,
            current: { [weak self, weak pending] in
                guard let self, let pending else { return false }
                return self.current(pending)
            },
            captured: { [weak self, weak pending] candidate in
                guard let self, let pending, self.current(pending) else { return }
                pending.candidate = candidate
                self.captured = pending.verifying == nil
            },
            closed: { [weak self, weak pending] in
                guard let self, let pending else { return }
                self.returned(pending)
            },
            refused: { [weak self, weak pending] in
                guard let self, let pending, self.pending === pending, !pending.ended else { return }
                self.log(AbemaAccountLog.signIn(AbemaSignInStep.pageRefused.rawValue))
                self.stop()
                self.applyForeground()
            },
            step: { [weak self] step in self?.log(AbemaAccountLog.signIn(step.rawValue)) })
        pending.page = page
        self.pending = pending
        // The page holds the instance's website data: no renewal runs.
        renewals?.signInOpened(instance)
        pending.timer = Task { [weak self, weak pending] in
            try? await Task.sleep(for: .milliseconds(max(0, deadline - (self?.clock.monotonicMs() ?? deadline))))
            guard !Task.isCancelled, let self, let pending else { return }
            self.expire(pending)
        }
        signIn = page
        // Handed to ABEMA's page: the action stops being busy and shows
        // Waiting for approval; the page covers the section, which goes to
        // the background, as Android's sign-in browser takes the app there.
        busy = false
        progress = .waitingApproval
        applyForeground()
        finishRun(run)
    }

    private func current(_ pending: AbemaPendingSignIn) -> Bool {
        self.pending === pending && !pending.ended && clock.monotonicMs() < pending.deadlineMs
    }

    /// The page closed (the core's `abema_sign_in_return`): with a captured
    /// grant, it is verified in the foreground; without one, the sign-in ends
    /// at once with the status unchanged.
    private func returned(_ pending: AbemaPendingSignIn) {
        guard self.pending === pending, !pending.ended else { return }
        signIn = nil
        let usable = pending.candidate != nil && clock.monotonicMs() < pending.deadlineMs && !busy
        if abemaSignInReturn(grantCaptured: usable, automaticRenewal: false) != .verify {
            log(AbemaAccountLog.signIn(AbemaSignInStep.returnedWithout.rawValue))
            run += 1
            let run = run
            end(pending)
            if clock.monotonicMs() >= pending.deadlineMs { failed(.expired) }
            idle(run)
        } else {
            pending.returned = true
        }
        applyForeground()
    }

    private func verify(_ pending: AbemaPendingSignIn) {
        guard let grant = pending.candidate, clock.monotonicMs() < pending.deadlineMs else {
            run += 1
            let run = run
            end(pending)
            if clock.monotonicMs() >= pending.deadlineMs { failed(.expired) }
            return idle(run)
        }
        // Refused (another action, Forget or the background), the grant waits
        // for Finish connection.
        guard case .start = abemaAccountActionStart(activity: activity, action: .finishSignIn) else { return }
        pending.candidate = nil
        pending.returned = false
        pending.verifying = grant
        captured = false
        run += 1
        let run = run
        busy = true
        progress = .checking
        updateReveal()
        log(AbemaAccountLog.signIn(AbemaSignInStep.readStarted.rawValue))
        work = Task { await verifying(grant, pending, run) }
    }

    /// Verifies a captured grant over the route and saves it (Android's
    /// `finishEmailConnection`). A new sign-in refuses an inconclusive answer.
    private func verifying(_ grant: AbemaCandidate, _ pending: AbemaPendingSignIn, _ run: Int) async {
        let epoch = epoch
        do {
            let began = clock.wallMs()
            guard (try? abemaBearerExpiryMs(bearer: grant.bearer, userId: grant.userId, nowMs: began)) == grant.expiresAtMs else {
                throw AbemaActionFailed(failure: .refused)
            }
            func current() throws {
                let now = clock.wallMs()
                if clock.monotonicMs() >= pending.deadlineMs || now < began || now >= grant.expiresAtMs {
                    throw AbemaActionFailed(failure: .expired)
                }
                if self.run != run || self.pending !== pending || pending.ended { throw AbemaActionFailed(failure: .cancelled) }
            }
            func routeHeld() async throws {
                // A sign-in that began on another route is not saved.
                guard await pending.route.holds() else { throw AbemaActionFailed(failure: .cancelled) }
                try current()
            }
            try current()
            try await routeHeld()
            let profile = try await self.profile(grant.userId, grant.bearer, run, pending.deadlineMs)
            try current()
            try verified(abemaAccountProfileCheck(profile: profile, userId: grant.userId, guestId: nil), inconclusiveTemporary: false)
            let email = try await self.email(grant.userId, grant.bearer, run, pending.deadlineMs)
            try current()
            try verified(abemaAccountEmailCheck(registration: email), inconclusiveTemporary: false)
            try await routeHeld()
            // A clock set back before the latest time the saved account was
            // found usable saves nothing.
            let saving = clock.wallMs()
            guard
                abemaAccountWallUsable(
                    acceptedWallMs: saving, expiresWallMs: grant.expiresAtMs, lastWallMs: session.lastWallMs, nowWallMs: saving)
            else { throw AbemaActionFailed(failure: .storageFailed) }
            let (prior, priorValidated) = (record, session.validated)
            let gate = AbemaCommitGate()
            pending.gate = gate
            let saved: (saved: AbemaSavedAccount, replaced: Data?)?
            do { saved = try await store.replace(grant, acceptedAtMs: saving, gate: gate) } catch {
                throw AbemaActionFailed(failure: .storageFailed)
            }
            guard let saved else { throw AbemaActionFailed(failure: .cancelled) }
            // Saved: Forget since then keeps nothing.
            guard self.epoch == epoch else { return }
            let admitted = self.run == run && foreground && self.pending === pending && !pending.ended
            Task { [renewals, instance] in await renewals?.changed(instance) }
            if step(.replaced(grant: saved.saved.times, nowWallMs: clock.wallMs(), admitted: admitted)) {
                adopt(saved.saved)
                watchExpiry()
                log(AbemaAccountLog.signIn(AbemaSignInStep.grantStored.rawValue))
                pending.stored = true
                if self.run == run {
                    end(pending)
                    finishRun(run)
                }
                return
            }
            // Refused (Cancel or the background interrupted it, or the clock
            // was set back): the earlier account is put back.
            let restored = try? await store.restore(saved.replaced, over: saved.saved)
            Task { [renewals, instance] in await renewals?.changed(instance) }
            if let prior, restored == prior, self.run == run, foreground, self.epoch == epoch, record == prior {
                let at = clock.wallMs()
                let consistent = (try? abemaBearerExpiryMs(bearer: prior.bearer, userId: prior.userId, nowMs: at)) == prior.expiresAtMs
                step(.adopted(grant: prior.times, nowWallMs: at, validated: priorValidated, admitted: consistent))
            }
            throw AbemaActionFailed(failure: .storageFailed)
        } catch {
            if self.run == run { failed((error as? AbemaActionFailed)?.failure ?? .temporary) }
        }
        if self.run == run {
            end(pending)
            finishRun(run)
        }
    }

    /// Ends a sign-in: its page closes and any captured grant is dropped.
    /// One that saved nothing is noted in a Debug build (#1937).
    private func end(_ pending: AbemaPendingSignIn) {
        guard !pending.ended else { return }
        pending.ended = true
        #if DEBUG
        if !pending.stored { log(AbemaAccountLog.endedUnsaved()) }
        #endif
        pending.candidate = nil
        pending.verifying = nil
        pending.gate?.close()
        pending.timer?.cancel()
        let path = pending.page?.path
        if pending.page != nil { renewals?.signInClosed(instance) }
        if self.pending === pending {
            self.pending = nil
            captured = false
            signIn = nil
        }
        Task { try? await path?.route?.close() }
    }

    private func expire(_ pending: AbemaPendingSignIn) {
        guard self.pending === pending, !pending.ended else { return }
        run += 1
        let run = run
        work?.cancel()
        end(pending)
        failed(.expired)
        idle(run)
        applyForeground()
    }

    private func stop() {
        run += 1
        let run = run
        work?.cancel()
        if let pending { end(pending) }
        stopDevice()
        setFlow(false)
        idle(run)
    }

    // MARK: A TV sign-in

    /// Sign in with QR code (#1989; Android's `connectDevice`): ABEMA's page
    /// prepares a fresh guest's challenge, the user approves it in ABEMA's
    /// phone app, and the account passes the email sign-in's checks and is
    /// saved with its device session. The core's sign-in decides each step
    /// (`requestAbemaDeviceSignIn`). It replaces a waiting email sign-in.
    /// Leaving the screen pauses it; Cancel, Forget, another sign-in and
    /// closing end it.
    public func connectDevice() {
        acting = true
        guard device == nil, let deviceLinks, case .start = abemaAccountActionStart(activity: activity, action: .deviceLink)
        else { return settleAction() }
        // It replaces a waiting email sign-in (Android's `connectDevice`).
        if let pending { end(pending) }
        let link = AbemaPendingDevice()
        device = link
        deviceSignIn = AbemaDeviceSignInView(progress: nil, activation: nil)
        progress = .idle
        setFlow(true)
        let epoch = epoch
        link.task = Task { await runDevice(link, deviceLinks, epoch) }
    }

    /// Sign in with ID and one-time password (#2040; Android's
    /// `connectOneTime`): a fresh guest from ABEMA's page sends the account's
    /// ABEMA ID and a one-time password once, then the QR sign-in's account
    /// checks run and the account is saved with its device session, as the
    /// QR sign-in's (`requestAbemaOneTimeSignIn`). It replaces a waiting
    /// email sign-in; Cancel, Forget, another sign-in and closing end it.
    /// The credentials are dropped when it does not start.
    public func connectOneTime(id: String, password: String) {
        acting = true
        guard device == nil, let oneTimeGuests, case .start = abemaAccountActionStart(activity: activity, action: .deviceLink)
        else { return settleAction() }
        if let pending { end(pending) }
        let link = AbemaPendingDevice(credentials: AbemaOneTimeCredentials(id: id, password: password))
        device = link
        deviceSignIn = AbemaDeviceSignInView(progress: nil, activation: nil, oneTime: nil)
        progress = .idle
        setFlow(true)
        let epoch = epoch
        link.task = Task { await runOneTime(link, oneTimeGuests, epoch) }
    }

    private func runOneTime(
        _ link: AbemaPendingDevice, _ prepare: @escaping @Sendable () async -> AbemaSignInGuest?, _ epoch: Int
    ) async {
        let credentials = link.credentials
        link.credentials = nil
        // Stopped since: its credentials were dropped.
        guard let credentials, device === link else { return endDevice(link, .cancelled) }
        let result = await requestAbemaOneTimeSignIn(
            prepare: prepare, exchange: exchange, instance: instance, credentials: credentials, clock: clock, log: log,
            onProgress: { [weak self] in self?.showOneTime(link, $0) })
        switch result {
        case .approved(let grant, let deviceSession): await acceptDevice(link, grant, deviceSession, epoch)
        case .failed(let failure):
            endDevice(link, failure.map { abemaOneTimeSignInAccountFailure(failure: $0) }, oneTime: failure)
        }
    }

    /// An ID and one-time password sign-in's progress.
    private func showOneTime(_ link: AbemaPendingDevice, _ progress: AbemaOneTimeSignInProgress) {
        guard device === link else { return }
        deviceSignIn = AbemaDeviceSignInView(progress: nil, activation: nil, oneTime: progress)
    }

    private func runDevice(
        _ link: AbemaPendingDevice, _ prepare: @escaping @Sendable () async -> AbemaPreparedDeviceLink?, _ epoch: Int
    ) async {
        let result = await requestAbemaDeviceSignIn(
            prepare: prepare, exchange: exchange, instance: instance, foreground: deviceForeground, clock: clock, log: log,
            onProgress: { [weak self] in self?.showDevice(link, progress: $0) },
            onActivation: { [weak self] in self?.showDevice(link, activation: $0) })
        switch result {
        case .approved(let grant, let deviceSession): await acceptDevice(link, grant, deviceSession, epoch)
        case .failed(let failure): endDevice(link, failure)
        }
    }

    /// The core's progress and the activation while it shows it.
    private func showDevice(
        _ link: AbemaPendingDevice, progress: AbemaDeviceSignInProgress? = nil, activation: AbemaDeviceActivation? = nil
    ) {
        guard device === link else { return }
        if let progress { link.progress = progress }
        if let activation { link.activation = activation }
        deviceSignIn = AbemaDeviceSignInView(
            progress: link.progress,
            activation: abemaDeviceSignInShowsActivation(progress: link.progress) ? link.activation : nil)
    }

    /// Saves an approved TV sign-in's account with its device session, as a
    /// verified email sign-in's is saved: while the sign-in is current and on
    /// screen, and put back as it was when the core refuses it afterwards.
    private func acceptDevice(
        _ link: AbemaPendingDevice, _ grant: AbemaCandidate, _ deviceSession: AbemaDeviceSessionValues, _ epoch: Int
    ) async {
        func current() -> Bool { device === link && !link.ended && foreground && self.epoch == epoch }
        guard current() else { return endDevice(link, .cancelled) }
        // A clock set back before the latest time the saved account was
        // found usable saves nothing.
        let saving = clock.wallMs()
        guard
            abemaAccountWallUsable(
                acceptedWallMs: saving, expiresWallMs: grant.expiresAtMs, lastWallMs: session.lastWallMs, nowWallMs: saving)
        else { return endDevice(link, .storageFailed) }
        let (prior, priorValidated) = (record, session.validated)
        let gate = AbemaCommitGate()
        link.gate = gate
        let saved: (saved: AbemaSavedAccount, replaced: Data?)?
        do { saved = try await store.replace(grant, device: deviceSession, acceptedAtMs: saving, gate: gate) } catch {
            return endDevice(link, .storageFailed)
        }
        guard let saved else { return endDevice(link, .cancelled) }
        // Saved: Forget since then keeps nothing.
        guard self.epoch == epoch else { return endDevice(link, .cancelled) }
        Task { [renewals, instance] in await renewals?.changed(instance) }
        if step(.replaced(grant: saved.saved.times, nowWallMs: clock.wallMs(), admitted: current())) {
            adopt(saved.saved)
            watchExpiry()
            log(AbemaAccountLog.signIn(AbemaSignInStep.grantStored.rawValue))
            link.stored = true
            return endDevice(link, nil)
        }
        // Refused (Cancel or the background interrupted it, or the clock was
        // set back): the earlier account is put back.
        let restored = try? await store.restore(saved.replaced, over: saved.saved)
        Task { [renewals, instance] in await renewals?.changed(instance) }
        if let prior, restored == prior, foreground, self.epoch == epoch, record == prior {
            let at = clock.wallMs()
            let consistent =
                (try? abemaBearerExpiryMs(bearer: prior.bearer, userId: prior.userId, nowMs: at)) == prior.expiresAtMs
            step(.adopted(grant: prior.times, nowWallMs: at, validated: priorValidated, admitted: consistent))
        }
        endDevice(link, .storageFailed)
    }

    /// The TV sign-in ended: saved, failed, or cancelled while still
    /// current. One that Cancel, Forget, another sign-in or closing removed
    /// shows nothing. One that saved nothing is noted in a Debug build.
    private func endDevice(
        _ link: AbemaPendingDevice, _ failure: AbemaAccountFailure?, oneTime: AbemaOneTimeSignInFailure? = nil
    ) {
        guard !link.ended else { return }
        link.ended = true
        link.credentials = nil
        link.gate?.close()
        #if DEBUG
        if !link.stored { log(AbemaAccountLog.endedUnsaved()) }
        #endif
        guard device === link else { return }
        device = nil
        let ended = failure ?? .cancelled
        deviceSignIn =
            link.oneTime
            ? AbemaDeviceSignInView(
                progress: nil, activation: nil,
                oneTime: link.stored ? .succeeded : .failed(failure: oneTime ?? .account(failure: ended)))
            : AbemaDeviceSignInView(progress: link.stored ? .succeeded : .failed(failure: ended), activation: nil)
        if !link.stored { failed(ended) }
        setFlow(false)
        if !busy, !forgetting { progress = .idle }
        settleAction()
    }

    /// Ends the TV sign-in at once: it saves and shows nothing.
    private func stopDevice() {
        guard let link = device else { return }
        device = nil
        deviceSignIn = nil
        link.credentials = nil
        link.gate?.close()
        link.task?.cancel()
    }

    // MARK: The foreground

    /// The section leaves or returns to the foreground (the core's
    /// `abema_account_in_foreground`): the app leaves the page or a sign-in
    /// page covers it. Either way no account stays validated. Leaving ends a
    /// check; a sign-in, its verification and Forget go on, the verification
    /// as a grant waiting for Finish connection. On returning, a sign-in
    /// whose page returned with a grant verifies it.
    private func applyForeground() {
        guard !closed else { return }
        let now = abemaAccountInForeground(appShown: shown, signInShown: signIn != nil)
        deviceForeground.set(now)
        guard now != foreground else { return updateReveal() }
        foreground = now
        if !now, busy, pending == nil {
            run += 1
            work?.cancel()
            busy = false
        }
        if !now, busy, let pending, let verifying = pending.verifying {
            run += 1
            work?.cancel()
            busy = false
            pending.gate?.close()
            pending.candidate = verifying
            pending.verifying = nil
            pending.returned = false
            captured = true
        }
        if !busy, !forgetting { progress = .idle }
        step(.unvalidated(saved: record != nil, foreground: now))
        if now, let pending,
            abemaAccountForegroundAction(returnedGrant: pending.returned, signIn: true, forgetting: forgetting) == .finishSignIn
        {
            verify(pending)
        }
        updateReveal()
        settleAction()
    }

    // MARK: State

    private var activity: AbemaAccountActivity {
        AbemaAccountActivity(
            closed: closed, foreground: foreground, busy: busy, forgetting: forgetting, deviceLink: device != nil,
            signIn: pending != nil, signInRenewal: false, renewal: false)
    }

    /// Starts an action by the core's rule; its run, or nil when refused.
    private func begin(_ progress: AbemaAccountProgress, _ action: AbemaAccountAction) -> Int? {
        guard case .start(let replacement) = abemaAccountActionStart(activity: activity, action: action) else { return nil }
        if replacement.endWaiting, let pending { end(pending) }
        busy = true
        self.progress = progress
        run += 1
        return run
    }

    private func finishRun(_ run: Int) {
        guard self.run == run else { return }
        progress = abemaAccountActionEnd(stillBusy: busy, shown: progress)
        busy = false
        if pending == nil { setFlow(false) }
        settleAction()
    }

    private func idle(_ run: Int) {
        guard self.run == run else { return }
        busy = false
        progress = .idle
        if pending == nil { setFlow(false) }
        settleAction()
    }

    /// The action the page waits for has ended: the page reads its streams
    /// again.
    private func settleAction() {
        guard acting, foreground, !busy, !forgetting, progress == .idle, pending == nil, device == nil else { return }
        acting = false
        finished?()
    }

    private func failed(_ failure: AbemaAccountFailure) {
        log(AbemaAccountLog.failed(progress, failure))
        step(.failed(failure: failure, grant: record?.times, nowWallMs: clock.wallMs(), admitted: session.status == .connected))
    }

    @discardableResult
    private func step(_ event: AbemaAccountSessionEvent) -> Bool {
        let step = abemaAccountSessionStep(state: session, event: event)
        session = step.state
        return step.usable
    }

    private func usable(_ record: AbemaSavedAccount) -> Bool {
        abemaAccountWallUsable(
            acceptedWallMs: record.acceptedAtMs, expiresWallMs: record.expiresAtMs, lastWallMs: session.lastWallMs,
            nowWallMs: clock.wallMs())
    }

    /// A renewal replaced `previous`, which the section shows, with `saved`,
    /// whose profile and email it verified: the account stays connected.
    private func renewed(_ previous: AbemaSavedAccount, _ saved: AbemaSavedAccount) {
        guard !closed, !forgetting, record == previous else { return }
        adopt(saved)
        if step(.used(grant: saved.times, nowWallMs: clock.wallMs(), admitted: true)) { step(.validated) }
        watchExpiry()
    }

    private func adopt(_ saved: AbemaSavedAccount?) {
        record = saved
        expiry?.cancel()
        expiry = nil
    }

    /// A connected account stops being usable at its expiry; the section
    /// shows it then. A long wait is split (the core's rule).
    private func watchExpiry() {
        expiry?.cancel()
        guard let record,
            let wait = abemaAccountExpiryWaitMs(
                expiresWallMs: record.expiresAtMs, nowWallMs: clock.wallMs(), maximumWaitMs: limits.expiryRecheckMs)
        else { return }
        expiry = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(wait))
            guard !Task.isCancelled, let self, self.record == record else { return }
            self.expiries += 1
            self.watchExpiry()
        }
    }

    private func setFlow(_ value: Bool) {
        flow = value
        updateReveal()
    }

    /// After half a second pending, the main button becomes the sign-in's
    /// Cancel (the core's `pending_reveal_ms`).
    private func updateReveal() {
        guard flow && foreground else {
            reveal?.cancel()
            reveal = nil
            if pendingElapsedMs != 0 { pendingElapsedMs = 0 }
            return
        }
        guard reveal == nil, let wait = controls(enabled: true).pendingRevealMs else { return }
        reveal = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(wait))
            guard !Task.isCancelled, let self else { return }
            self.reveal = nil
            self.pendingElapsedMs += wait
            self.updateReveal()
        }
    }
}
