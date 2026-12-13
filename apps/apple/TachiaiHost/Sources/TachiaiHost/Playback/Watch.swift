import TachiaiCore

/// The device's audio, which the feeds play through together.
@MainActor
public protocol PlaybackAudio: AnyObject {
    /// Takes the device's audio for playback; whether it was given.
    func acquire() -> Bool
    func giveUp()
    /// Called when another app takes it.
    var lost: (() -> Void)? { get set }
}

/// The chosen streams from Watch until playback stops (Android's
/// `PrototypeActivity`): each feed is prepared on its own, plays as soon as
/// it is ready, and fails without stopping the other. The host calls `tick`
/// at the core's cadence. Nothing here draws.
@MainActor
public final class Watch {
    /// One chosen stream and what became of it.
    private final class Feed {
        let stream: ChosenStream
        var session: (any FeedSession)?
        var startedMs: Int64 = 0
        /// When the move to a live feed's live position was asked for.
        var liveMoveMs: Int64?
        var prepared = false
        var failure: FeedFailure?
        /// A retried feed that joins the one the user kept watching.
        var rejoins = false

        init(_ stream: ChosenStream) {
            self.stream = stream
        }
    }

    public let streams: ChosenStreams
    public var paired: Bool { feeds.count == 2 }
    /// Called when anything shown may have changed.
    var changed: (() -> Void)?
    /// Playback ended by itself with the notice the streams screen shows.
    var ended: ((PlaybackNotice) -> Void)?

    private let open: @MainActor (ChosenStream) -> any FeedSession
    private let audio: any PlaybackAudio
    private let nowMs: () -> Int64
    private let limits = playbackLimits()
    private var feeds: [FeedSide: Feed]
    private var active = false
    /// The feeds should play: at the start, and from Play until Pause.
    private var desiredPlaying = false
    /// The status Play waits with, in place of the transport's.
    private var waiting: ViewerStatus?
    private var gains = viewerMixGains(mix: viewerMixDefault(), paired: true)
    private(set) var volumeFailed = false
    private var authorizationMs: Int64 = 0
    private var checkingAuthorization = false
    private lazy var transport = FeedTransport(
        paired: feeds.count == 2, nowMs: nowMs,
        allowed: { [unowned self] in active && desiredPlaying },
        acquireFocus: { [unowned self] in audio.acquire() })

    public init(
        _ streams: ChosenStreams, audio: any PlaybackAudio, nowMs: @escaping () -> Int64,
        open: @escaping @MainActor (ChosenStream) -> any FeedSession
    ) {
        self.streams = streams
        self.audio = audio
        self.nowMs = nowMs
        self.open = open
        feeds = [:]
        for side in FeedSide.both { feeds[side] = streams[side].map(Feed.init) }
    }

    // MARK: What the viewer shows

    var selected: [FeedSide] { FeedSide.both.filter { feeds[$0] != nil } }

    func label(_ side: FeedSide) -> String {
        feeds[side]?.stream.label(side) ?? viewerFeedLabel(feed: side.letter, sourceLabel: nil)
    }

    var requestedPlaying: Bool { transport.playingRequested }

    /// A skip, Live, Start over or Back to live holds the feeds.
    var busy: Bool { transport.busy }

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
        startOverMovesOnlyReplays(feeds: selected.compactMap { feeds[$0]?.stream.playback == .live ? .live : .replay })
    }

    /// The feed plays live, which Back to live may return.
    func live(_ side: FeedSide) -> Bool {
        pane(side).message == nil && transport.players[side]?.reading.sample?.live == true
    }

    func canReturnToLive(_ side: FeedSide) -> Bool {
        guard live(side), !busy, case .requested = liveCatchUpPlan(feeds: transport.samples, side: side) else { return false }
        return true
    }

    /// The feed's player, for its picture.
    func player(_ side: FeedSide) -> (any FeedPlayer)? { feeds[side]?.session?.player }

    func pane(_ side: FeedSide) -> FeedPane {
        let feed = feeds[side]
        return feedPane(
            input: FeedPaneInput(
                routeNotice: nil, routeMoving: false, accountCheck: nil, waiting: nil, canRetry: canRetry(side),
                retrying: false, recovery: FeedPaneRecovery(attempt: nil, pending: false, exhausted: false),
                failure: feed?.failure, notAiringCheckedAtEpochMs: nil, accountFailure: false,
                prepared: feed?.prepared ?? false, resumeTargetMs: nil))
    }

    // MARK: Running

    func start() {
        guard !active else { return }
        active = true
        desiredPlaying = true
        audio.lost = { [weak self] in self?.focusLost() }
        for side in selected { prepare(side) }
        changed?()
    }

    private func prepare(_ side: FeedSide) {
        guard let feed = feeds[side] else { return }
        let session = open(feed.stream)
        feed.session = session
        feed.startedMs = nowMs()
        feed.liveMoveMs = nil
        feed.prepared = false
        feed.failure = nil
        session.changed = { [weak self] in self?.tick() }
        session.prepare()
    }

    /// Looks at every feed, as Android's viewer tick does: failures, ends, the
    /// next preparation step, then Play once every attached feed is ready.
    public func tick() {
        guard active else { return }
        for side in selected {
            guard let feed = feeds[side], let session = feed.session else { continue }
            let reading = session.player?.reading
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
        transport.poll()
        playWhenReady()
        checkAuthorization()
        changed?()
    }

    private func advance(_ side: FeedSide, _ feed: Feed, _ session: any FeedSession, _ sample: TimingSample?) {
        let now = nowMs()
        if sample == nil, now - feed.startedMs >= Int64(limits.preparationMs) {
            return fail(side, .reason(.preparationTimeout))
        }
        let step = feedPrepareStep(
            input: FeedPrepareInput(
                replaySlot: feed.stream.playback == .replay, sample: sample, positionsLoading: false,
                resumeTargetMs: nil, resumeStatus: nil, liveCatchUpStarted: feed.liveMoveMs != nil,
                liveCatchUpExpired: feed.liveMoveMs.map { now - $0 >= Int64(limits.liveCatchUpMs) } ?? false))
        switch step {
        case .wait:
            break
        case .fail(let reason):
            fail(side, .reason(reason))
        case .seekResume(let targetMs):
            move(side, step, session.player?.seek(toMs: targetMs))
        case .seekLiveDefault:
            feed.liveMoveMs = now
            move(side, step, session.player?.seekLiveDefault())
        case .prepared:
            feed.prepared = true
            // It joins a feed that kept playing, also after Back to live.
            if feed.rejoins, requestedPlaying { desiredPlaying = true }
            transport.set(session.player, for: side)
            volumeFailed = !transport.setVolume(gains)
        }
    }

    private func move(_ side: FeedSide, _ step: FeedPrepareStep, _ plan: SeekPlan?) {
        let plan = plan ?? .unavailable
        if let reason = feedPrepareSeekFailure(step: step, outcome: plan.outcome, targetMs: plan.targetMs) {
            fail(side, .reason(reason))
        }
    }

    private func playWhenReady() {
        let samples = transport.players.values.map(\.reading.sample)
        guard desiredPlaying, !busy, !samples.isEmpty,
            samples.allSatisfy({ $0.map { $0.ready && !$0.playingAd } ?? false }),
            samples.contains(where: { $0?.playRequested != true })
        else { return }
        playAttached()
    }

    private func playAttached() {
        waiting = nil
        guard !transport.players.isEmpty else { return }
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
        }
        if !played { desiredPlaying = false }
    }

    private func checkAuthorization() {
        let now = nowMs()
        let playing = selected.filter { feeds[$0]?.prepared == true }
        guard !checkingAuthorization, !playing.isEmpty, now - authorizationMs >= Int64(limits.authorizationPollMs) else { return }
        authorizationMs = now
        checkingAuthorization = true
        let sessions = playing.compactMap { side in feeds[side]?.session.map { (side, $0) } }
        Task { [weak self] in
            for (side, session) in sessions where await !session.authorized() {
                guard let self, let feed = feeds[side], feed.session === session else { continue }
                fail(side, .reason(authorizationLostReason(provider: feed.stream.service)))
            }
            self?.checkingAuthorization = false
        }
    }

    // MARK: Failures

    private func canRetry(_ side: FeedSide) -> Bool {
        feedRetryAvailable(
            availability: FeedRetryAvailability(
                playbackActive: active, routeHeld: true, routesExhausted: false, failure: feeds[side]?.failure))
    }

    private func fail(_ side: FeedSide, _ failure: FeedFailure) {
        guard let feed = feeds[side], feed.failure == nil else { return }
        feed.failure = failure
        feed.prepared = false
        feed.rejoins = false
        waiting = nil
        transport.set(nil, for: side)
        let closed = feed.session?.close() ?? true
        feed.session = nil
        let plan = feedViewerPlan(
            input: FeedViewerInput(
                feeds: selected.map { side in
                    let failure = feeds[side]?.failure
                    return FeedViewerFeed(
                        failed: failure != nil, recoveryOffered: failure.map { feedRecoveryAction(failure: $0) != nil } ?? false,
                        waiting: false)
                }, cleanupUnconfirmed: !closed, routeSwitching: false))
        if let running = plan.failRunning {
            for other in selected where feeds[other]?.failure == nil { fail(other, running) }
        }
        if transport.players.isEmpty { audio.giveUp() }
        changed?()
        if let notice = plan.stop, active { ended?(notice) }
    }

    /// The failed pane's button.
    func retry(_ side: FeedSide) {
        guard let feed = feeds[side] else { return }
        let plan = feedRetryPlan(
            request: FeedRetryRequest(
                origin: .pane, failure: feed.failure, waiting: false, retryAvailable: canRetry(side), routeMoving: false,
                retrying: false))
        guard case .reopen = plan else { return }
        feed.rejoins = transport.players[side.other]?.reading.sample?.playRequested == true
        prepare(side)
        changed?()
    }

    // MARK: Commands

    func play() {
        desiredPlaying = true
        playAttached()
        changed?()
    }

    func pause() {
        desiredPlaying = false
        endRejoins(.pause)
        waiting = nil
        transport.pause()
        changed?()
    }

    /// Skips every feed by `deltaMs`, as far as they can together.
    func skip(_ deltaMs: Int64) -> FeedMove { move(.skip(deltaMs: deltaMs)) { _ in .skip } }

    /// Returns the feeds to live: together, or each to its own live position
    /// when one fell out of its window.
    func goLive() -> FeedMove {
        move(.live) { .live(moved: $0.moved && paired, keepsOffset: $0.plan.keepsOffset) }
    }

    /// Back to the start: every feed by as much, or the replays beside a live
    /// feed alone.
    func startOver() -> FeedMove {
        guard startOverMovesReplays else { return skip(-.max) }
        return move(.replayStart) { .replayStartOver(moved: $0.moved && paired, keepsOffset: $0.plan.keepsOffset) }
    }

    private func move(_ movement: PairMoveKind, _ action: (FeedMove) -> FeedRetryBurstAction) -> FeedMove {
        let move = transport.move(movement)
        endRejoins(action(move))
        return move
    }

    /// Returns one live feed to its live position. The feeds play on once it
    /// is there.
    func returnToLive(_ side: FeedSide) {
        // Nothing plays them if it fails, as after Pause.
        desiredPlaying = false
        endRejoins(.backToLive)
        transport.catchUp(side)
        changed?()
    }

    /// A retried feed no longer joins the one that plays, if `action` ends
    /// that.
    private func endRejoins(_ action: FeedRetryBurstAction) {
        guard feedRetryBurstCancelled(action: action) else { return }
        for feed in feeds.values { feed.rejoins = false }
    }

    private func focusLost() {
        guard active else { return }
        desiredPlaying = false
        endRejoins(.focusLost)
        waiting = nil
        transport.focusLost()
        for side in selected where transport.players[side]?.reading.sample?.playRequested == true {
            fail(side, .reason(.playerFailed))
        }
        changed?()
    }

    func setGains(_ gains: ViewerMixGains) {
        self.gains = gains
        volumeFailed = !transport.setVolume(gains)
        changed?()
    }

    /// Ends every feed; the streams screen's line about it, if it has one.
    func stop(_ notice: PlaybackNotice) -> TachiaiCore.Text? {
        active = false
        desiredPlaying = false
        for side in selected { transport.set(nil, for: side) }
        var confirmed = true
        for feed in feeds.values {
            if let session = feed.session, !session.close() { confirmed = false }
            feed.session = nil
        }
        audio.lost = nil
        audio.giveUp()
        return playbackStoppedText(notice: notice, cleanupFailed: !confirmed)
    }
}
