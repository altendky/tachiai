import TachiaiCore

/// Numbers the core tells players, attempts and checks apart by.
@MainActor
enum FeedNumbers {
    private static var last: Int64 = 0

    static func next() -> Int64 {
        last += 1
        return last
    }
}

/// One feed's automatic attempts after failures (Android's
/// `FeedAutoRecoveryState`). Which failures are retried, when and how often is
/// the core's; times are the viewer's clock.
@MainActor
struct FeedRecovery {
    private var state: FeedAutoRecoveryState?

    /// What the feed's pane says of it.
    var pane: FeedPaneRecovery {
        FeedPaneRecovery(
            attempt: state?.automaticAttemptActive == true ? state?.attemptCount : nil, pending: pending,
            exhausted: state?.exhausted == true)
    }

    var pending: Bool { state?.pending != nil }

    private mutating func apply(_ event: FeedAutoRecoveryEvent) -> FeedAutoRecoveryOutcome? {
        let applied = feedAutoRecoveryApply(state: state, events: [event])
        state = applied.state
        return applied.outcomes.first
    }

    /// Follows the feed's player. `blocked`: the pair moves or is adjusted.
    mutating func observe(_ player: Int64, _ reading: FeedReading, blocked: Bool, nowMs: Int64) {
        _ = apply(
            .observe(
                member: player,
                sample: feedPlaybackSample(sample: reading.sample, ended: reading.ended, failed: false, nowMs: nowMs),
                nowMs: nowMs, blocked: blocked, playingAd: reading.sample?.playingAd ?? false))
    }

    /// What follows a failure. `player` is the feed's, if it had one.
    mutating func failed(
        _ failure: FeedFailure, player: Int64?, evidence: RequestEvidence?, live: Bool, allowed: Bool, restoresOffset: Bool,
        nowMs: Int64
    ) -> FeedAutoRecoveryDecision {
        let outcome = apply(
            .failed(
                member: player, failure: failure,
                evidence: evidence?.forRecovery
                    ?? FeedFailureEvidence(transport: nil, http: nil, player: nil, periodBoundaryAgeMs: nil),
                live: live, allowRecovery: allowed, restoreOffset: restoresOffset, nowMs: nowMs,
                authorizationRefreshSupported: false, transientAccountReadiness: false, request: FeedNumbers.next()))
        guard case .decision(let decision) = outcome else { return .skipped }
        return decision
    }

    mutating func takeDue(nowMs: Int64) -> FeedAutoRecoveryRequest? {
        guard case .request(let request) = apply(.takeDue(nowMs: nowMs)) else { return nil }
        return request
    }

    mutating func isCurrent(_ request: FeedAutoRecoveryRequest) -> Bool {
        guard case .answer(let value) = apply(.current(request: request.id)) else { return false }
        return value
    }

    /// Whether the feed has played well for a minute, which ends the search for
    /// a route that works.
    mutating func sustained(nowMs: Int64) -> Bool {
        guard case .answer(let value) = apply(.sustained(nowMs: nowMs)) else { return false }
        return value
    }

    /// The first attempt on another route, which spends none of the feed's own.
    mutating func routeSwitched(restoresOffset: Bool, nowMs: Int64) -> FeedAutoRecoveryRequest? {
        guard
            case .request(let request) = apply(
                .routeSwitched(restoreOffset: restoresOffset, nowMs: nowMs, request: FeedNumbers.next()))
        else { return nil }
        return request
    }

    mutating func cancel() { _ = apply(.cancel) }
}

/// One feed's wait for its show to go live (Android's `FeedWaitingState`). When
/// it checks again and when it gives up is the core's.
@MainActor
struct FeedWaiting {
    private var state: FeedWaitingState?
    /// The attempt that runs counts as having looked up the show's start.
    private var lookedUp = false

    var active: Bool { state?.active == true }

    private mutating func apply(_ event: FeedWaitingEvent) -> FeedWaitingOutcome? {
        let applied = feedWaitingApply(state: state, events: [event])
        state = applied.state
        return applied.outcomes.first
    }

    /// The feed is opened; whether it may look up when its show starts.
    mutating func opened(_ provider: FeedProvider) -> Bool {
        let lookup = feedWaitingLookup(waiting: state, provider: provider)
        lookedUp = lookup.lookedUp
        return lookup.startLookup
    }

    /// Whether the feed waits after a failure.
    mutating func failed(_ failure: FeedFailure, channel: Bool, nowMs: Int64, wallMs: Int64, jitter: Int64) -> Bool {
        let outcome = apply(
            .failed(
                failure: failure, channel: channel, lookedUp: lookedUp, nowElapsedMs: nowMs, nowEpochMs: wallMs,
                transientAccount: false, jitter: jitter))
        guard case .answer(let waits) = outcome else { return false }
        return waits
    }

    /// The check that is due, if one is.
    mutating func takeDue(nowMs: Int64) -> Int64? {
        guard case .check(let check) = apply(.takeDue(nowElapsedMs: nowMs, check: FeedNumbers.next())) else { return nil }
        return check
    }

    /// A check that could not run is made shortly.
    mutating func deferred(_ check: Int64, nowMs: Int64) { _ = apply(.deferred(check: check, nowElapsedMs: nowMs)) }

    mutating func checkNow(nowMs: Int64) { _ = apply(.checkNow(nowElapsedMs: nowMs)) }

    /// The show is live and the feed prepared.
    mutating func started() { _ = apply(.started) }

    mutating func cancel() { _ = apply(.cancel) }

    /// What the feed's pane says while it waits.
    func message(wallMs: Int64) -> FeedWaitingMessage? {
        guard let state, state.active else { return nil }
        return feedWaitingMessage(
            kind: state.kind, startEpochMs: state.startEpochMs, lastCheckedEpochMs: state.lastCheckedEpochMs, nowEpochMs: wallMs,
            program: nil, notOpen: state.notOpen)
    }
}
