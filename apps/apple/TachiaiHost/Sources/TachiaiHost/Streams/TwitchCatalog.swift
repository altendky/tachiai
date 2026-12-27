import Foundation
import TachiaiCore

/// What one Twitch account's catalog answers: a link's or configured stream's
/// metadata, and which channels are live (Android's `TwitchProviderCatalog`
/// and `TwitchLocalVideoImportCatalog`). `TwitchListings` lists its streams.
struct TwitchCatalog: Sendable {
    /// Requests with a token as long as its hourly validation holds.
    private struct Access: TwitchAccess {
        let accounts: TwitchAccounts

        func token(for instance: String, refused: TwitchToken?) async throws(TwitchAccessRefusal) -> TwitchToken {
            try await accounts.token(for: instance, refused: refused, playback: false)
        }

        func connected(_ instance: String) async -> Bool { await accounts.connected(instance) }
    }

    let instance: String
    let accounts: TwitchAccounts
    /// Off after a cancelled check: what the account allows then comes from
    /// the saved account alone, and nothing is available, as on Android.
    private let checksAccount: Bool
    let helix: TwitchHelix
    let wallMs: @Sendable () -> Int64
    private let failures: Failures

    init(
        instance: String, accounts: TwitchAccounts, exchange: any TwitchExchange, checksAccount: Bool = true,
        failures: Failures = .none, wallMs: @escaping @Sendable () -> Int64 = AccountClock.device.wallMs
    ) {
        self.failures = failures
        self.instance = instance
        self.accounts = accounts
        self.checksAccount = checksAccount
        self.wallMs = wallMs
        helix = TwitchHelix(access: Access(accounts: accounts), exchange: exchange, wallMs: wallMs)
    }

    /// What the account allows now.
    func access() async -> CatalogAccess {
        guard await accounts.usable(instance) else { return .notVerified }
        let account = await accounts.account(instance)
        let outcome = checksAccount ? await account.current() : await account.summary()
        if checksAccount, outcome.state == .connected { return .available }
        return twitchCatalogAccess(state: outcome.state, failure: outcome.failure)
    }

    /// The entry an exact link names. Without a connected account only a
    /// video's link gives one, since its address carries the video's identity.
    func lookup(_ link: String, connected: Bool) async throws(CatalogRefusal) -> FindStreamsEntry {
        guard let input = try? parseTwitchInput(input: link) else { throw CatalogRefusal(failure: .invalidInput) }
        guard connected else {
            guard case .videoId(let id) = input else { throw CatalogRefusal(failure: .invalidInput) }
            return Self.video(id, title: twitchUncheckedVideoTitle(id: id), availability: .unknown)
        }
        let found: FindStreamsEntry? = switch input {
        case .videoId(let id): try await video(id)
        case .broadcasterId(let id): try await broadcaster(.usersById(ids: [id]), .id(id: id))
        case .login(let login): try await broadcaster(.userByLogin(login: login), .login(login: login))
        }
        guard let found else { throw CatalogRefusal(failure: .notFound) }
        return found
    }

    /// A configured stream's metadata again; one Twitch no longer returns is
    /// unavailable, under Tachiai's own title.
    func refresh(_ key: CatalogResourceKey) async throws(CatalogRefusal) -> RefreshedEntry {
        let found: FindStreamsEntry?
        let isVideo: Bool
        switch pickerPlayback(resource: key) {
        case .twitchVideo:
            isVideo = true
            found = try await video(key.identity)
        case .twitchBroadcaster:
            isVideo = false
            found = try await broadcaster(.usersById(ids: [key.identity]), .id(id: key.identity))
        default: throw CatalogRefusal(failure: .unsupported)
        }
        // Twitch's answer states every field.
        let entry =
            found
            ?? FindStreamsEntry(
                key: key, title: twitchUnavailableTitle(video: isVideo, identity: key.identity), availability: .unavailable,
                scheduledStartMs: nil, durationSeconds: nil, broadcastTimes: nil)
        return RefreshedEntry(entry: entry, unread: [])
    }

    /// Which of at most 100 broadcasters are live.
    func live(_ ids: [String]) async throws(CatalogRefusal) -> [String] {
        var state: TwitchLiveIdsState?
        var after: String?
        while true {
            let page = try await read(.streams(userIds: ids, after: after), twitchHelixStreams)
            switch twitchLiveIdsStep(ids: ids, state: state, page: page) {
            case .done(let found): return found
            case .refused: throw CatalogRefusal(failure: .temporary)
            case .next(let next, let cursor): (state, after) = (next, cursor)
            }
        }
    }

    /// The broadcaster a login names now; nil when it names none.
    func broadcasterId(login: String) async throws(CatalogRefusal) -> String? {
        try await user(.userByLogin(login: login), .login(login: login))?.id
    }

    // MARK: Entries

    private func video(_ id: String) async throws(CatalogRefusal) -> FindStreamsEntry? {
        switch twitchHelixExactVideo(page: try await read(.video(id: id), twitchHelixVideos), id: id) {
        case .found(let video):
            return Self.video(video.id, title: video.title, availability: .available, seconds: video.durationSeconds)
        case .missing: return nil
        case .refused: throw CatalogRefusal(failure: .temporary)
        }
    }

    static func video(
        _ id: String, title: String, availability: StreamAvailability, seconds: Int64? = nil
    ) -> FindStreamsEntry {
        FindStreamsEntry(
            key: CatalogResourceKey(provider: "twitch", kind: "video", identity: id, intent: "VIDEO"), title: title,
            availability: availability, scheduledStartMs: nil, durationSeconds: seconds, broadcastTimes: nil)
    }

    static func channel(_ user: TwitchHelixBroadcaster, _ availability: StreamAvailability, startMs: Int64? = nil) -> FindStreamsEntry {
        FindStreamsEntry(
            key: CatalogResourceKey(provider: "twitch", kind: "broadcaster", identity: user.id, intent: "CHANNEL"),
            title: user.name, availability: availability, scheduledStartMs: startMs, durationSeconds: nil,
            broadcastTimes: nil)
    }

    private func broadcaster(
        _ query: TwitchHelixQuery, _ key: TwitchHelixUserKey
    ) async throws(CatalogRefusal) -> FindStreamsEntry? {
        guard let user = try await user(query, key) else { return nil }
        let live = try await live([user.id]).contains(user.id)
        let now = wallMs()
        let start = try await read(.schedule(broadcasterId: user.id, startEpochMs: now)) { status, body in
            try twitchHelixScheduleStart(status: status, body: body, broadcasterId: user.id, nowEpochMs: now)
        }
        return Self.channel(user, live ? .live : .offline, startMs: start)
    }

    private func user(
        _ query: TwitchHelixQuery, _ key: TwitchHelixUserKey
    ) async throws(CatalogRefusal) -> TwitchHelixBroadcaster? {
        switch twitchHelixExactUser(page: try await read(query, twitchHelixUsers), key: key) {
        case .found(let user): return user
        case .missing: return nil
        case .refused: throw CatalogRefusal(failure: .temporary)
        }
    }

    func read<Page>(
        _ query: TwitchHelixQuery, _ parse: @Sendable (Int32, String) throws -> Page
    ) async throws(CatalogRefusal) -> Page {
        do {
            return try await helix.read(query, instance: instance, parse)
        } catch {
            let stopped = Task.isCancelled
            switch error {
            case .cancelled: throw CatalogRefusal(failure: .temporary)
            case .unanswered(let transport):
                if !stopped { failures.report(.catalogLoad, twitch: transport) }
                throw CatalogRefusal(failure: .temporary)
            case .unreadable:
                if !stopped { failures.report(.catalogLoad, failureJournalTwitchHelixCategory(failure: .invalidResponse)) }
                throw CatalogRefusal(failure: .temporary)
            // An answer Twitch refused the read with is no failure of it.
            case .failed(let failure, let retryAtMs): throw CatalogRefusal(failure: failure, retryAtMs: retryAtMs)
            case .access(let access):
                if !stopped, access.step == .networkFailed { failures.report(.catalogLoad, twitch: access.transport) }
                throw await accountRefusal()
            }
        }
    }

    /// Why the account gave no token.
    func accountRefusal() async -> CatalogRefusal {
        CatalogRefusal(failure: twitchCatalogAccountFailure(state: await accounts.account(instance).outcome.state))
    }
}
