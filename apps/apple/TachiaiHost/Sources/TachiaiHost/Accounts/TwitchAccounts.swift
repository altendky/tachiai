import Foundation
import TachiaiCore

/// Whose account a listing is read with.
struct TwitchHolder: Sendable, Redacted {
    let userId: String
    /// The saved record the token came from: a later one is another.
    let generation: String
    let token: TwitchToken
}

/// The app's Twitch accounts, one for each provider instance: playback and
/// the Providers pages share them, so their requests take turns.
public actor TwitchAccounts: TwitchAccess {
    private let records: RecordStore
    /// Each instance's own, since each has a route of its own.
    private let exchange: @Sendable (String) -> any TwitchOAuthExchange
    private let clock: AccountClock
    private let background: BackgroundTime
    private var accounts: [String: TwitchAccount] = [:]
    private var foreground = false

    init(records: RecordStore, exchange: any TwitchOAuthExchange, clock: AccountClock, background: BackgroundTime = .none) {
        self.init(records: records, exchange: { _ in exchange }, clock: clock, background: background)
    }

    init(
        records: RecordStore, exchange: @escaping @Sendable (String) -> any TwitchOAuthExchange, clock: AccountClock,
        background: BackgroundTime = .none
    ) {
        self.records = records
        self.exchange = exchange
        self.clock = clock
        self.background = background
    }

    func account(_ instance: String) -> TwitchAccount {
        if let account = accounts[instance] { return account }
        let account = TwitchAccount(
            grants: TwitchGrantStore(instance: instance, records: records, wallMs: clock.wallMs), exchange: exchange(instance),
            clock: clock, background: background, foreground: foreground)
        accounts[instance] = account
        return account
    }

    /// Whether the app is on screen. Away, no account is checked, and only a
    /// refresh that has begun goes on.
    public func setForeground(_ value: Bool) async {
        foreground = value
        for account in accounts.values {
            // The app may have left or returned again meanwhile.
            guard foreground == value else { return }
            await account.setForeground(value)
        }
    }

    /// Waits for the refreshes that have begun: one that is cut off costs its
    /// account.
    public func refreshed() async {
        for account in accounts.values { await account.refreshed() }
    }

    /// Only an instance with a route connects. Its exchange decides which of
    /// them a request uses, and sends none without it.
    func usable(_ instance: String) async -> Bool {
        guard let registry = try? await records.providers() else { return false }
        guard let saved = registry.instances.first(where: { $0.id == instance }) else { return false }
        return saved.service == .twitch && !saved.routes.isEmpty
    }

    public func token(for instance: String, refused: TwitchToken?) async throws(TwitchAccessRefusal) -> TwitchToken {
        try await token(for: instance, refused: refused, playback: true)
    }

    func token(
        for instance: String, refused: TwitchToken?, playback: Bool
    ) async throws(TwitchAccessRefusal) -> TwitchToken {
        guard await usable(instance) else { throw TwitchAccessRefusal(.loginUnavailable) }
        return try await account(instance).token(refused: refused, playback: playback)
    }

    /// The connected user, for the lists only they can read.
    func holder(_ instance: String) async throws(TwitchAccessRefusal) -> TwitchHolder {
        let token = try await token(for: instance, refused: nil, playback: false)
        let grants = TwitchGrantStore(instance: instance, records: records, wallMs: clock.wallMs)
        // Another record may have replaced the token's meanwhile.
        guard case .pair(let pair)? = try? await grants.read(), pair.access == token else {
            throw TwitchAccessRefusal(.loginUnavailable)
        }
        return TwitchHolder(userId: pair.userId, generation: pair.generation, token: token)
    }

    /// Whether an instance can be used on the route it has now, before its
    /// feeds play there.
    public func startup(_ instance: String) async -> AttemptOutcome { await account(instance).startup() }

    public func connected(_ instance: String) async -> Bool {
        await account(instance).connected()
    }
}
