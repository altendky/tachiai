import TachiaiCore

/// One viewer's pair offset (Android's `PairOffsetSession` and the owner
/// around it): the offset read for the two streams, the adjustments that apply
/// it, its saves and what the Timing panel says of it. Every rule is the
/// core's; pairs are named by `FeedTransport.Pair.id`.
@MainActor
final class PairOffset {
    let identity: PairOffsetIdentity
    private(set) var session: PairOffsetSessionState?
    private(set) var run = pairOffsetRunStart(pair: true)
    /// The pair the session last took.
    private(set) var owner: Int64?
    /// Why the last delay did not become the offset, in the Status line's words.
    private(set) var delayReason = ""

    private var intent: ViewerRetryIntentState?
    private var estimate: PairOffsetRetryReference?
    private var deviation = pairOffsetDeviationStart(config: pairOffsetDeviationDefaults())
    private var saving: Int64?

    init(_ a: ChosenStream, _ b: ChosenStream) {
        identity = pairOffsetIdentity(a: a.pairIdentity, b: b.pairIdentity)
    }

    /// The session as the core shows it.
    var view: PairOffsetSessionView? { session.map(pairOffsetSessionView) }

    /// The saved offset is still read, or a change of it settles or is saved.
    var busy: Bool { run.loading || view?.busy == true }

    /// The saved offset was read, or could not be.
    func loaded(_ saved: Result<PairOffsetPreference?, any Error>) {
        if case .success(let preference) = saved { session = pairOffsetSessionStart(preference: preference) }
        note(.loaded(read: session != nil), pair: nil)
    }

    // MARK: The run

    /// Carries out what `event` means for the session, the estimate and a
    /// later retry. `pair` is the pair there is now.
    func note(_ event: PairOffsetRunEvent, pair: Int64?) {
        let update = pairOffsetRunApply(state: run, events: [event])
        run = update.state
        for action in update.outcomes.flatMap(\.actions) {
            switch action {
            case .sessionSkipStartup: apply(.skipStartup)
            case .sessionInvalidate(let reason): if let pair { apply(.invalidate(pair: pair, reason: reason)) }
            case .sessionUnbind(let reason): apply(.unbind(reason: reason))
            case .clearEstimate: clearEstimate()
            case .intent(let event): noteIntent(event)
            }
        }
        if event == .unbound { owner = nil }
    }

    @discardableResult
    private func noteIntent(_ event: ViewerRetryIntentEvent) -> ViewerRetryIntentOutcome? {
        let applied = viewerRetryIntentApply(state: intent, events: [event])
        intent = applied.state
        return applied.outcomes.first
    }

    /// A feed failed, which leaves the pair's offset unknown. `building`: a
    /// delay was being built for it.
    func feedFailed(pair: Int64?, building: Bool) {
        note(
            .feedFailed(
                enabled: view?.preference?.enabled == true, enabledApplied: view?.enabledApplied == true,
                buildingDelay: view?.busy == true && building),
            pair: pair)
    }

    /// A failed feed is opened again by `plan`, which decides whether the
    /// offset is restored then.
    func retried(_ plan: ViewerRetryIntentEvent, setsIncident: Bool, pair: Int64?) -> ViewerRetryIntentDecision? {
        guard let decision = noteIntent(plan)?.decision else { return nil }
        note(.retryPlanned(decision: decision, setsIncident: setsIncident), pair: pair)
        return decision
    }

    func toggleRequested(_ enabled: Bool) { noteIntent(.offsetToggleRequested(enabled: enabled)) }

    // MARK: The session

    @discardableResult
    func apply(_ event: PairOffsetSessionEvent) -> PairOffsetSessionOutcome? {
        guard let session else { return nil }
        let update = pairOffsetSessionApply(state: session, events: [event])
        self.session = update.state
        return update.outcomes.first
    }

    /// Takes a new pair, which starts `baselineMs` apart (nil: unknown).
    func bind(_ pair: Int64, baselineMs: Int64?, restores: Bool) {
        let first = session?.boundOnce == false
        apply(.bind(pair: pair, initialAppliedMs: baselineMs))
        owner = pair
        note(.bound(first: first, restores: restores), pair: pair)
    }

    func plan(_ event: PairOffsetSessionEvent) -> PairOffsetCommand? {
        guard case .planned(let command) = apply(event) else { return nil }
        return command
    }

    /// A delay ended before it was applied.
    func delayEnded(_ end: DelayBuildEnd, pair: Int64) {
        delayReason = viewerStatusText(status: end.status).render()
        apply(.delayBuildEnded(pair: pair, restored: end.restored, reason: .hostReason(id: 0)))
    }

    /// A Timing step changes the delay that builds; whether the session's
    /// command can follow.
    func adjustPending(_ stepMs: Int64, pair: Int64) -> Bool {
        session == nil || apply(.adjustPending(pair: pair, extraDeltaMs: stepMs)) == .adjusted(accepted: true)
    }

    func isCurrent(_ command: PairOffsetCommand) -> Bool {
        session.map { pairOffsetSessionIsCurrent(state: $0, instance: command.instance) } ?? false
    }

    /// Follows the feeds' timelines; whether the marked times still hold.
    func check(_ pair: Int64?, a: FeedReading?, b: FeedReading?) -> PairOffsetTimelineCheck {
        let (ta, tb) = (a?.timeline, b?.timeline)
        let followed = apply(pair.map { .observeTimelines(pair: $0, a: ta, b: tb) } ?? .observeUnboundTimelines(a: ta, b: tb))
        guard case .timelines(let marked) = followed else {
            return PairOffsetTimelineCheck(consistency: .unknown, correctionMs: nil)
        }
        return pairOffsetTimelineCheck(
            saved: marked, a: pair == nil ? nil : a?.sample, b: pair == nil ? nil : b?.sample, aTimeline: ta, bTimeline: tb)
    }

    // MARK: The estimate and feeds that moved on their own

    /// An accepted change supersedes how the feeds last played.
    func clearEstimate() { estimate(.clear) }

    /// How the feeds play with the offset applied.
    func remember(a: TimingSample?, b: TimingSample?, nowMs: Int64) { estimate(.remember(a: a, b: b, nowMs: nowMs)) }

    /// What returns the feeds to how they last played.
    func correctionMs(a: TimingSample?, b: TimingSample?, nowMs: Int64) -> Int64? {
        estimate(.correction(a: a, b: b, nowMs: nowMs))
    }

    @discardableResult
    private func estimate(_ event: PairOffsetRetryEvent) -> Int64? {
        let update = pairOffsetRetryApply(state: estimate, events: [event])
        estimate = update.state
        return update.outcomes.first ?? nil
    }

    /// What returns a feed that moved on its own, if one did.
    func deviation(_ event: PairOffsetDeviationEvent) -> Int64? {
        let update = pairOffsetDeviationApply(state: deviation, events: [event])
        deviation = update.state
        return update.outcomes.first ?? nil
    }

    // MARK: Saving

    /// The settled offset to save now, if there is one.
    func takeSave() -> PairOffsetSaveRequest? {
        guard let request = session?.pendingSave, saving != request.id else { return nil }
        // The user's new offset supersedes an earlier choice not to restore.
        noteIntent(.settledOffsetPreference(enabled: request.preference.enabled))
        saving = request.id
        return request
    }

    func saved(_ request: PairOffsetSaveRequest, _ success: Bool) {
        apply(.saveCompleted(id: request.id, success: success))
        if saving == request.id { saving = nil }
    }

    /// What the Timing panel shows. `bound`: the feeds are the session's pair.
    func readback(bound: Bool, timeline: TimelineConsistency?) -> PairOffsetReadbackView {
        pairOffsetReadbackView(
            readback: pairOffsetRunReadback(
                state: run, session: view, owner: owner != nil, bound: bound, timeline: timeline))
    }
}

extension ViewerRetryIntentOutcome {
    /// What a planned retry does.
    var decision: ViewerRetryIntentDecision? {
        guard case .planned(let decision) = self else { return nil }
        return decision
    }
}

extension ChosenStream {
    /// The stream for the keys its offset and position are saved under.
    var item: PlaybackItem {
        let resource = feed.resource
        return PlaybackItem(
            playback: feed.kind,
            resource: CatalogIdentity(
                providerId: resource.provider, kind: resource.kind, identity: resource.identity, intent: resource.intent))
    }

    fileprivate var pairIdentity: PairFeedIdentity {
        PairFeedIdentity(instanceId: instance, resource: item.resource, playback: feed.kind)
    }
}

extension FeedReading {
    /// What tells whether the feed still plays the media it was marked in: a
    /// replay's length, or a live playlist's newest segments. Never logged.
    var timeline: TimelineEvidence? {
        guard let sample, !sample.playingAd else { return nil }
        if sample.live || sample.dynamic { return liveSegments.isEmpty ? nil : .hls(samples: liveSegments) }
        return sample.durationMs.flatMap { $0 > 0 ? .replay(durationMs: $0) : nil }
    }
}
