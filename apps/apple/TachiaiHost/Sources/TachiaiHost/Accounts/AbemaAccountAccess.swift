import Foundation
import TachiaiCore

/// The account an ABEMA feed plays with, in memory while it plays: the saved
/// account as it was validated, and the device its bearer names, which
/// ABEMA's page is given in place of a guest's (#1777).
struct AbemaFeedGrant: Sendable, Equatable, Redacted {
    let account: AbemaSavedAccount
    let deviceId: String
    /// A broadcast slot's authority from the account's subscription, for
    /// its page and the slot's read (#1813); nil for anything else.
    var slot: AbemaSlotGrant? = nil
}

/// What a saved account's fresh subscription profile gives one broadcast
/// slot's preparation (Android's account step for a slot, #1813): its
/// Premium and Chase receipts and source mode, and what the core's read of
/// the slot is given. In memory only while the feed plays.
struct AbemaSlotGrant: Sendable, Equatable, Redacted {
    let channelId: String
    let slotId: String
    let authority: AbemaSlotAuthority
    let account: AbemaBootstrapSlotAccount
}

/// Whose an ABEMA feed plays as (Android's `AbemaAccountAccessIpc.Status`).
enum AbemaFeedAccount: Sendable, Equatable, Redacted {
    /// The instance has no saved account.
    case guest
    case account(AbemaFeedGrant)
}

/// Why a feed's account cannot be used. Nothing of the account is kept.
struct AbemaFeedAccountFailed: Error, Equatable {
    let failure: AbemaAccountFailure
}

/// The saved ABEMA accounts as one viewer plays with them (Android's
/// `AbemaAccountAccessOwner`, `AbemaAccountAccessService` and
/// `AbemaViewerStartup`, #1777): the startup reads the account on each route
/// before playback, and each feed validates it again before ABEMA's page is
/// given it. The rules are the core's. The grant goes only to ABEMA's own
/// account requests, over the instance's route, and to ABEMA's page.
public actor AbemaAccountAccess {
    private let records: RecordStore
    private let exchange: any AbemaAccountExchange
    private let clock: AccountClock
    private let log: @Sendable (String) -> Void
    /// Whether the saved account is a verified renewal of the one a feed
    /// holds (`AbemaRenewals.succeeds`).
    private let renewed: @Sendable (_ instance: String, _ saved: AbemaSavedAccount, _ held: AbemaSavedAccount) async -> Bool
    private let limits = abemaAccountLimits()
    /// The latest wall time each instance's account was found usable: a
    /// clock set back before it refuses the account.
    private var last: [String: Int64] = [:]
    /// A validation under way, which the instance's other feed joins.
    private var flights: [String: (account: AbemaSavedAccount, task: Task<Result<AbemaFeedGrant, AbemaFeedAccountFailed>, Never>)] =
        [:]

    init(
        records: RecordStore, exchange: any AbemaAccountExchange, clock: AccountClock,
        log: @escaping @Sendable (String) -> Void = AbemaAccountLog.write,
        renewed: @escaping @Sendable (String, AbemaSavedAccount, AbemaSavedAccount) async -> Bool = { _, _, _ in false }
    ) {
        self.records = records
        self.exchange = exchange
        self.clock = clock
        self.log = log
        self.renewed = renewed
    }

    // MARK: Before playback

    /// Whether the instance's account answers on the route it is tried on
    /// (Android's `prepareAbemaViewerStartup`): without an account, or with
    /// an expired one, the route is held without a read, as for a guest.
    public func startup(_ instance: String) async -> AttemptOutcome {
        let read = await read(instance)
        let began = clock.wallMs()
        switch abemaViewerStartupStart(saved: Self.saved(read), nowWallMs: began) {
        case .requiresMutation: return .requiresMutation
        case .failed(let failure): return Self.outcome(failure)
        case .check: break
        }
        guard case .some(.some(let account)) = read else { return Self.outcome(.storageFailed) }
        let deadline = clock.monotonicMs() + limits.checkMs
        // Android's `checkWorker`: a clock set back is refused, an expiry
        // needs renewal.
        func current() throws(AbemaFeedAccountFailed) {
            let now = clock.wallMs()
            if now < began || now < account.acceptedAtMs { throw AbemaFeedAccountFailed(failure: .refused) }
            if now >= account.expiresAtMs { throw AbemaFeedAccountFailed(failure: .expired) }
        }
        do throws(AbemaFeedAccountFailed) {
            try current()
            for check in abemaViewerChecks() {
                let step = try await self.check(check, instance, account, deadline)
                try current()
                if let failure = abemaAccountCheckFailure(check: step, inconclusiveTemporary: true) {
                    return .rejected(rejection: abemaViewerCheckRejection(failure: failure))
                }
            }
            // Another sign-in or Forget meanwhile.
            guard await self.read(instance) == account else { throw AbemaFeedAccountFailed(failure: .cancelled) }
            try current()
            return .admitted
        } catch { return Self.outcome(error.failure) }
    }

    private static func outcome(_ failure: AbemaAccountFailure) -> AttemptOutcome {
        // The account requests carry no transport evidence here.
        switch abemaViewerStartupFailure(failure: failure, transport: nil, routeRevoked: false) {
        case .requiresMutation: .requiresMutation
        case .rejected(let rejection): .rejected(rejection: rejection)
        }
    }

    // MARK: A feed

    /// The account a feed of the instance plays with, validated now: a guest
    /// without one. A failed account fails the feed; it never plays as a
    /// guest in its place. A validation already under way for the same
    /// account is joined.
    func acquire(_ instance: String) async throws(AbemaFeedAccountFailed) -> AbemaFeedAccount {
        let read = await read(instance)
        switch abemaPlaybackAccountStart(saved: Self.saved(read), nowWallMs: clock.wallMs(), lastWallMs: last[instance] ?? 0) {
        case .guest: return .guest
        case .failed(let failure): throw AbemaFeedAccountFailed(failure: failure)
        case .validate: break
        }
        guard case .some(.some(let account)) = read else { throw AbemaFeedAccountFailed(failure: .storageFailed) }
        let task: Task<Result<AbemaFeedGrant, AbemaFeedAccountFailed>, Never>
        if let flight = flights[instance], flight.account == account {
            task = flight.task
        } else {
            task = Task { await self.validate(instance, account) }
            flights[instance] = (account, task)
        }
        let result = await task.value
        if flights[instance]?.task == task { flights[instance] = nil }
        if Task.isCancelled { throw AbemaFeedAccountFailed(failure: .cancelled) }
        return .account(try result.get())
    }

    /// Whether a feed of the instance plays with its saved account, or fails
    /// with it, rather than as a guest: its page is prepared for the account
    /// before the account is validated (#1813).
    func usesAccount(_ instance: String) async -> Bool {
        let read = await read(instance)
        let start = abemaPlaybackAccountStart(saved: Self.saved(read), nowWallMs: clock.wallMs(), lastWallMs: last[instance] ?? 0)
        if case .guest = start { return false }
        return true
    }

    /// A broadcast slot's authority for a feed's validated account (#1813):
    /// the account's profile read again over the instance's route, as
    /// Android's `AbemaBorrowedSlotProfile` reads it before the slot's
    /// readiness `deadline`, and the core's reading of its subscriptions for
    /// `channel/slot`. A profile that is refused, inconclusive or no longer
    /// the saved account's fails the feed as not verified; it never plays as
    /// a guest.
    func slot(
        _ instance: String, _ grant: AbemaFeedGrant, channel: String, slot: String, deadline: Int64
    ) async throws(AbemaFeedAccountFailed) -> AbemaFeedGrant {
        let account = grant.account
        let beganWall = clock.wallMs()
        let beganElapsed = clock.monotonicMs()
        guard let url = abemaRequestUrl(request: .profile(userId: account.userId)) else {
            throw AbemaFeedAccountFailed(failure: .refused)
        }
        let remaining = min(limits.requestMs, deadline - beganElapsed)
        guard remaining > 0 else { throw AbemaFeedAccountFailed(failure: .timeLimitReached) }
        let reply: AbemaAccountReply
        do { reply = try await exchange.get(instance, url: url, bearer: account.bearer, timeoutMs: remaining) } catch {
            if Task.isCancelled { throw AbemaFeedAccountFailed(failure: .cancelled) }
            throw AbemaFeedAccountFailed(failure: clock.monotonicMs() >= deadline ? .timeLimitReached : .temporary)
        }
        log(AbemaAccountLog.request(.profile, http: reply.status))
        if Task.isCancelled { throw AbemaFeedAccountFailed(failure: .cancelled) }
        // Forget, another sign-in or the expiry meanwhile.
        guard await held(instance, grant) else { throw AbemaFeedAccountFailed(failure: .notVerified) }
        if clock.monotonicMs() >= deadline { throw AbemaFeedAccountFailed(failure: .timeLimitReached) }
        var profile: AbemaSubscriptionProfile?
        var chaseIds: [String] = []
        if case .read = abemaProfileAnswer(status: reply.status), let body = reply.body {
            let now = clock.wallMs()
            profile = abemaSubscriptionProfile(body: body, expectedUserId: account.userId, nowMs: now)
            chaseIds = revealAbemaSubscriptionChaseIds(body: body, expectedUserId: account.userId, nowMs: now)
        }
        // Android's picker plays a slot continuously: on air, its channel.
        let run = AbemaSlotReceiptRun(
            run: 1, beganWall: beganWall, beganElapsed: beganElapsed, readinessDeadline: deadline, playbackDeadline: .max)
        switch abemaSlotAccountStart(
            profile: profile, chaseIds: chaseIds, run: run, continuous: true, wall: clock.wallMs(), elapsed: clock.monotonicMs())
        {
        case .failed(let failure): throw AbemaFeedAccountFailed(failure: failure)
        case .granted(let authority, let read):
            var granted = grant
            granted.slot = AbemaSlotGrant(channelId: channel, slotId: slot, authority: authority, account: read)
            return granted
        }
    }

    /// Whether the account a feed plays with still allows it: it is still
    /// the saved one, accepted no later than now and not expired (Android's
    /// account monitor). Forget, another sign-in or the expiry end it.
    func held(_ instance: String, _ grant: AbemaFeedGrant) async -> Bool {
        // A renewal's same-account successor keeps the feed, as Android's
        // lease follows it.
        guard case .some(.some(let saved)) = await read(instance) else { return false }
        if saved != grant.account, !(await renewed(instance, saved, grant.account)) { return false }
        let now = clock.wallMs()
        guard
            abemaAccountWallUsable(
                acceptedWallMs: saved.acceptedAtMs, expiresWallMs: saved.expiresAtMs, lastWallMs: last[instance] ?? 0,
                nowWallMs: now)
        else { return false }
        last[instance] = now
        return true
    }

    /// Its profile, then its email registration, as the account section
    /// checks a saved account; then the bearer's device.
    private func validate(_ instance: String, _ account: AbemaSavedAccount) async -> Result<AbemaFeedGrant, AbemaFeedAccountFailed> {
        let deadline = clock.monotonicMs() + limits.checkMs
        do throws(AbemaFeedAccountFailed) {
            func current() throws(AbemaFeedAccountFailed) -> Int64 {
                let now = clock.wallMs()
                guard
                    abemaAccountWallUsable(
                        acceptedWallMs: account.acceptedAtMs, expiresWallMs: account.expiresAtMs, lastWallMs: last[instance] ?? 0,
                        nowWallMs: now)
                else { throw AbemaFeedAccountFailed(failure: .expired) }
                return now
            }
            for check in abemaViewerChecks() {
                let step = try await self.check(check, instance, account, deadline)
                _ = try current()
                if let failure = abemaAccountCheckFailure(check: step, inconclusiveTemporary: true) {
                    throw AbemaFeedAccountFailed(failure: failure)
                }
            }
            // Another sign-in or Forget meanwhile.
            guard await read(instance) == account else { throw AbemaFeedAccountFailed(failure: .cancelled) }
            if clock.monotonicMs() >= deadline { throw AbemaFeedAccountFailed(failure: .timeLimitReached) }
            let now = try current()
            guard
                let device = try? abemaBearerDeviceId(
                    bearer: account.bearer, userId: account.userId, expiresAtMs: account.expiresAtMs, nowMs: now)
            else { throw AbemaFeedAccountFailed(failure: .refused) }
            last[instance] = now
            return .success(AbemaFeedGrant(account: account, deviceId: device))
        } catch { return .failure(error) }
    }

    /// One of the account's reads over the instance's route, within
    /// `deadline`.
    private func check(
        _ check: AbemaViewerCheck, _ instance: String, _ account: AbemaSavedAccount, _ deadline: Int64
    ) async throws(AbemaFeedAccountFailed) -> AbemaAccountCheck {
        let phase: AbemaAccountLog.Phase = check == .profile ? .profile : .email
        let request: AbemaRequest = check == .profile ? .profile(userId: account.userId) : .email(userId: account.userId)
        guard let url = abemaRequestUrl(request: request) else { throw AbemaFeedAccountFailed(failure: .refused) }
        let remaining = min(limits.requestMs, deadline - clock.monotonicMs())
        guard remaining > 0 else { throw AbemaFeedAccountFailed(failure: .timeLimitReached) }
        let reply: AbemaAccountReply
        do { reply = try await exchange.get(instance, url: url, bearer: account.bearer, timeoutMs: remaining) } catch {
            if Task.isCancelled { throw AbemaFeedAccountFailed(failure: .cancelled) }
            throw AbemaFeedAccountFailed(failure: clock.monotonicMs() >= deadline ? .timeLimitReached : .temporary)
        }
        log(AbemaAccountLog.request(phase, http: reply.status))
        switch check {
        case .profile:
            let profile: AbemaAccountProfile
            switch abemaProfileAnswer(status: reply.status) {
            case .read:
                guard let body = reply.body, let named = try? abemaProfileUserId(body: body) else {
                    throw AbemaFeedAccountFailed(failure: .refused)
                }
                profile = .identity(userId: named)
            case .rejected: profile = .rejected
            case .inconclusive: profile = .inconclusive
            }
            return abemaAccountProfileCheck(profile: profile, userId: account.userId, guestId: nil)
        case .emailRegistration:
            guard let registration = try? abemaEmailRegistration(status: reply.status, body: reply.status == 200 ? reply.body : nil)
            else { throw AbemaFeedAccountFailed(failure: .refused) }
            return abemaAccountEmailCheck(registration: registration)
        }
    }

    /// Whether the instance's saved grant has passed its expiry (Android's
    /// `savedGrantExpired`): an account access may then wait for its renewal.
    func savedExpired(_ instance: String) async -> Bool {
        guard case .some(.some(let account)) = await read(instance) else { return false }
        return clock.wallMs() >= account.expiresAtMs
    }

    // MARK: The saved account

    /// The instance's saved account: nil when it cannot be read.
    private func read(_ instance: String) async -> AbemaSavedAccount?? {
        do { return .some(try await AbemaGrantStore(instance: instance, records: records).read()) } catch { return .none }
    }

    /// As the core reads it: its times, and whether its bearer gives them.
    private static func saved(_ read: AbemaSavedAccount??) -> AbemaSavedAccountRead {
        guard let read else { return .unreadable }
        guard let account = read else { return .missing }
        let consistent =
            (try? abemaBearerExpiryMs(bearer: account.bearer, userId: account.userId, nowMs: account.acceptedAtMs))
            == account.expiresAtMs
        return .saved(grant: account.times, consistent: consistent)
    }
}
