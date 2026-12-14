import TachiaiCore

/// What became of a skip, Live or Start over: the plan carried out or refused,
/// and why a pair that was held for it moved nothing.
struct FeedMove: Equatable {
    var plan: PairSkipPlan
    var reason: SkipHoldRefusal?

    /// The feeds were sent to the plan's targets.
    var moved: Bool { plan.outcome == .requested || plan.outcome == .clamped }

    /// Nothing can move now; `blockedBy` is the pair's feed that is missing.
    static func unavailable(blockedBy: FeedSide? = nil) -> FeedMove {
        FeedMove(
            plan: PairSkipPlan(
                outcome: .unavailable, movementMs: 0, targets: [], blockedBy: blockedBy, limitedBy: nil,
                limitedAtLive: false, keepsOffset: true))
    }
}

/// Play, Pause, the moves and Timing's adjustments over the prepared feeds:
/// the pair, or the one that is ready (Android's
/// `PrototypePlaybackController`, `NativeMixedPair` and `NativeLiveRecovery`).
/// The steps of each, their checks and the Status line are the core's
/// (`playNext`, `pairMoveNext`, `timingStepNext`, `liveCatchUpNext`,
/// `transactionResumeNext`, `delayBuildNext`); this holds, seeks and plays, and
/// reports what the players did.
@MainActor
final class FeedTransport {
    /// Two attached feeds, until one of them comes or goes.
    struct Pair {
        let id: Int64
        /// How much later A was asked to play relative to B, all together.
        fileprivate(set) var requestedMs: Int64 = 0
        /// Whether that still holds, as far as it can be known.
        fileprivate(set) var requestedValid: Bool
        /// The last adjustment that settled.
        fileprivate(set) var settlement: TimingSettlement?
        /// Counts what may have moved a feed.
        fileprivate(set) var dispatches = 0
    }

    /// Where an adjustment sent the feeds, and how long ago.
    struct PendingTargets {
        let targets: [TimingStepTarget]
        let elapsedMs: Int64
    }

    /// What the feeds settle from, polled until they do.
    private enum Settling {
        /// A Timing step, or an alignment.
        case adjustment(TimingStepState)
        /// A pair's skip, Live or Start over, and the status it leaves.
        case move(PairMoveState, status: ViewerStatus)
        /// Back to live.
        case catchUp(LiveCatchUpState)
        /// One feed is held on its frame while the other plays on, until it is
        /// as far behind as asked (#618).
        case delay(DelayBuildState)
    }

    private(set) var players: [FeedSide: any FeedPlayer] = [:]
    private(set) var status: ViewerStatus = .noPlayableFeeds
    private(set) var pair: Pair?
    /// What the last Play resumed from its oldest point, if anything.
    private(set) var oldestResume: OldestResumePlan?
    /// Why the last adjustment built a delay, or could not, if it was to.
    private(set) var delayPlan: DelayBuildPlan?
    /// How the last building delay ended, and the pair it was for, until that
    /// is taken.
    private var delayEnd: (pair: Int64?, end: DelayBuildEnd)?

    private var pairs: Int64 = 0
    private var settling: Settling?
    private var settlingSinceMs: Int64 = 0
    /// A step is being carried out.
    private var stepping = false
    /// Counts what ends a transaction: Pause and a feed that came or went.
    private var generation = 0

    private let paired: Bool
    /// Playback is wanted and may run.
    private let allowed: () -> Bool
    /// Takes the device's audio for playback; whether it was given.
    private let acquireFocus: () -> Bool
    private let nowMs: () -> Int64

    init(
        paired: Bool, nowMs: @escaping () -> Int64, allowed: @escaping () -> Bool, acquireFocus: @escaping () -> Bool
    ) {
        self.paired = paired
        self.nowMs = nowMs
        self.allowed = allowed
        self.acquireFocus = acquireFocus
    }

    var playingRequested: Bool { players.values.contains { $0.reading.sample?.playRequested == true } }

    /// A move or Back to live holds the feeds.
    var busy: Bool { stepping || settling != nil }

    private var mode: ViewerTransportMode {
        viewerTransportMode(paired: paired, readyA: players[.a] != nil, readyB: players[.b] != nil)
    }

    var samples: [FeedSample] { read(FeedSide.both.filter { players[$0] != nil }) }

    private func read(_ sides: [FeedSide]) -> [FeedSample] {
        sides.map { FeedSample(side: $0, sample: players[$0]?.reading.sample) }
    }

    /// Ends what is settling, which then neither resumes nor reports. A feed
    /// held for a delay returns to where it was beside the other first; gives
    /// how that delay ended.
    @discardableResult
    private func cancel(_ ending: DelayBuildEnding = .pause) -> DelayBuildEnd? {
        let ended = settling
        generation += 1
        settling = nil
        switch ended {
        // An alignment may have moved either feed already.
        case .adjustment(let state): if case .align = state.kind { pair?.requestedValid = false }
        case .delay(let state):
            return driveDelay(delayBuildNext(state: state, event: .cancel(ending: ending, feeds: samples)), owned: generation).end
        case .move, .catchUp, nil: break
        }
        return nil
    }

    /// Attaches a prepared feed's player, or detaches it. The other feed
    /// plays on.
    func set(_ player: (any FeedPlayer)?, for side: FeedSide) {
        guard players[side] !== player else { return }
        cancel(.coordinationEnded)
        _ = players[side]?.setPlaying(false)
        players[side] = player
        pair = nil
        if mode == .pair {
            pairs += 1
            // Only the first pair starts where nothing was asked for yet.
            pair = Pair(id: pairs, requestedValid: pairs == 1)
        }
        status = viewerTransportModeStatus(mode: mode, playing: playingRequested)
    }

    /// Plays every attached feed. `retire` fails a live feed that fell out of
    /// its window and says whether playback goes on without it.
    func play(retire: @escaping (FeedSide) -> Bool) -> Bool { play(admitted: allowed, retire: retire) }

    private func play(admitted: () -> Bool, retire: ((FeedSide) -> Bool)?) -> Bool {
        var owned = players
        oldestResume = nil
        func current() -> Bool { owned.count == players.count && owned.allSatisfy { players[$0] === $1 } }
        var update = playNext(
            state: nil,
            event: .start(mode: mode, admitted: admitted(), busy: settling != nil, checkLiveWindow: true, isolates: retire != nil))
        while true {
            if let line = update.status { status = line }
            if let valid = update.adjustmentValid { pair?.requestedValid = valid }
            let event: PlayEvent
            switch update.action {
            case .cancelPending, .pause:
                let held = pause()
                event = update.action == .pause ? .paused(held: held) : .canceled(held: held)
            case .read:
                event = .read(feeds: samples)
            case .admit:
                event = .admitted(current: current(), admitted: admitted())
            case .seek(let side, let targetMs):
                oldestResume = update.state.resumed
                pair?.dispatches += 1
                let plan = players[side]?.seek(toMs: targetMs) ?? .unavailable
                event = .sought(outcome: plan.outcome, targetMs: plan.targetMs, current: current(), admitted: admitted())
            case .isolate(let side):
                let goesOn = retire?(side) ?? false
                owned[side] = nil
                event = .isolated(isolated: goesOn && admitted() && current(), remaining: !players.isEmpty)
            case .restart:
                return play(admitted: admitted, retire: retire)
            case .focus:
                event = .focused(granted: acquireFocus())
            case .play(let sides):
                // Every feed is asked, also after one refused.
                let accepted = sides.map { players[$0]?.setPlaying(true) == true }
                event = .played(accepted: !accepted.contains(false))
            case .finish(let played):
                return played
            }
            update = playNext(state: update.state, event: event)
        }
    }

    /// Plays a retried feed beside the one the user kept watching, which keeps
    /// its own player and position as they are.
    func rejoin(_ side: FeedSide) -> Bool {
        guard let player = players[side], let peer = players[side.other] else { return false }
        func ready() -> Bool {
            allowed() && !busy && rejoinReady(replacement: player.reading.sample, peer: peer.reading.sample)
        }
        guard ready(), acquireFocus(), ready(), player.setPlaying(true) else { return false }
        status = .feedRejoined
        return true
    }

    @discardableResult
    func pause() -> Bool {
        let ended = cancel()
        let held = !players.values.map { $0.setPlaying(false) }.contains(false)
        let scope = viewerTransportOffer(mode: mode).scope
        status = held ? ended.flatMap { $0.canceled ? $0.status : nil } ?? .paused : .pauseRefused(scope: scope)
        return held
    }

    /// Another app took the device's audio.
    func focusLost() {
        let held = pause()
        status = .focusLost(scope: viewerTransportOffer(mode: mode).scope, held: held)
    }

    // MARK: Moves

    /// Skips, returns to live or starts the replays over: a pair together,
    /// held until both are where they were sent, and one feed at once. A pair
    /// missing a feed moves nothing, which would lose their offset. A building
    /// delay ends: the one seek that moves its feed also returns it.
    func move(_ movement: PairMoveKind) -> FeedMove {
        let hold = mode == .pair
        // One whose feed already plays on is complete instead.
        if let build = delayBuild { driveDelay(delayBuildNext(state: build, event: .overtaken), owned: generation) }
        let build = delayBuild
        func feeds() -> [FeedSample] { build.map { delayBuildRestoredView(state: $0, feeds: samples) } ?? samples }
        guard !busy || build != nil, hold || !paired && !players.isEmpty else {
            return .unavailable(blockedBy: paired ? FeedSide.both.first { players[$0] == nil } : nil)
        }
        stepping = true
        defer { stepping = false }
        let before = build == nil ? status : .delayBuildCanceled(cancel: .moved)
        var owned = generation
        var update = pairMoveNext(
            state: nil,
            event: .start(
                movement: movement, feeds: feeds(), hold: hold, delayBuilding: build != nil,
                adjustmentValid: pair?.requestedValid ?? true))
        // Whether the move also returned the held feed; nil once that is told.
        var returned: Bool?
        if build != nil {
            if update.action == .hold {
                settling = nil
                returned = false
            } else {
                cancel(.refused)
            }
        }
        defer {
            if let build, let returned {
                driveDelay(delayBuildNext(state: build, event: .moved(restored: returned)), owned: generation)
            }
        }
        while true {
            if let valid = update.adjustmentValid { pair?.requestedValid = valid }
            let event: PairMoveEvent
            switch update.action {
            case .hold:
                let held = pause()
                owned = generation
                event = held ? .held(feeds: feeds()) : .holdRefused
            case .seek(let side, let targetMs, let rollback):
                guard rollback || generation == owned else {
                    event = .lost
                    break
                }
                pair?.dispatches += 1
                let plan = players[side]?.seek(toMs: targetMs) ?? .unavailable
                event = rollback || generation == owned ? .sought(outcome: plan.outcome, targetMs: plan.targetMs) : .lost
            case .resumeUnmoved(let resume, let plan, let reason):
                guard generation == owned else { return FeedMove(plan: plan, reason: reason) }
                if let build {
                    returned = nil
                    driveDelay(
                        delayBuildNext(state: build, event: .cancel(ending: .unmoved, feeds: samples)), owned: generation)
                    let accepted = acquireFocus() && !players.values.map { $0.setPlaying(true) }.contains(false)
                    event = .resumed(resumed: accepted)
                } else {
                    event = .resumed(resumed: resume && play(admitted: { true }, retire: nil))
                }
            case .settle(let plan, _, _, _):
                if build != nil { returned = true }
                guard generation == owned else {
                    event = .lost
                    break
                }
                // A skip is no change of status to announce.
                status = before
                settle(.move(update.state, status: before), sinceMs: nowMs())
                return FeedMove(plan: plan)
            case .finish(let outcome):
                let move = FeedMove(plan: outcome.plan, reason: outcome.reason)
                if outcome.pause {
                    guard generation == owned else { return move }
                    pause()
                }
                if let line = outcome.status { status = line }
                return move
            case .settleRead, .settleWait, .settled, .resume:
                return .unavailable()
            }
            update = pairMoveNext(state: update.state, event: event)
        }
    }

    /// Moves feed A relative to feed B, both held until they are where they
    /// were sent. Where a live feed would have to go further back than its
    /// history, that delay is built (#618).
    func adjust(_ kind: TimingStepKind) -> SeekOutcome {
        let step = if case .align = kind { false } else { true }
        guard pair != nil else {
            status = step ? .timingUnpaired : .markUnpaired
            return .unavailable
        }
        guard !busy else {
            if step { status = .timingBusy }
            return .unavailable
        }
        stepping = true
        defer { stepping = false }
        delayPlan = nil
        var owned = generation
        var update = timingStepNext(
            state: nil,
            event: .start(
                movement: kind, feeds: samples, requestedMs: pair?.requestedMs ?? 0,
                adjustmentValid: pair?.requestedValid ?? false, delayBuild: true))
        while true {
            if let plan = update.state.delayBuild { delayPlan = plan }
            if let valid = update.adjustmentValid { pair?.requestedValid = valid }
            let event: TimingStepEvent
            switch update.action {
            case .sample:
                event = .sampled(feeds: samples, admitted: generation == owned)
            case .hold:
                let held = pause()
                owned = generation
                event = held ? .held(feeds: samples, admitted: true) : .holdRefused
            case .readTarget(let side):
                event = generation == owned ? .targetRead(sample: players[side]?.reading.sample, admitted: true) : .lost
            case .seek(let side, let targetMs):
                pair?.dispatches += 1
                let plan = players[side]?.seek(toMs: targetMs) ?? .unavailable
                event = generation == owned ? .sought(outcome: plan.outcome, targetMs: plan.targetMs) : .lost
            case .settle(let result, let line, let requestedMs, let valid):
                guard generation == owned else {
                    event = .lost
                    break
                }
                pair?.requestedMs = requestedMs
                if let valid { pair?.requestedValid = valid }
                status = line
                settle(.adjustment(update.state), sinceMs: nowMs())
                return result.outcome
            case .finish(let outcome):
                if !outcome.held || generation == owned {
                    if outcome.held, outcome.pause { pause() }
                    if let line = outcome.status { status = line }
                }
                return outcome.result.outcome
            case .buildDelay(let plan, let requestedMs):
                return startDelay(plan, requestedMs: requestedMs)
            case .settleRead, .settleWait, .resume, .settled:
                return .unavailable
            }
            update = timingStepNext(state: update.state, event: event)
        }
    }

    // MARK: Building delay

    /// The delay that is building, with its held feed and the countdown.
    var delayBuild: DelayBuildState? {
        guard case .delay(let state) = settling else { return nil }
        return state
    }

    /// How a delay of this pair ended, once.
    func takeDelayEnd() -> DelayBuildEnd? {
        defer { delayEnd = nil }
        return delayEnd.flatMap { $0.pair == pair?.id ? $0.end : nil }
    }

    /// Holds the feed to delay on the oldest frame of its history while the
    /// other plays on.
    private func startDelay(_ plan: DelayBuildPlan, requestedMs: Int64) -> SeekOutcome {
        let start = delayBuildNext(
            state: nil,
            event: .start(
                plan: plan, requestedMs: requestedMs, adjustmentMs: pair?.requestedMs ?? 0, check: delayCheck(generation)))
        if case .hold = start.action { pair?.dispatches += 1 }
        let update = driveDelay(start, owned: generation)
        guard update.action == .building else { return .unavailable }
        settling = .delay(update.state)
        return .requested
    }

    /// A Timing step while a delay builds makes it longer or shorter; whether
    /// it did.
    func adjustDelay(_ stepMs: Int64) -> Bool {
        guard !stepping, let build = delayBuild else { return false }
        let update = driveDelay(delayBuildNext(state: build, event: .adjust(stepMs: stepMs, feeds: samples)), owned: generation)
        guard case .adjusted(let adjustment, let resume) = update.action else { return false }
        // Nothing is left to build.
        if resume { poll() }
        return adjustment == .added || adjustment == .reduced
    }

    private func delayCheck(_ owned: Int) -> DelayBuildCheck {
        DelayBuildCheck(current: generation == owned, admitted: generation == owned, nowMs: nowMs())
    }

    /// Carries out a building delay's steps until it waits or is over.
    @discardableResult
    private func driveDelay(_ first: DelayBuildUpdate, owned: Int) -> DelayBuildUpdate {
        var update = first
        while true {
            if delayBuild != nil { settling = update.end == nil ? .delay(update.state) : nil }
            if let end = update.end { delayEnd = (pair?.id, end) }
            if let total = update.adjustmentMs { pair?.requestedMs = total }
            if let valid = update.adjustmentValid { pair?.requestedValid = valid }
            if let deltaMs = update.settlementDeltaMs { recordSettlement(deltaMs) }
            if let line = update.status { status = line }
            let event: DelayBuildEvent
            switch update.action {
            case .hold(let side):
                let held = players[side]?.setPlaying(false) ?? false
                event = .held(held: held, check: delayCheck(owned))
            case .read(let held, let peer):
                let feeds = read([held, peer])
                event = .read(feeds: feeds, check: delayCheck(owned))
            case .seek(let side, let targetMs):
                let plan = players[side]?.seek(toMs: targetMs) ?? .unavailable
                event = .sought(outcome: plan.outcome, targetMs: plan.targetMs, check: delayCheck(owned))
            case .play(let side):
                let accepted = players[side]?.setPlaying(true) ?? false
                event = .played(accepted: accepted, check: delayCheck(owned))
            case .pause:
                event = .paused(held: pause())
            case .refused, .building, .wait, .adjusted, .ended:
                return update
            }
            update = delayBuildNext(state: update.state, event: event)
        }
    }

    /// An adjustment is over, and moved A by `deltaMs` relative to B.
    private func recordSettlement(_ deltaMs: Int64) {
        if let last = timingSettlement(last: pair?.settlement, deltaMs: deltaMs) { pair?.settlement = last }
    }

    // MARK: Back to live

    /// Returns a live feed to its own live position, holding the other until
    /// it is there. A building delay ends; the feed it held is not returned
    /// first, since a seek would leave it waiting for media.
    func catchUp(_ side: FeedSide) {
        let ended = delayBuild == nil ? nil : cancel(.backToLive)
        let available = players[side] != nil
        let first = liveCatchUpNext(
            state: nil,
            event: .start(
                side: side, participants: available ? FeedSide.both.filter { players[$0] != nil } : [side], busy: busy,
                available: available, canceledBuild: ended?.canceled == true ? ended?.side : nil,
                check: check(generation, sinceMs: nowMs())))
        stepping = true
        defer { stepping = false }
        drive(first, owned: generation, sinceMs: nowMs())
    }

    /// Looks whether a settling move's feeds are where they were sent, and
    /// then plays them on.
    func poll() {
        guard !stepping, let settling else { return }
        stepping = true
        defer { stepping = false }
        let (owned, since) = (generation, settlingSinceMs)
        switch settling {
        case .adjustment(let state):
            settleAdjustment(state, owned: owned, sinceMs: since)
        case .move(let state, let before):
            settleMove(state, before: before, owned: owned, sinceMs: since)
        case .catchUp(let state):
            drive(liveCatchUpNext(state: state, event: .poll(check: check(owned, sinceMs: since))), owned: owned, sinceMs: since)
        case .delay(let state):
            driveDelay(delayBuildNext(state: state, event: .poll(check: delayCheck(owned))), owned: owned)
        }
    }

    /// Nil once the feeds settled.
    var pendingTargets: PendingTargets? {
        guard case .adjustment(let state) = settling else { return nil }
        return PendingTargets(targets: state.targets, elapsedMs: nowMs() - settlingSinceMs)
    }

    private func settle(_ value: Settling?, sinceMs: Int64) {
        settling = value
        settlingSinceMs = sinceMs
    }

    private func check(_ owned: Int, sinceMs: Int64) -> TransportCheck {
        TransportCheck(current: generation == owned, admitted: generation == owned, elapsedMs: nowMs() - sinceMs)
    }

    private func settleMove(_ state: PairMoveState, before: ViewerStatus, owned: Int, sinceMs: Int64) {
        var update = pairMoveNext(state: state, event: .settlePoll(check: check(owned, sinceMs: sinceMs)))
        while true {
            switch update.action {
            case .settleRead:
                let feeds = samples
                update = pairMoveNext(state: update.state, event: .settleRead(feeds: feeds, check: check(owned, sinceMs: sinceMs)))
            case .settleWait:
                settle(.move(update.state, status: before), sinceMs: sinceMs)
                return
            case .resume(let start):
                resume(start, owned: owned, sinceMs: sinceMs, success: before)
                if generation == owned { settling = nil }
                return
            case .settled:
                status = before
                settling = nil
                return
            case .finish(let outcome):
                guard generation == owned else { return }
                if outcome.pause { pause() }
                if let line = outcome.status { status = line }
                settling = nil
                return
            case .hold, .seek, .resumeUnmoved, .settle:
                settling = nil
                return
            }
        }
    }

    private func settleAdjustment(_ state: TimingStepState, owned: Int, sinceMs: Int64) {
        func settled(_ deltaMs: Int64) {
            guard generation == owned else { return }
            recordSettlement(deltaMs)
            settling = nil
        }
        var update = timingStepNext(state: state, event: .settlePoll(check: check(owned, sinceMs: sinceMs)))
        while true {
            switch update.action {
            case .settleRead:
                let feeds = samples
                update = timingStepNext(
                    state: update.state, event: .settleRead(feeds: feeds, replaced: [], check: check(owned, sinceMs: sinceMs)))
            case .settleWait:
                settle(.adjustment(update.state), sinceMs: sinceMs)
                return
            case .resume(let start, let line, let deltaMs):
                status = line
                resume(start, owned: owned, sinceMs: sinceMs, success: nil)
                settled(deltaMs)
                return
            case .settled(let line, let deltaMs):
                status = line
                settled(deltaMs)
                return
            case .finish(let outcome):
                guard generation == owned else { return }
                if outcome.pause { pause() }
                if let line = outcome.status { status = line }
                settling = nil
                return
            case .sample, .hold, .buildDelay, .readTarget, .seek, .settle:
                settling = nil
                return
            }
        }
    }

    /// Back to live's steps until it waits or is over.
    private func drive(_ first: LiveCatchUpUpdate, owned start: Int, sinceMs: Int64) {
        var owned = start
        var update = first
        while true {
            let state = update.state
            if state.result == .started, generation == owned {
                switch state.step {
                case .readingPeer, .pending, .pollReading, .stopping: settle(.catchUp(state), sinceMs: sinceMs)
                default: settling = nil
                }
            }
            if case .finish(_, pause: true) = update.action { pause() }
            if let line = update.status { status = line }
            let event: LiveCatchUpEvent
            switch update.action {
            case .read(let sides):
                let feeds = read(sides)
                event = .read(feeds: feeds, check: check(owned, sinceMs: sinceMs))
            case .hold:
                // It ends before its feeds are held.
                if state.step == .stopping {
                    cancel()
                    owned = generation
                }
                let held = !FeedSide.both.compactMap { players[$0]?.setPlaying(false) }.contains(false)
                event = .held(held: held, check: check(owned, sinceMs: sinceMs))
            case .seekDefault(let side):
                pair?.dispatches += 1
                pair?.requestedValid = false
                let plan = players[side]?.seekLiveDefault() ?? .unavailable
                event = .soughtDefault(
                    plan: SeekReply(outcome: plan.outcome, targetMs: plan.targetMs), check: check(owned, sinceMs: sinceMs))
            case .play(let side):
                let accepted = players[side]?.setPlaying(true) ?? false
                event = .played(accepted: accepted, check: check(owned, sinceMs: sinceMs))
            case .focus:
                let granted = acquireFocus()
                event = .focused(granted: granted, check: check(owned, sinceMs: sinceMs))
            case .resume(let start):
                resume(start, owned: owned, sinceMs: nil, success: nil)
                return
            case .started, .wait, .finish:
                return
            }
            update = liveCatchUpNext(state: state, event: event)
        }
    }

    /// Plays both feeds on after they settled; `success` is the status that
    /// leaves.
    private func resume(_ start: TransactionResumeStart, owned: Int, sinceMs: Int64?, success: ViewerStatus?) {
        func check() -> TransportCheck { self.check(owned, sinceMs: sinceMs ?? nowMs()) }
        var update = transactionResumeNext(state: nil, event: .start(start: start, check: check()))
        while true {
            let event: TransactionResumeEvent
            switch update.action {
            case .read(let sides):
                let feeds = read(sides)
                event = .read(feeds: feeds, replaced: [], check: check())
            case .focus:
                let granted = acquireFocus()
                event = .focused(granted: granted, check: check())
            case .play(let side):
                let accepted = players[side]?.setPlaying(true) ?? false
                event = .played(accepted: accepted, check: check())
            case .fail(let transaction, let failure):
                guard generation == owned else { return }
                let held = pause()
                status = .resumeFailed(transaction: transaction, failure: failure, held: held)
                return
            case .finish(let line):
                if generation == owned { status = line ?? success ?? .resumeRequested(transaction: start.transaction) }
                return
            case .abandon:
                return
            }
            update = transactionResumeNext(state: update.state, event: event)
        }
    }

    /// Asks every attached feed for its gain; whether all accepted.
    func setVolume(_ gains: ViewerMixGains) -> Bool {
        !players.map { side, player in player.setVolume(side == .a ? gains.a : gains.b) }.contains(false)
    }
}
