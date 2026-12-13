import Foundation
import TachiaiCore

/// A saved Twitch account's pair of tokens.
struct TwitchPair: Sendable, Redacted {
    /// The record it was read from: any other record replaced it.
    let generation: String
    let userId: String
    let savedAtMs: Int64
    /// Twitch's stated expiry; nil when it stated none.
    let expiresAtMs: Int64?
    let access: TwitchToken
    let refresh: TwitchToken
}

/// What the stored record holds.
enum TwitchStored: Sendable, Redacted {
    /// No account, or a forgotten one.
    case missing
    /// A refresh or reconnect marker, without a usable pair.
    case marker(generation: String)
    case pair(TwitchPair)
}

/// Why the account's record could not be used. It says nothing about the
/// content.
enum TwitchGrantStoreError: Error, Equatable {
    /// It could not be read or written, or is not a record of this version.
    /// It is left as it is.
    case storage
    /// It belongs to another client.
    case clientMismatch
    /// The pair's own rules refuse it, such as its expiry.
    case refused(TwitchAuthFailure)
}

/// One provider instance's Twitch account: the shared model's grant in its
/// encrypted record. Every change is one of the model's transitions, made from
/// the record just read with nothing between, and only of the record the
/// caller names. Reads and writes never replace a record they cannot read;
/// only Connect and Forget do (Android's `TwitchCatalogGrantStore`).
struct TwitchGrantStore: Sendable {
    let instance: String
    let records: RecordStore
    let wallMs: @Sendable () -> Int64

    private var record: Record { .twitchGrant(instance) }

    func read() async throws(TwitchGrantStoreError) -> TwitchStored {
        // A Forget that did not finish may only be repeated.
        guard await !records.clearing(record) else { throw .storage }
        guard let grant = try await stored() else { return .missing }
        return try Self.contents(grant)
    }

    /// A Forget's write failed, or the app ended before it was made.
    func clearing() async -> Bool { await records.clearing(record) }

    // MARK: Connect and Forget

    /// Forget: a cleared record, which keeps the access token for revocation.
    /// Until it is written the account cannot be used, also after a restart.
    func forget() async throws(TwitchGrantStoreError) {
        let generation = Self.generation()
        do { try await records.setClearing(record, true) } catch { throw .storage }
        _ = try await replace(
            { try twitchGrantForget(grant: $0, generation: generation) },
            else: { [instance] in try twitchGrantCleared(instance: instance, generation: generation) })
        do { try await records.setClearing(record, false) } catch { throw .storage }
    }

    /// Connect: an accepted sign-in's pair in place of the record, in one
    /// write, so a sign-in that ends before it changes nothing. It keeps the
    /// record's access token for revocation. Nil, with nothing written, when
    /// the sign-in is no longer `wanted` at that write.
    func saveConnection(
        token: TwitchTokenGrant, userId: String, lifetimeMs: Int64?, savedAtMs: Int64, expiresAtMs: Int64?,
        wanted: @escaping @Sendable () -> Bool
    ) async throws(TwitchGrantStoreError) -> TwitchPair? {
        guard await !records.clearing(record) else { throw .storage }
        let now = wallMs()
        guard now >= savedAtMs, expiresAtMs.map({ now < $0 }) ?? true else { throw .refused(.expired) }
        let generation = Self.generation()
        let saved = try await replace(
            { try twitchGrantReconnecting(grant: $0, generation: generation) },
            else: { [instance] in try twitchGrantConnecting(instance: instance, generation: generation) },
            then: { marker in
                try twitchGrantCompleteConnection(
                    grant: marker, token: token,
                    // As on Android, no login is kept.
                    validation: TwitchValidation(userId: userId, login: nil, expiresInMs: lifetimeMs),
                    savedAtMs: savedAtMs, providerExpiresAtMs: expiresAtMs)
            },
            wanted: wanted)
        guard let saved else { return nil }
        guard case .pair(let pair) = try Self.contents(saved) else { throw .storage }
        return pair
    }

    // MARK: Checks

    /// The pair with a sooner expiry; nil when another record replaced it.
    func saveExpiry(_ pair: TwitchPair, _ expiresAtMs: Int64) async throws(TwitchGrantStoreError) -> TwitchPair? {
        let now = wallMs()
        guard now < expiresAtMs else { throw .refused(.expired) }
        return try await self.pair(from: pair.generation) {
            try twitchGrantTighten(grant: $0, expiresAtMs: expiresAtMs, nowMs: now)
        }
    }

    /// The pair's refresh marker, which must be stored before its refresh
    /// token is sent. False when another record replaced the pair.
    func saveRefreshMarker(_ pair: TwitchPair) async throws(TwitchGrantStoreError) -> Bool {
        try await change(pair.generation) { try twitchGrantBeginRefresh(grant: $0) } != nil
    }

    /// The refreshed pair in place of its marker; nil when another record
    /// replaced that.
    func saveRefreshed(
        _ marker: TwitchPair, token: TwitchTokenGrant, lifetimeMs: Int64?, savedAtMs: Int64, expiresAtMs: Int64?
    ) async throws(TwitchGrantStoreError) -> TwitchPair? {
        let now = wallMs()
        guard now >= savedAtMs, expiresAtMs.map({ now < $0 }) ?? true else { throw .refused(.expired) }
        let generation = Self.generation()
        return try await pair(from: marker.generation) { grant in
            try twitchGrantCompleteRefresh(
                grant: grant, token: token,
                validation: TwitchValidation(userId: marker.userId, login: nil, expiresInMs: lifetimeMs),
                generation: generation, savedAtMs: savedAtMs, providerExpiresAtMs: expiresAtMs)
        }
    }

    /// A reconnect marker in place of the pair, unless another record
    /// replaced it.
    func requireReconnect(_ pair: TwitchPair) async throws(TwitchGrantStoreError) -> Bool {
        let generation = Self.generation()
        return try await change(pair.generation) { try twitchGrantReconnecting(grant: $0, generation: generation) } != nil
    }

    // MARK: Revocation

    /// The access token a replaced record left to be revoked.
    func retiringToken() async throws(TwitchGrantStoreError) -> TwitchToken? {
        guard let grant = try await stored() else { return nil }
        return revealTwitchRetiringAccessToken(grant: grant).map(TwitchToken.init)
    }

    /// Drops that token once its revocation was asked for, unless another has
    /// replaced it meanwhile.
    func dropRetiring(_ token: TwitchToken) async throws(TwitchGrantStoreError) {
        try await update { [instance] content in
            guard let grant = try Self.grant(content.get(), instance: instance) else { return (nil, ()) }
            guard twitchGrantInfo(grant: grant).retiringAccessToken else { return (nil, ()) }
            return (try twitchGrantToStorageBytes(grant: twitchGrantRetiredToken(grant: grant, token: token.reveal())), ())
        }
    }

    // MARK: The record

    private func stored() async throws(TwitchGrantStoreError) -> TwitchGrantRecord? {
        do { return try Self.grant(try await records.read(record), instance: instance) } catch { throw .storage }
    }

    private static func grant(_ content: Data?, instance: String) throws -> TwitchGrantRecord? {
        try content.map { try twitchGrantFromStorageBytes(bytes: $0, instance: instance) }
    }

    private static func contents(_ grant: TwitchGrantRecord) throws(TwitchGrantStoreError) -> TwitchStored {
        let info = twitchGrantInfo(grant: grant)
        guard !info.clientMismatch else { throw .clientMismatch }
        guard let generation = info.generation else { throw .storage }
        switch info.state {
        case .cleared: return .missing
        case .refreshing, .reconnect: return .marker(generation: generation)
        case .ready:
            guard let userId = info.userId, let savedAtMs = info.savedAtMs,
                let access = revealTwitchAccessToken(grant: grant), let refresh = revealTwitchRefreshToken(grant: grant)
            else { throw .storage }
            return .pair(
                TwitchPair(
                    generation: generation, userId: userId, savedAtMs: savedAtMs, expiresAtMs: info.providerExpiresAtMs,
                    access: TwitchToken(access), refresh: TwitchToken(refresh)))
        // A newer version's state is kept, and not usable here.
        case .unsupported, nil: throw .storage
        }
    }

    /// Makes `transition` from the record `generation` names; nil when another
    /// record has replaced it.
    private func change(
        _ generation: String, _ transition: @escaping @Sendable (TwitchGrantRecord) throws -> TwitchGrantRecord
    ) async throws(TwitchGrantStoreError) -> TwitchGrantRecord? {
        guard await !records.clearing(record) else { throw .storage }
        return try await update { [instance] content in
            guard let grant = try Self.grant(content.get(), instance: instance),
                twitchGrantInfo(grant: grant).generation == generation
            else { return (nil, nil) }
            let changed = try transition(grant)
            return (try twitchGrantToStorageBytes(grant: changed), changed)
        }
    }

    private func pair(
        from generation: String, _ transition: @escaping @Sendable (TwitchGrantRecord) throws -> TwitchGrantRecord
    ) async throws(TwitchGrantStoreError) -> TwitchPair? {
        guard let changed = try await change(generation, transition) else { return nil }
        guard case .pair(let pair) = try Self.contents(changed) else { throw .storage }
        return pair
    }

    /// The user's Connect or Forget replaces any record; one that cannot be
    /// read, or that the model refuses, by a new one. Nil, with nothing
    /// written, when it is no longer `wanted`.
    private func replace(
        _ transition: @escaping @Sendable (TwitchGrantRecord) throws -> TwitchGrantRecord,
        else fresh: @escaping @Sendable () throws -> TwitchGrantRecord,
        then complete: @escaping @Sendable (TwitchGrantRecord) throws -> TwitchGrantRecord = { $0 },
        wanted: @escaping @Sendable () -> Bool = { true }
    ) async throws(TwitchGrantStoreError) -> TwitchGrantRecord? {
        try await update(replacing: true) { [instance] content in
            guard wanted() else { return (nil, nil) }
            let previous = try? Self.grant(content.get(), instance: instance)
            let next = try complete(previous.flatMap { try? transition($0) } ?? fresh())
            return (try twitchGrantToStorageBytes(grant: next), next)
        }
    }

    private func update<T: Sendable>(
        replacing: Bool = false, _ change: @escaping @Sendable (Result<Data?, TachiaiHost.RecordError>) throws -> (Data?, T)
    ) async throws(TwitchGrantStoreError) -> T {
        do {
            return try await records.update(record, replacing: replacing, change)
        } catch let error as TwitchGrantError {
            // The pair's rules: an expiry it no longer allows, or an answer
            // that does not fit it.
            throw .refused(error == .Expiry ? .expired : .invalidResponse)
        } catch { throw .storage }
    }

    private static func generation() -> String { UUID().uuidString.lowercased() }
}
