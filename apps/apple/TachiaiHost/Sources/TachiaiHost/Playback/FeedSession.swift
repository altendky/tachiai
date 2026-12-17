import Foundation
import TachiaiCore

/// A feed's failure, thrown while its source is prepared.
public struct FeedRefusal: Error, Equatable {
    public let failure: FeedFailure
    /// How the request that failed did, if one did.
    let evidence: RequestEvidence?
    /// What the failure journal says of a preparation no request explains.
    var category: FailureJournalCategory?
    /// Whether the end of the route it used is confirmed.
    var routeEnded = true

    public init(_ failure: FeedFailure) {
        self.failure = failure
        evidence = nil
    }

    /// A failure with its reason, and the status of the HTTP refusal it
    /// names, if it names one.
    init(_ reason: FeedFailureReason, httpStatus: Int32? = nil, evidence: RequestEvidence? = nil) {
        failure = .reason(reason, httpStatus: httpStatus)
        self.evidence = evidence
    }
}

extension FeedFailure {
    static func reason(_ reason: FeedFailureReason, httpStatus: Int32? = nil, player: PlayerFailure? = nil) -> FeedFailure {
        FeedFailure(
            reason: reason, httpStatus: feedFailureHttpStatus(reason: reason, httpStatus: httpStatus), player: player,
            transientPreparation: false, scheduledStartEpochMs: nil, routes: [], startup: nil)
    }
}

/// What a prepared feed plays. Its address may carry a signed token, so it is
/// never printed, logged or shown.
public struct FeedMedia: Sendable, Redacted {
    public let address: URL
    public let kind: FeedPlaybackKind
    /// What serves the address, if this app does. The player closes it.
    let gateway: LiveGateway?
    /// What its requests travel on, if its provider has routes. The session
    /// closes it.
    var route: PlaybackRoute?

    public init(address: URL, kind: FeedPlaybackKind) { self.init(address: address, kind: kind, gateway: nil) }

    init(address: URL, kind: FeedPlaybackKind, gateway: LiveGateway?) {
        self.address = address
        self.kind = kind
        self.gateway = gateway
    }

    /// The feed through the app's own gateway, which a player then plays from.
    /// `configure` gives the gateway's requests the feed's route.
    public func throughGateway(
        configure: (URLSessionConfiguration) -> Void = { _ in }
    ) async throws(FeedRefusal) -> FeedMedia {
        let gateway = LiveGateway(address, kind: kind, configure: configure)
        guard let local = try? await gateway.start() else {
            gateway.close()
            throw FeedRefusal(.playerFailed)
        }
        return FeedMedia(address: local, kind: kind, gateway: gateway)
    }

    /// Ends the gateway's session, then the route it used.
    func close() {
        gateway?.close()
        route?.close()
    }
}

/// One feed from its source to its player (Android's `PrototypeFeedSession`).
@MainActor
public protocol FeedSession: AnyObject {
    /// The player, once the source gave its media.
    var player: (any FeedPlayer)? { get }
    /// Why the source or the player stopped, if one did.
    var failure: FeedFailure? { get }
    /// How the request behind the failure failed, if one is known.
    var evidence: RequestEvidence? { get }
    /// Called when the player, its reading or the failure changed.
    var changed: (() -> Void)? { get set }

    func prepare()
    /// Whether the provider account the feed plays with still allows it.
    func authorized() async -> Bool
    /// Why the feed's own account no longer allows it, once `authorized`
    /// found that; nil when the provider's usual reason applies.
    var authorizationFailure: FeedFailure? { get }
    /// Whether the provider still has the route the feed plays on.
    func routeHolds() async -> Bool
    /// The feed stops, as its route changed or was removed, and sends nothing
    /// more.
    func routeLost()
    /// Ends the preparation and the player; whether that is confirmed.
    func close() -> Bool
    /// Once closed, whether the end of its route is confirmed; nil when it had
    /// none.
    var routeClosed: Task<Bool, Never>? { get }
    /// What the failure journal says of its preparation.
    var refusedCategory: FailureJournalCategory? { get }
}

extension FeedSession {
    public var refusedCategory: FailureJournalCategory? { nil }
    public var authorizationFailure: FeedFailure? { nil }
    public var routeClosed: Task<Bool, Never>? { nil }
    public func routeHolds() async -> Bool { true }
    public func routeLost() {}
}

/// A feed whose source resolves to media that a player plays directly.
@MainActor
public final class MediaFeedSession: FeedSession {
    public private(set) var player: (any FeedPlayer)?
    public var changed: (() -> Void)?

    private let resolve: @Sendable () async throws(FeedRefusal) -> FeedMedia
    private let stillAuthorized: @Sendable () async -> Bool
    private let accountLost: @Sendable () async -> FeedFailureReason?
    private let makePlayer: @MainActor (FeedMedia) -> any FeedPlayer
    private var refusal: FeedRefusal?
    private var preparation: Task<Void, Never>?
    private var media: FeedMedia?
    /// Whether the route of a preparation that failed ended.
    private var routeEnded = true
    private var closed = false

    /// `accountLost` gives why the account the feed plays with no longer
    /// allows it, which is asked before `authorized` (#1777).
    public init(
        resolve: @escaping @Sendable () async throws(FeedRefusal) -> FeedMedia,
        authorized: @escaping @Sendable () async -> Bool = { true },
        accountLost: @escaping @Sendable () async -> FeedFailureReason? = { nil },
        makePlayer: @escaping @MainActor (FeedMedia) -> any FeedPlayer
    ) {
        self.resolve = resolve
        stillAuthorized = authorized
        self.accountLost = accountLost
        self.makePlayer = makePlayer
    }

    public private(set) var authorizationFailure: FeedFailure?

    public var failure: FeedFailure? { refusal?.failure ?? player?.failure }
    public var evidence: RequestEvidence? { refusal.map(\.evidence) ?? player?.evidence }
    public var refusedCategory: FailureJournalCategory? { refusal?.category }
    public var routeClosed: Task<Bool, Never>? {
        // One that was still being prepared closes its own when it ends.
        guard closed, let preparation else { return nil }
        return Task {
            await preparation.value
            return await media?.route?.ended() ?? routeEnded
        }
    }

    public func prepare() {
        guard preparation == nil, !closed else { return }
        let resolve = resolve
        preparation = Task { [weak self] in
            let resolved: Result<FeedMedia, FeedRefusal>
            do throws(FeedRefusal) { resolved = .success(try await resolve()) } catch { resolved = .failure(error) }
            guard let self else {
                // Nobody waits for it any more, and nothing else closes it.
                if case .success(let media) = resolved { media.close() }
                return
            }
            self.resolved(resolved)
        }
    }

    private func resolved(_ media: Result<FeedMedia, FeedRefusal>) {
        if case .failure(let refused) = media { routeEnded = refused.routeEnded }
        guard !closed else {
            if case .success(let media) = media {
                self.media = media
                media.close()
            }
            return
        }
        switch media {
        case .success(let media):
            let player = makePlayer(media)
            player.changed = { [weak self] in self?.changed?() }
            self.player = player
            self.media = media
        case .failure(let refused):
            refusal = refused
        }
        changed?()
    }

    public func authorized() async -> Bool {
        if let reason = await accountLost() {
            authorizationFailure = .reason(reason)
            return false
        }
        return await stillAuthorized()
    }

    public func routeHolds() async -> Bool { await media?.route?.holds() ?? true }

    public func routeLost() {
        guard let route = media?.route, !closed, refusal == nil else { return }
        media?.close()
        refusal = FeedRefusal(route.failure)
        changed?()
    }

    public func close() -> Bool {
        guard !closed else { return true }
        closed = true
        changed = nil
        preparation?.cancel()
        player?.changed = nil
        defer { media?.close() }
        return player?.close() ?? true
    }
}
