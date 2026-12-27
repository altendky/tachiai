import Foundation
import Observation
import TachiaiCore

/// The Twitch account section of a provider's page (Android's
/// `TwitchCatalogConnectionController`): the saved account's status, and
/// Connect, Validate, Forget and Cancel.
@MainActor
@Observable
public final class TwitchAccountModel {
    /// The account may be used now: its record and route are, and the app is
    /// on screen.
    private var ready = false
    public private(set) var saved = false
    private var canForget = false
    private var accountStatus = TwitchAccountStatus.reading
    private var operation: TwitchAccountOperation?
    /// The last sign-in's progress.
    private var progress: TwitchSignInProgress?
    private var code: TwitchActivation?
    /// What the last operation left to say.
    public private(set) var message: String?

    /// Called when an operation ended, also one the user cancelled.
    @ObservationIgnored var finished: (() -> Void)?
    @ObservationIgnored var log: (String) -> Void = TwitchAccountLog.write

    @ObservationIgnored private let instance: String
    @ObservationIgnored private let accounts: TwitchAccounts
    @ObservationIgnored private let failures: Failures
    /// Cancel, Forget and closing the page end what began before them.
    @ObservationIgnored private var revision = 0
    @ObservationIgnored private var running: Task<Void, Never>?
    @ObservationIgnored private var clearing: Task<Void, Never>?
    @ObservationIgnored private var foreground = false
    @ObservationIgnored private var routeUsable = true

    init(instance: String, accounts: TwitchAccounts, failures: Failures = .none) {
        self.failures = failures
        self.instance = instance
        self.accounts = accounts
    }

    // MARK: What the section shows

    public var status: String { twitchAccountStatusText(status: accountStatus).render() }

    public var controls: TwitchAccountControls {
        twitchAccountControls(ready: ready, saved: saved, canForget: canForget, operation: operation)
    }

    /// The code and link, while a Connect still needs them.
    public var activation: TwitchActivation? {
        operation == .connect && twitchSignInShowsActivation(progress: progress) ? code : nil
    }

    public var progressLine: String? { progress.map { twitchSignInProgressText(progress: $0).render() } }

    var busy: Bool { operation != nil }
    var forgetting: Bool { operation == .forget }
    /// A Forget did not clear the account, and has to be repeated.
    var unconfirmed: Bool { accountStatus == .notCleared }

    // MARK: The page

    /// The page opened, or the app returned to it: the account is checked
    /// again, except during a sign-in, which goes on.
    public func enter() { enter(checked: false) }

    /// `checked` when Twitch has just validated the account.
    func enter(checked: Bool) {
        foreground = true
        guard operation != .connect, operation != .forget else {
            ready = operation == .connect
            return
        }
        check(again: !checked)
    }

    /// Shows the saved account again without checking it.
    func showSaved() { start(.read) { _, _, _ in } }

    /// Begins anew, as when the page opens: its status is read again and what
    /// the last operation left to say is gone.
    func reset() {
        cancelOperation()
        foreground = false
        ready = false
        saved = false
        canForget = false
        accountStatus = .reading
        progress = nil
        message = nil
    }

    /// The app left the screen.
    public func leave() {
        foreground = false
        ready = false
        if operation == .validate || operation == .read { cancelOperation() }
    }

    /// The page closed. An accepted Forget goes on.
    public func close() {
        foreground = false
        if operation != .forget { cancelOperation() }
    }

    // MARK: Actions

    public func connect() {
        guard controls.connect else { return }
        progress = nil
        start(.connect) { model, account, token in
            let end = await account.connect { [weak model] update in
                guard let model, model.revision == token else { return }
                switch update {
                case .progress(let progress): model.progress = progress
                case .activation(let activation): model.code = activation
                }
            }
            let outcome = if case .accepted(let outcome) = end { outcome } else { await account.summary() }
            guard model.revision == token else { return }
            model.summary(outcome, token)
            switch end {
            case .accepted: break
            case .failed(let failure):
                model.log(TwitchAccountLog.signInFailed(failure))
                if case .auth(let failure) = failure {
                    await model.report(failure, account)
                } else {
                    model.failures.report(.catalogAuthRequest)
                }
                model.progress = .failed(failure: failure)
                model.message = twitchSignInFailureText(failure: failure).render()
            case .cancelled:
                model.progress = .cancelled
                model.message = twitchAccountNoticeText(notice: .connectionCancelled).render()
            case .notSaved:
                model.failures.report(.catalogAuthStorage)
                model.message = twitchAccountNoticeText(notice: .actionFailed).render()
            }
        }
    }

    public func validate() {
        guard controls.validate else { return }
        check()
    }

    /// Returns whether the page checks the account again afterwards.
    @discardableResult
    public func cancel() -> Bool {
        guard controls.cancel, let cancelled = operation else { return false }
        cancelOperation()
        progress = .cancelled
        return twitchAccountChecksAfterCancel(operation: cancelled)
    }

    public func forget() {
        guard controls.forget else { return }
        cancelOperation()
        operation = .forget
        ready = false
        message = nil
        clearing = Task {
            let account = await accounts.account(instance)
            let (cleared, confirmed) = await account.forget()
            operation = nil
            ready = cleared && routeUsable && foreground
            saved = !cleared
            canForget = !cleared
            if !cleared { failures.report(.catalogAuthStorage) }
            accountStatus = cleared ? twitchAccountStatus(routeUsable: routeUsable, state: .missing) : .notCleared
            message = twitchForgetNoticeText(notice: twitchForgetNotice(cleared: cleared, revocationConfirmed: confirmed)).render()
            finished?()
        }
    }

    /// The phone has no browser that opened the activation.
    public func browserUnavailable() {
        if activation != nil { progress = .browserUnavailable }
    }

    /// Waits for an accepted Forget.
    func settled() async { await clearing?.value }

    // MARK: Operations

    private func check(again: Bool = true) {
        start(.validate) { model, account, token in
            let outcome = again ? await account.validate() : await account.current()
            model.summary(outcome, token)
            guard model.revision == token else { return }
            switch outcome.state {
            case .connected, .missing, .paused, .superseded, .storageFailure: break
            default:
                guard let failure = outcome.failure else { return model.failures.report(.catalogAuthRequest) }
                await model.report(failure, account)
            }
        }
    }

    /// A request for the account failed, or Twitch refused it.
    private func report(_ failure: TwitchAuthFailure, _ account: TwitchAccount) async {
        if failure == .network {
            failures.report(.catalogAuthRequest, twitch: await account.transport)
        } else {
            failures.report(.catalogAuthRequest, failureJournalTwitchAuthCategory(failure: failure))
        }
    }

    private func start(
        _ kind: TwitchAccountOperation,
        _ work: @escaping @MainActor (TwitchAccountModel, TwitchAccount, Int) async -> Void
    ) {
        guard foreground, operation == nil else { return }
        revision += 1
        let token = revision
        operation = kind
        code = nil
        message = nil
        running = Task {
            let account = await accounts.account(instance)
            // A Forget accepted by a page since closed comes first. A check
            // still under way does not: Forget can be chosen meanwhile.
            await account.forgotten()
            let usable = await accounts.usable(instance)
            let clearing = await account.clearing()
            let stored = await account.summary()
            guard revision == token else { return }
            routeUsable = usable
            if clearing {
                ready = false
                canForget = true
                accountStatus = .notCleared
            } else {
                summary(stored, token)
                if usable { await work(self, account, token) }
            }
            guard revision == token else { return }
            operation = nil
            code = nil
            finished?()
        }
    }

    private func summary(_ outcome: TwitchSessionOutcome, _ token: Int) {
        guard revision == token else { return }
        log(TwitchAccountLog.account(outcome))
        if outcome.state == .storageFailure { failures.report(.catalogAuthStorage) }
        ready = routeUsable && foreground && outcome.state != .storageFailure
        saved = outcome.state != .missing
        canForget = saved
        accountStatus = twitchAccountStatus(routeUsable: routeUsable, state: outcome.state)
        message = twitchAccountShowsFailure(state: outcome.state)
            ? outcome.failure.map { twitchAuthFailureText(failure: $0).render() } : nil
    }

    private func cancelOperation() {
        revision += 1
        running?.cancel()
        running = nil
        operation = nil
        code = nil
    }
}
