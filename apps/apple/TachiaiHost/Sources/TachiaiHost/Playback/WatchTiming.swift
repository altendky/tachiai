import TachiaiCore

/// Timing's adjustments and the pair's saved offset while the feeds play
/// (Android's `PrototypeActivity`): when the offset is applied, restored after
/// a retry or a feed that moved on its own, and saved is the core's
/// (`pairOffsetRestoreStep` and `PairOffset`).
extension Watch {
    /// The two attached feeds and what Timing asked of them.
    var pair: FeedTransport.Pair? { transport.pair }

    /// The pair takes no Timing step or Mark now.
    var pairBusy: Bool { transport.pair == nil || transport.busy }

    func reading(_ side: FeedSide) -> FeedReading? { transport.players[side]?.reading }

    // MARK: Adjusting

    /// Moves feed A `deltaMs` later relative to feed B: a Timing step, or the
    /// alignment of two marks, whose times are saved with it.
    func adjust(_ deltaMs: Int64, marked: PairOffsetCorrespondence? = nil) -> SeekOutcome {
        if marked == nil, buildingDelay != nil { return adjustDelay(deltaMs) }
        guard offset?.busy != true else { return .unavailable }
        processOffset(allowStartup: false)
        endRejoins(marked == nil ? .timingAdjustment : .markAlignment)
        offset?.note(.timingRequested, pair: transport.pair?.id)
        let pair = transport.pair
        var command: PairOffsetCommand?
        if let pair, let offset, offset.session != nil {
            command = offset.plan(
                .planManual(pair: pair.id, deltaMs: deltaMs, beforeRevision: pair.settlement?.revision ?? 0, marked: marked))
            if command == nil { return .unavailable }
        }
        if deltaMs != 0 { intend(false, .timing) }
        let outcome = transport.adjust(
            marked == nil ? .nudge(deltaMs: deltaMs) : .align(deltaMs: deltaMs, requestedDeltaMs: deltaMs))
        followTiming(marked == nil ? .relative : .markAlignment, deltaMs: deltaMs, since: pair, outcome)
        dispatched(command, outcome, since: pair)
        return outcome
    }

    /// The delay that is building, with its held feed and the countdown.
    var buildingDelay: DelayBuildState? { transport.delayBuild }

    /// A step that holds the feed further behind adds to the delay, the
    /// opposite reduces it. The offset to save follows.
    private func adjustDelay(_ deltaMs: Int64) -> SeekOutcome {
        guard let pair = transport.pair, offset?.adjustPending(deltaMs, pair: pair.id) != false else { return .unavailable }
        let adjusted = transport.adjustDelay(deltaMs)
        if !adjusted { _ = offset?.adjustPending(-deltaMs, pair: pair.id) }
        followDelay()
        return adjusted ? .requested : .unavailable
    }

    /// Tells the session of a delay that ended before it was applied. One that
    /// was applied settles as every adjustment does.
    func followDelay() {
        guard let pair = transport.pair, let end = transport.takeDelayEnd(), !end.completed else { return }
        // The user ended it, which is no failure.
        if end.canceled { dropTiming() }
        offset?.delayEnded(end, pair: pair.id)
    }

    /// Applies the saved offset, or undoes it.
    func toggleOffset(_ enabled: Bool) {
        guard let offset, !busy else { return }
        processOffset(allowStartup: false)
        guard let pair = transport.pair, offset.session != nil else { return }
        endRejoins(.offsetToggle)
        offset.note(.timingRequested, pair: pair.id)
        let command = offset.plan(
            .planToggle(
                pair: pair.id, enabled: enabled, beforeRevision: pair.settlement?.revision ?? 0,
                timelineCorrectionMs: enabled ? checkTimelines()?.correctionMs : nil))
        if let command {
            offset.toggleRequested(enabled)
            intend(false, .offset)
            dispatch(command)
        }
        changed?()
    }

    private func dispatch(_ command: PairOffsetCommand) {
        guard let offset, let pair = transport.pair, pair.id == command.pair, offset.isCurrent(command) else { return }
        waiting = nil
        let outcome = transport.adjust(
            .align(
                deltaMs: command.deltaMs,
                requestedDeltaMs: pairOffsetRequestedDeltaMs(origin: command.origin, deltaMs: command.deltaMs)))
        if transport.pair?.dispatches != pair.dispatches {
            followTiming(.savedOffset, deltaMs: command.deltaMs, since: pair, outcome)
        }
        // Its delay can be built only once both feeds play, when it is planned
        // again.
        let deferred = command.origin == .startup && outcome == .unavailable
            && transport.pair?.dispatches == pair.dispatches && transport.delayPlan?.outcome == .notPlaying
        offset.note(.dispatched(deferred: deferred), pair: pair.id)
        if deferred {
            offset.apply(.deferRestore(instance: command.instance))
            return
        }
        dispatched(command, outcome, since: pair)
        if offset.session?.appliedMs == nil, outcome != .requested, outcome != .noChange { intend(false, .offsetUnconfirmed) }
    }

    /// Tells the session what became of its command, if it planned one.
    private func dispatched(_ command: PairOffsetCommand?, _ outcome: SeekOutcome, since pair: FeedTransport.Pair?) {
        guard let offset else { return }
        let accepted = outcome == .requested || outcome == .noChange
        let moved = transport.pair?.dispatches != pair?.dispatches
        if accepted || moved { offset.clearEstimate() }
        guard let command else { return }
        offset.apply(.dispatched(instance: command.instance, outcome: outcome, movementUncertain: moved && !accepted))
        saveOffset()
    }

    // MARK: The saved offset

    func loadOffset() {
        guard let offset else { return }
        guard let memory else { return offset.loaded(.success(nil)) }
        Task { [weak self] in
            let saved: Result<PairOffsetPreference?, any Error>
            do { saved = .success(try await memory.pairOffset(offset.identity)) } catch { saved = .failure(error) }
            guard let self, active else { return }
            offset.loaded(saved)
            processOffset(allowStartup: false)
            changed?()
        }
    }

    /// Follows the pair and its last adjustment, and applies the saved offset
    /// when it should be.
    func processOffset(allowStartup: Bool = true) {
        guard let offset, offset.session != nil else { return }
        guard let pair = transport.pair else {
            if offset.owner != nil { offset.note(.unbound, pair: nil) }
            checkTimelines()
            saveOffset()
            return
        }
        let (a, b) = (reading(.a), reading(.b))
        if offset.owner != pair.id {
            let resumed = selected.contains { feeds[$0]?.resumedFromSaved == true }
            offset.bind(
                pair.id, baselineMs: pairOffsetResumeBaselineMs(resumed: resumed, a: a?.sample, b: b?.sample),
                restores: pairOffsetRestoresAfterResume(resumed: resumed, feeds: playbacks))
        }
        followDelay()
        let before = offset.view
        let settled = pair.settlement?.revision ?? 0
        offset.apply(
            .observe(
                pair: pair.id, settlementRevision: settled, settlementDeltaMs: pair.settlement?.deltaMs ?? 0,
                busy: transport.busy))
        let view = offset.view
        if before?.appliedOffsetMs != nil || before?.busy == true && view?.busy == false && view?.enabledApplied == false,
            view?.appliedOffsetMs == nil
        {
            intend(false, .offsetUnconfirmed)
        }
        saveOffset()
        let timeline = checkTimelines()
        let now = nowMs()
        let (busy, applied) = (offset.view?.busy == true, offset.view?.enabledApplied == true)
        if !transport.busy, !busy, applied { offset.remember(a: a?.sample, b: b?.sample, nowMs: now) }

        let samples = [a?.sample, b?.sample]
        let step = pairOffsetRestoreStep(
            input: PairOffsetRestoreInput(
                allowStartup: allowStartup, desiredPlaying: desiredPlaying, playbackActive: active,
                explicitPlaybackHeld: held, pairBusy: transport.busy, sessionBusy: busy, enabledApplied: applied,
                baselineLost: offset.run.baselineLost, skipStartup: offset.run.skipStartup,
                allPrepared: selected.allSatisfy { feeds[$0]?.prepared == true },
                anyFailed: selected.contains { feeds[$0]?.failure != nil },
                feedsReady: samples.allSatisfy { $0.map { $0.ready && !$0.playingAd } ?? false },
                feedsPlaying: samples.allSatisfy { $0.map { $0.playing && $0.playRequested } ?? false },
                restoreAwaitsPlay: offset.run.restoreAwaitsPlay))
        let moved = offset.deviation(
            .observe(
                pair: pair.id, intentRevision: intentRevision, settlementRevision: settled, active: step.recoveryRunning,
                a: a?.sample, b: b?.sample, nowMs: now))
        if let moved, let command = offset.plan(.planRecovery(pair: pair.id, beforeRevision: settled, deltaMs: moved)) {
            _ = offset.deviation(.attempted(nowMs: now))
            return dispatch(command)
        }
        let command: PairOffsetCommand?
        switch step.start {
        case .none: command = nil
        case .startup:
            command = offset.plan(
                .planStartup(pair: pair.id, beforeRevision: settled, timelineCorrectionMs: timeline?.correctionMs))
        case .restart:
            command = offset.plan(
                .planRestart(
                    pair: pair.id, beforeRevision: settled, timelineCorrectionMs: timeline?.correctionMs,
                    fallbackCorrectionMs: offset.correctionMs(a: a?.sample, b: b?.sample, nowMs: now)))
        }
        if let command { dispatch(command) }
    }

    /// Whether the times marked for the saved offset still hold; this also
    /// follows the feeds' timelines.
    @discardableResult
    private func checkTimelines() -> PairOffsetTimelineCheck? {
        guard let offset, offset.session != nil else { return nil }
        return offset.check(transport.pair?.id, a: reading(.a), b: reading(.b))
    }

    private func saveOffset() {
        guard let offset, let request = offset.takeSave() else { return }
        guard let memory else { return offset.saved(request, false) }
        Task { [weak self] in
            let success: Bool
            do {
                try await memory.save(request.preference, for: offset.identity)
                success = true
            } catch {
                success = false
            }
            offset.saved(request, success)
            self?.changed?()
        }
    }

    /// What the Timing panel shows of the saved offset; nil for one feed.
    func offsetReadback() -> PairOffsetReadbackView? {
        offset.map { offset in
            let timeline = checkTimelines()?.consistency
            let pair = transport.pair?.id
            return offset.readback(bound: pair != nil && pair == offset.owner, timeline: timeline)
        }
    }

    /// Play, Pause or another app's audio ends an adjustment and an automatic
    /// restore.
    func cancelOffset(_ action: FeedRetryBurstAction) {
        endRejoins(action)
        dropTiming()
        offset?.note(.skipStartup, pair: transport.pair?.id)
        // A building delay's command ends with the delay itself.
        if let pair = transport.pair, buildingDelay == nil { offset?.apply(.cancelPending(pair: pair.id, reason: .adjustmentCanceled)) }
    }
}
