import Foundation
import TachiaiCore

/// The device's audio, which the feeds play through together.
@MainActor
public protocol PlaybackAudio: AnyObject {
    /// Takes the device's audio for playback; whether it was given.
    func acquire() -> Bool
    func giveUp()
    /// Called when another app takes it.
    var lost: (() -> Void)? { get set }
    /// Called when its output changes: headphones unplugged or connected.
    var outputChanged: ((AudioOutputEvent) -> Void)? { get set }
}

/// The chosen streams from Watch until playback stops (Android's
/// `PrototypeActivity`): each feed is prepared on its own, plays as soon as
/// it is ready, and fails without stopping the other. The host calls `tick`
/// at the core's cadence. Nothing here draws.
@MainActor
public final class Watch {
    /// What a retried feed does once it is ready (Android's
    /// `FeedRetryPlaybackIntent`).
    struct RetryJoin {
        /// The core lets it play.
        let resumes: Bool
        /// The number of the other feed's player then, if it had one, and
        /// whether that was playing.
        let peer: Int64?
        let peerPlayed: Bool
        let automatic: Bool
    }

    /// One chosen stream and what became of it.
    final class Feed {
        let stream: ChosenStream
        var session: (any FeedSession)?
        /// Whether the ends of its sessions' routes were all confirmed.
        private(set) var closing: Task<Bool, Never>?
        /// The routes have not heard yet that it is ready.
        var reportsReady = false
        var startedMs: Int64 = 0
        /// When the move to a live feed's live position was asked for.
        var liveMoveMs: Int64?
        var prepared = false
        var failure: FeedFailure?
        /// A retried feed that joins the one the user kept watching.
        var rejoins = false
        /// It is opened again after a failure.
        var retrying = false
        /// Where the replay last was in this viewer.
        var lastMs: Int64?
        /// The seek to where the replay resumes.
        var resume: ReplayResumeLoadState?
        /// It resumes where an earlier viewer left it.
        var resumedFromSaved = false
        /// Where it did, for the notice.
        var resumed: SideResumed?
        /// Its automatic attempts after failures, and its wait for a show.
        var recovery = FeedRecovery()
        var waiting = FeedWaiting()
        /// Whether it plays once it is opened again.
        var join: RetryJoin?
        /// Its player was asked for its quality.
        var asksQuality = false
        /// Its player's number for the recovery.
        var number: Int64 = 0
        /// Its clock was live when it was last read.
        var liveClock: Bool?
        /// When the provider was asked and the channel was off air.
        var notAiringMs: Int64?

        init(_ stream: ChosenStream) {
            self.stream = stream
        }

        /// One more of its sessions ended, and `route` tells whether its route
        /// did. One that may still run counts until the viewer ends, also once
        /// the feed was opened again.
        func closes(_ route: Task<Bool, Never>?) {
            guard let route else { return }
            closing = Task { [closing] in
                let earlier = await closing?.value ?? true
                return await route.value && earlier
            }
        }
    }

    public let streams: ChosenStreams
    /// Translates the streams' titles for display (#643); nil shows them as
    /// supplied.
    public var translation: ProviderTextTranslation?
    public var paired: Bool { feeds.count == 2 }
    /// Called when anything shown may have changed.
    var changed: (() -> Void)?
    /// Playback ended by itself with the notice the streams screen shows.
    var ended: ((PlaybackNotice) -> Void)?
    /// Something to say briefly.
    var announced: ((String) -> Void)?

    private let open: @MainActor (ChosenStream, _ asksStart: Bool) -> any FeedSession
    private let audio: any PlaybackAudio
    let nowMs: () -> Int64
    let wallMs: () -> Int64
    /// What a waiting feed's check is delayed by, up to the core's scale.
    private let jitter: () -> Int64
    private let limits = playbackLimits()
    private(set) var feeds: [FeedSide: Feed]
    private(set) var active = false
    /// The feeds should play: at the start, and from Play until Pause.
    private(set) var desiredPlaying = false
    /// What last decided that, and how often it was decided.
    private(set) var intent = PlaybackHealthIntent.startup
    private(set) var intentRevision: Int64 = 0
    /// The status Play waits with, in place of the transport's.
    var waiting: ViewerStatus?
    /// Nil: nothing is kept for the next viewer.
    let memory: (any ViewingMemory)?
    /// The pair's offset; nil for one feed.
    let offset: PairOffset?
    /// The feeds' routes; nil where they have none to move between.
    let routes: ViewerRoutes?
    /// Holds the next viewer until this one ended; nil where none follows.
    private let recovery: PlaybackRecovery?
    /// Every player that was closed confirmed that.
    private var playersClosed = true
    /// What quality the feeds were asked to play.
    var qualities = FeedQualities()
    /// Nil: nothing is written to the journals.
    let diagnostics: WatchDiagnostics?
    private let positions: WatchedPositions
    private var announcesResume = false
    private var gains = viewerMixGains(mix: viewerMixDefault(), paired: true)
    private(set) var volumeFailed = false
    private var authorizationMs: Int64 = 0
    private var healthMs: Int64 = 0
    private var checkingAuthorization = false
    private(set) lazy var transport = FeedTransport(
        paired: feeds.count == 2, nowMs: nowMs,
        allowed: { [unowned self] in active && desiredPlaying },
        acquireFocus: { [unowned self] in audio.acquire() })

    public init(
        _ streams: ChosenStreams, audio: any PlaybackAudio, memory: (any ViewingMemory)?, routes: ViewerRoutes? = nil,
        recovery: PlaybackRecovery? = nil, diagnostics: WatchDiagnostics? = nil, nowMs: @escaping () -> Int64,
        wallMs: @escaping () -> Int64 = { Int64(Date().timeIntervalSince1970 * 1000) },
        jitter: @escaping () -> Int64 = { .random(in: 0...feedWaitingJitterScale()) },
        open: @escaping @MainActor (ChosenStream, _ asksStart: Bool) -> any FeedSession
    ) {
        self.streams = streams
        self.audio = audio
        self.memory = memory
        self.routes = routes
        self.recovery = recovery
        self.diagnostics = diagnostics
        self.nowMs = nowMs
        self.wallMs = wallMs
        self.jitter = jitter
        offset = if let a = streams.a, let b = streams.b { PairOffset(a, b) } else { nil }
        positions = WatchedPositions(streams, memory: memory, nowMs: nowMs())
        self.open = open
        feeds = [:]
        for side in FeedSide.both { feeds[side] = streams[side].map(Feed.init) }
    }

    // MARK: What the viewer shows

    var selected: [FeedSide] { FeedSide.both.filter { feeds[$0] != nil } }

    func label(_ side: FeedSide) -> String {
        guard let stream = feeds[side]?.stream else { return viewerFeedLabel(feed: side.letter, sourceLabel: nil) }
        return stream.label(side, title: translation?.display(stream.title, stream.titleSource))
    }

    var requestedPlaying: Bool { transport.playingRequested }

    /// A move or an adjustment holds the feeds, or the saved offset is read,
    /// changed or saved.
    var busy: Bool { transport.busy || offset?.busy == true }

    /// It must be over before the feeds are moved. A building delay need not:
    /// a move ends it.
    var blocked: Bool { busy && buildingDelay == nil }

    /// A feed waits for media, also where it was just moved.
    var loading: Bool { transport.players.values.contains { $0.reading.sample?.ready == false && !$0.reading.ended } }

    var status: ViewerStatus { waiting ?? transport.status }

    /// The feed is attached to the transport.
    func ready(_ side: FeedSide) -> Bool { transport.players[side] != nil }

    /// What the position row, the skips, Live and Start over follow.
    func navigation(primary: FeedSide) -> ViewerNavigation {
        viewerNavigation(
            input: ViewerNavigationInput(
                feeds: selected.map { side in
                    let sample = transport.players[side]?.reading.sample
                    return ViewerTransportFeed(
                        side: side, available: pane(side).message == nil && sample != nil, sample: sample)
                }, primary: paired ? primary : nil, replayMovesAlone: startOverMovesReplays))
    }

    /// Start over leaves a live feed where it is.
    private var startOverMovesReplays: Bool {
        startOverMovesOnlyReplays(feeds: playbacks)
    }

    var playbacks: [PlaybackKind] { selected.compactMap { feeds[$0]?.stream.feed.kind } }

    /// The feed plays live, which Back to live may return.
    func live(_ side: FeedSide) -> Bool {
        pane(side).message == nil && transport.players[side]?.reading.sample?.live == true
    }

    func canReturnToLive(_ side: FeedSide) -> Bool {
        guard live(side), !blocked, case .requested = liveCatchUpPlan(feeds: transport.samples, side: side) else { return false }
        return true
    }

    /// The feed's player, for its picture.
    func player(_ side: FeedSide) -> (any FeedPlayer)? { feeds[side]?.session?.player }

    func pane(_ side: FeedSide) -> FeedPane {
        let feed = feeds[side]
        return feedPane(
            input: FeedPaneInput(
                routeNotice: routes?.lines(side).pane, routeMoving: routes?.moving(side) ?? false, accountCheck: nil,
                waiting: feed?.waiting.message(wallMs: wallMs()),
                canRetry: canRetry(side),
                retrying: feed?.retrying ?? false,
                recovery: feed?.recovery.pane ?? FeedPaneRecovery(attempt: nil, pending: false, exhausted: false),
                failure: feed?.failure, notAiringCheckedAtEpochMs: feed?.notAiringMs, accountFailure: false,
                prepared: feed?.prepared ?? false,
                resumeTargetMs: feed?.resumedFromSaved == true ? feed?.resume?.targetMs : nil))
    }

    // MARK: Running

    func start() {
        guard !active else { return }
        active = true
        intend(true, .startup)
        loadOffset()
        loadQualities()
        positions.load { [weak self] in self?.look() }
        audio.lost = { [weak self] in self?.focusLost() }
        audio.outputChanged = { [weak self] in self?.outputChanged($0) }
        if let routes { Task { await startRoutes(routes) } } else { for side in selected { prepare(side) } }
        changed?()
    }

    /// Whether the feeds should play, and why.
    func intend(_ playing: Bool, _ reason: PlaybackHealthIntent) {
        desiredPlaying = playing
        intent = reason
        intentRevision += 1
        routes?.paused(held)
    }

    /// The user, another app or Stop holds the feeds.
    var held: Bool { playbackIntentHoldsRecovery(intent: intent) }

    func prepare(_ side: FeedSide) {
        guard let feed = feeds[side] else { return }
        let session = open(feed.stream, feed.waiting.opened(feed.stream.service))
        feed.session = session
        feed.startedMs = nowMs()
        feed.liveMoveMs = nil
        feed.resume = nil
        feed.prepared = false
        feed.reportsReady = false
        feed.asksQuality = true
        feed.failure = nil
        feed.liveClock = nil
        feed.number = FeedNumbers.next()
        session.changed = { [weak self] in self?.look() }
        session.prepare()
    }

    /// The viewer's tick: looks at every feed, and tells the routes which ones
    /// became ready since the last, so that feeds that moved together are
    /// announced once.
    public func tick() {
        look()
        guard active, let routes else { return }
        let ready = selected.filter { feeds[$0]?.reportsReady == true && feeds[$0]?.failure == nil }
        ready.forEach { feeds[$0]?.reportsReady = false }
        routes.ready(ready)
        routes.tick()
    }

    /// Looks at every feed, as Android's viewer tick does: failures, ends, the
    /// next preparation step, then Play once every attached feed is ready.
    private func look() {
        guard active else { return }
        recover()
        checkWaiting()
        for side in selected {
            guard let feed = feeds[side], let session = feed.session else { continue }
            if feed.asksQuality, session.player != nil {
                feed.asksQuality = false
                applyQuality(side)
            }
            let reading = session.player?.reading
            if let sample = reading?.sample { feed.liveClock = sample.live || sample.dynamic }
            if feed.prepared, feed.stream.playback == .replay, let ms = rememberedReplayPositionMs(sample: reading?.sample) {
                feed.lastMs = ms
            }
            if let failure = session.failure {
                fail(side, failure)
            } else if feed.prepared {
                let reason = feedEndedReason(
                    playerEnded: reading?.ended ?? false, playingAd: reading?.sample?.playingAd ?? false,
                    kind: feed.stream.playback)
                if let reason { fail(side, .reason(reason)) }
            } else {
                advance(side, feed, session, reading?.sample)
            }
            guard active else { return }
        }
        holdTimingTargets()
        transport.poll()
        finishTiming()
        processOffset()
        observeRecovery()
        playWhenReady()
        checkAuthorization()
        changed?()
        savePositions(force: false)
        announceResume()
    }

    private func advance(_ side: FeedSide, _ feed: Feed, _ session: any FeedSession, _ sample: TimingSample?) {
        let now = nowMs()
        if sample == nil, now - feed.startedMs >= feedPreparationMs(provider: feed.stream.service) {
            return fail(side, .reason(.preparationTimeout))
        }
        var resumeStatus: ReplayResumeStatus?
        if let resume = feed.resume {
            let update = replayResumeLoadApply(state: resume, events: [ReplayResumeObservation(nowMs: now, sample: sample)])
            feed.resume = update.state
            resumeStatus = update.outcomes.first
        }
        let step = feedPrepareStep(
            input: FeedPrepareInput(
                replaySlot: feed.stream.playback == .replay, sample: sample, positionsLoading: positions.loading(side),
                resumeTargetMs: replayResumeTargetMs(
                    retrying: feed.retrying, retryPositionMs: feed.lastMs, savedPositionMs: positions.saved[side]),
                resumeStatus: resumeStatus, liveCatchUpStarted: feed.liveMoveMs != nil,
                liveCatchUpExpired: feed.liveMoveMs.map { now - $0 >= Int64(limits.liveCatchUpMs) } ?? false))
        switch step {
        case .wait:
            break
        case .fail(let reason):
            fail(side, .reason(reason))
        case .seekResume(let targetMs):
            move(side, step, session.player?.seek(toMs: targetMs))
            guard feed.failure == nil else { return }
            feed.resume = replayResumeLoadStart(targetMs: targetMs, startedAtMs: now)
            feed.resumedFromSaved = !(feed.retrying && feed.lastMs != nil)
        case .seekLiveDefault:
            feed.liveMoveMs = now
            move(side, step, session.player?.seekLiveDefault())
        case .prepared:
            feed.prepared = true
            feed.reportsReady = true
            feed.retrying = false
            if feed.resumedFromSaved, positions.saved[side] != nil, let target = feed.resume?.targetMs {
                feed.resumed = SideResumed(side: side, positionMs: target, durationMs: sample?.durationMs ?? target)
                announcesResume = true
            }
            positions.resumed(side)
            if feed.waiting.active {
                feed.waiting.started()
                // A show that goes live plays, even after Pause.
                if !desiredPlaying, intent == .userPause { intend(true, .retryRejoin) }
            }
            transport.set(session.player, for: side)
            volumeFailed = !transport.setVolume(gains)
            recordHealth(side, .feedPrepared)
            join(side, feed)
        }
    }

    /// A retried feed plays with the other as that is now: only with the one
    /// it had when the user asked, or with any for an automatic attempt.
    private func join(_ side: FeedSide, _ feed: Feed) {
        guard let join = feed.join else { return }
        feed.join = nil
        let peer = peerNumber(side)
        guard join.resumes, join.automatic || join.peer == peer else { return }
        feed.rejoins = peer != nil && (join.peerPlayed || peerPlaying(side))
        intend(true, .retryRejoin)
        recordHealth(side, .retryRejoin)
    }

    private func peerNumber(_ side: FeedSide) -> Int64? {
        transport.players[side.other] == nil ? nil : feeds[side.other]?.number
    }

    private func peerPlaying(_ side: FeedSide) -> Bool {
        transport.players[side.other]?.reading.sample?.playRequested == true
    }

    private func move(_ side: FeedSide, _ step: FeedPrepareStep, _ plan: SeekPlan?) {
        let plan = plan ?? .unavailable
        if let reason = feedPrepareSeekFailure(step: step, outcome: plan.outcome, targetMs: plan.targetMs) {
            fail(side, .reason(reason))
        }
    }

    private func playWhenReady() {
        let samples = transport.players.values.map(\.reading.sample)
        guard desiredPlaying, !transport.busy, transport.pair == nil || offset?.busy != true, !samples.isEmpty,
            samples.allSatisfy({ $0.map { $0.ready && !$0.playingAd } ?? false }),
            samples.contains(where: { $0?.playRequested != true })
        else { return }
        playAttached()
    }

    private func playAttached() {
        waiting = nil
        guard !transport.players.isEmpty, transport.pair == nil || offset?.busy != true else { return }
        let joining = selected.first { feeds[$0]?.rejoins == true && transport.players[$0] != nil }
        let played: Bool
        if let side = joining, let peer = transport.players[side.other]?.reading, peer.sample?.playRequested == true {
            if rejoinWaits(peer: peer.sample, peerBuffering: peer.buffering) {
                waiting = .waitingToRejoin
                return
            }
            feeds[side]?.rejoins = false
            played = transport.rejoin(side)
        } else {
            if let joining { feeds[joining]?.rejoins = false }
            played = transport.play { [unowned self] side in
                fail(side, .reason(.liveWindowExpired))
                return active && desiredPlaying
            }
            if transport.oldestResume?.keepsOffset == false {
                offset?.note(.resumedFromOldest, pair: transport.pair?.id)
            }
        }
        if !played { intend(false, .playRefused) }
    }

    // MARK: Where the replays were left

    /// Saves where the replays last were: now and then, and at once
    /// when `force`d.
    private func savePositions(force: Bool) {
        positions.save(feeds.compactMapValues(\.lastMs), nowMs: nowMs(), force: force)
    }

    /// Once the resumed feeds play, says where they resumed.
    private func announceResume() {
        guard announcesResume, selected.allSatisfy({ feeds[$0]?.prepared == true || feeds[$0]?.failure != nil }), !busy,
            transport.players.values.contains(where: { $0.reading.sample?.playing == true })
        else { return }
        announcesResume = false
        if let notice = replayResumeNotice(resumed: selected.compactMap { feeds[$0]?.resumed }, pair: paired) {
            announced?(replayResumeNoticeText(notice: notice).render())
        }
    }

    private func checkAuthorization() {
        let now = nowMs()
        let playing = selected.filter { feeds[$0]?.prepared == true }
        guard !checkingAuthorization, !playing.isEmpty, now - authorizationMs >= Int64(limits.authorizationPollMs) else { return }
        authorizationMs = now
        checkingAuthorization = true
        let sessions = playing.compactMap { side in feeds[side]?.session.map { (side, $0) } }
        Task { [weak self] in
            // The routes may be changed at any time. The viewer reads them
            // after its feeds did, so that it moves each feed that lost its
            // route; the others stop. One that waits to move once playback goes
            // on keeps its route until then.
            var lost: Set<FeedSide> = []
            for (side, session) in sessions where await !session.routeHolds() { lost.insert(side) }
            await self?.routes?.observe()
            for (side, session) in sessions where self?.routes?.moving(side) != true {
                if lost.contains(side) { session.routeLost() }
                if await session.authorized() { continue }
                guard let self, let feed = feeds[side], feed.session === session else { continue }
                fail(side, session.authorizationFailure ?? .reason(authorizationLostReason(provider: feed.stream.service)))
            }
            self?.checkingAuthorization = false
        }
    }

    // MARK: Failures

    func canRetry(_ side: FeedSide) -> Bool {
        feedRetryAvailable(
            availability: FeedRetryAvailability(
                playbackActive: active, routeHeld: routes?.held(side) ?? true, routesExhausted: routes?.exhausted(side) ?? false,
                failure: feeds[side]?.failure))
    }

    /// `byRoutes`: the route engine decided it.
    func fail(_ side: FeedSide, _ failure: FeedFailure, byRoutes: Bool = false) {
        guard let feed = feeds[side], feed.failure == nil else { return }
        let now = nowMs()
        let evidence = feed.session?.evidence
        let pair = transport.pair?.id
        offset?.feedFailed(pair: pair, building: buildingDelay != nil)
        let failed = feedFailurePlan(
            input: FeedFailurePlanInput(
                failure: failure, retryAvailable: canRetry(side), resumed: active, closing: false, explicitPlaybackHeld: held))
        // A feed that waits for its show spends no automatic attempt.
        var waits = false
        if failed.waitingAllowed {
            waits = feed.waiting.failed(
                failure, channel: feed.stream.feed.resource.intent == "CHANNEL", nowMs: now, wallMs: wallMs(), jitter: jitter())
        } else {
            feed.waiting.cancel()
        }
        var decision = FeedAutoRecoveryDecision.skipped
        if waits {
            feed.recovery.cancel()
        } else {
            decision = feed.recovery.failed(
                failure, player: feed.session?.player == nil ? nil : feed.number, evidence: evidence,
                live: feed.liveClock ?? (feed.stream.playback == .live), allowed: failed.automaticRecoveryAllowed,
                restoresOffset: offset?.run.incidentRestore == true, nowMs: now)
        }
        recordFailure(side, failure, waits: waits)
        recordHealth(side, .feedFailure)
        switch decision {
        case .scheduled: recordHealth(side, .autoRetryScheduled)
        case .exhausted: recordHealth(side, .autoRetryExhausted)
        case .skipped: break
        }
        finishTiming(failed: true)
        feed.notAiringMs = failed.notAiringChecked ? wallMs() : nil
        feed.failure = failure
        // Play again starts an ended replay from its beginning.
        if failed.forgetReplayPosition { feed.lastMs = nil }
        offset?.note(.baselineLost, pair: pair)
        feed.prepared = false
        feed.retrying = false
        feed.rejoins = false
        feed.join = nil
        waiting = nil
        transport.set(nil, for: side)
        var closed = true
        if let session = feed.session {
            closed = session.close()
            if !closed {
                playersClosed = false
                recordUnconfirmed(side)
            }
            feed.closes(session.routeClosed)
        }
        feed.session = nil
        if !byRoutes {
            routes?.failed(
                side,
                RouteFeedFailureInput(
                    failure: failure, transport: evidence?.forRoutes, decision: decision, waiting: waits,
                    retryable: canRetry(side)))
        }
        let plan = feedViewerPlan(
            input: FeedViewerInput(
                feeds: selected.map { side in
                    let feed = feeds[side]
                    let failure = feed?.failure
                    return FeedViewerFeed(
                        failed: failure != nil, recoveryOffered: failure.map { feedRecoveryAction(failure: $0) != nil } ?? false,
                        waiting: feed?.waiting.active == true)
                }, cleanupUnconfirmed: !closed, routeSwitching: routes?.switching ?? false))
        if let running = plan.failRunning {
            for other in selected where feeds[other]?.failure == nil { fail(other, running) }
        }
        if transport.players.isEmpty { audio.giveUp() }
        changed?()
        if let notice = plan.stop, active { ended?(notice) }
    }

    /// The failed pane's button.
    func retry(_ side: FeedSide) { reopen(side, origin: .pane) }

    /// Opens a failed feed again; whether it did, or will check at once.
    @discardableResult
    func reopen(_ side: FeedSide, automatic: FeedAutoRecoveryRequest? = nil, origin: FeedRetryOrigin) -> Bool {
        guard let feed = feeds[side] else { return false }
        if let automatic, !feed.recovery.isCurrent(automatic) { return false }
        let plan = feedRetryPlan(
            request: FeedRetryRequest(
                origin: origin, failure: feed.failure, waiting: feed.waiting.active, retryAvailable: canRetry(side),
                routeMoving: routes?.moving(side) ?? false, retrying: feed.retrying))
        let forgets, endsRecovery: Bool
        switch plan {
        case .refused:
            return false
        case .routeRetry:
            routes?.retry(side)
            return routes?.moving(side) ?? false
        case .checkNow:
            feed.waiting.checkNow(nowMs: nowMs())
            changed?()
            return true
        case .reopen(let forgetsPosition, let ends, _):
            (forgets, endsRecovery) = (forgetsPosition, ends)
        }
        if forgets { positions.forget([side]) }
        let sibling = peerPlaying(side)
        if endsRecovery { feed.recovery.cancel() }
        let retry = ViewerRetryIntentEvent.plan(
            savedOffsetEnabled: offset?.session?.preference?.enabled == true,
            automaticRestoreOffset: automatic?.restoreOffset, incidentRestoreWanted: offset?.run.incidentRestore,
            desiredPlaying: desiredPlaying, siblingRequested: sibling, explicitPlaybackHeld: held)
        let decision = offset.map { $0.retried(retry, setsIncident: endsRecovery, pair: transport.pair?.id) }
            ?? viewerRetryIntentApply(state: nil, events: [retry]).outcomes.first?.decision
        feed.rejoins = false
        feed.join = RetryJoin(
            resumes: decision?.resumePlayback == true, peer: peerNumber(side), peerPlayed: sibling, automatic: automatic != nil)
        recordHealth(side, .retryRequested)
        if automatic != nil { recordHealth(side, .autoRetryStarted) }
        feed.retrying = true
        prepare(side)
        changed?()
        return true
    }

    /// Makes the automatic attempts that are due.
    private func recover() {
        for side in selected {
            guard let feed = feeds[side], feed.recovery.pending else { continue }
            guard !held, canRetry(side) else {
                feed.recovery.cancel()
                continue
            }
            if let request = feed.recovery.takeDue(nowMs: nowMs()), !reopen(side, automatic: request, origin: .automatic) {
                feed.recovery.cancel()
            }
        }
    }

    /// Opens the feeds whose show may have started.
    private func checkWaiting() {
        for side in selected {
            guard let feed = feeds[side], feed.waiting.active, feed.failure != nil,
                let check = feed.waiting.takeDue(nowMs: nowMs())
            else { continue }
            if !reopen(side, origin: .waitingCheck) { feed.waiting.deferred(check, nowMs: nowMs()) }
        }
    }

    /// Only a feed that was playing is retried automatically, and playing
    /// well for a minute gives it all its attempts again.
    private func observeRecovery() {
        let now = nowMs()
        guard now - healthMs >= Int64(limits.healthSampleMs) else { return }
        healthMs = now
        for side in selected {
            recordHealth(side, .sampleStateChanged)
            guard let feed = feeds[side], let player = feed.session?.player else { continue }
            feed.recovery.observe(
                feed.number, player.reading, blocked: transport.busy || offset?.view?.busy == true, nowMs: now)
            if let routes, feed.recovery.sustained(nowMs: now) { routes.sustained(side) }
        }
    }

    // MARK: Commands

    func play() {
        cancelOffset(.play)
        intend(true, .userPlay)
        playAttached()
        changed?()
    }

    func pause() { pause(.userPause) }

    private func pause(_ reason: PlaybackHealthIntent) {
        cancelOffset(.pause)
        intend(false, reason)
        waiting = nil
        transport.pause()
        followDelay()
        savePositions(force: true)
        changed?()
    }

    /// Skips every feed by `deltaMs`, as far as they can together.
    func skip(_ deltaMs: Int64) -> FeedMove { move(.skip(deltaMs: deltaMs), drops: nil) { _ in .skip } }

    /// Returns the feeds to live: together, or each to its own live position
    /// when one fell out of its window.
    func goLive() -> FeedMove {
        move(.live, drops: .live) { .live(moved: $0.moved && paired, keepsOffset: $0.plan.keepsOffset) }
    }

    /// Back to the start: every feed by as much, or the replays beside a live
    /// feed alone. Their saved positions are forgotten.
    func startOver() -> FeedMove {
        let moved = startOverMovesReplays
            ? move(.replayStart, drops: .replayStartOver) {
                .replayStartOver(moved: $0.moved && paired, keepsOffset: $0.plan.keepsOffset)
            } : skip(-.max)
        if moved.moved || moved.plan.outcome == .noChange { positions.forget(selected) }
        return moved
    }

    /// `drops`: what the pair's offset is lost to when the feeds move by
    /// different amounts.
    private func move(
        _ movement: PairMoveKind, drops cause: PairOffsetBaselineDrop?, _ action: (FeedMove) -> FeedRetryBurstAction
    ) -> FeedMove {
        guard offset?.busy != true || buildingDelay != nil else { return .unavailable() }
        let move = transport.move(movement)
        followDelay()
        endRejoins(action(move))
        if let cause, move.moved, !move.plan.keepsOffset, let pair = transport.pair {
            offset?.note(.baselineDropped(cause: cause), pair: pair.id)
        }
        return move
    }

    /// Returns one live feed to its live position. The feeds play on once it
    /// is there.
    func returnToLive(_ side: FeedSide) {
        endRejoins(.backToLive)
        let before = transport.pair
        offset?.note(.skipStartup, pair: before?.id)
        // Nothing plays them if it fails, as after Pause.
        intend(false, .backToLive)
        transport.catchUp(side)
        followDelay()
        if let before, transport.pair?.id == before.id, transport.pair?.dispatches != before.dispatches {
            offset?.note(.baselineDropped(cause: .backToLive), pair: before.id)
        }
        changed?()
    }

    /// The automatic attempts stop, and a retried feed no longer joins the one
    /// that plays, if `action` ends that.
    func endRejoins(_ action: FeedRetryBurstAction) {
        guard feedRetryBurstCancelled(action: action) else { return }
        offset?.note(.burstsCancelled, pair: transport.pair?.id)
        for feed in feeds.values {
            feed.recovery.cancel()
            feed.rejoins = false
            feed.join = nil
        }
    }

    private func focusLost() {
        guard active else { return }
        cancelOffset(.focusLost)
        intend(false, .focusLoss)
        waiting = nil
        transport.focusLost()
        followDelay()
        for side in selected where transport.players[side]?.reading.sample?.playRequested == true {
            fail(side, .reason(.playerFailed))
        }
        changed?()
    }

    /// Both feeds at once: what AVPlayer does by itself when headphones are
    /// unplugged is its own feed's only.
    private func outputChanged(_ event: AudioOutputEvent) {
        guard active else { return }
        switch audioOutputAction(event: event, intent: intent) {
        case .keep: break
        case .hold: intend(false, .outputLoss)
        case .pause: pause(.outputLoss)
        }
    }

    func setGains(_ gains: ViewerMixGains) {
        self.gains = gains
        volumeFailed = !transport.setVolume(gains)
        changed?()
    }

    /// Ends every feed; the streams screen's line about it, if it has one.
    func stop(_ notice: PlaybackNotice) -> TachiaiCore.Text? {
        savePositions(force: true)
        active = false
        routes?.stop()
        intend(false, .stop)
        for side in selected { transport.set(nil, for: side) }
        for (side, feed) in feeds {
            if let session = feed.session {
                if !session.close() {
                    playersClosed = false
                    recordUnconfirmed(side)
                }
                feed.closes(session.routeClosed)
            }
            feed.session = nil
            feed.recovery.cancel()
            feed.waiting.cancel()
        }
        audio.lost = nil
        audio.outputChanged = nil
        audio.giveUp()
        recovery?.ended(playersClosed: playersClosed, routes: feeds.values.compactMap(\.closing), saving: positions.writes) {
            [diagnostics, wallMs] in diagnostics?.routesUnconfirmed(at: wallMs(), $0)
        }
        return playbackStoppedText(notice: notice, cleanupFailed: !playersClosed)
    }
}
