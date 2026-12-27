import Foundation
import TachiaiCore

/// One viewer's entries in the journals (Android's `PrototypeActivity` with its
/// `FailureReporter`): why a feed failed, how each feed played around that, and
/// a Timing step that did not end as asked.
@MainActor
public final class WatchDiagnostics {
    /// How one feed's player went on since its last record.
    private struct Health {
        let player: Int64?
        var tracker = nativePlaybackLivenessTracker()
        var last: PlaybackHealthRecord?
    }

    /// A Timing step, until its feeds are where they were sent.
    fileprivate struct Timing {
        let pair: Int64
        let kind: TimingFailureKind
        let deltaMs: Int64
        let beforeRevision: Int64
        var pending: FeedTransport.PendingTargets?
    }

    private let journals: Journals
    /// Ties the viewer's failures together; made up for this viewer alone.
    private let session = Journals.newId()
    private var health: [FeedSide: Health] = [:]
    fileprivate var timing: Timing?

    public init(_ journals: Journals) { self.journals = journals }

    fileprivate func failed(
        _ side: FeedSide, at wallMs: Int64, _ stage: FailureJournalStage, _ category: FailureJournalCategory = .none,
        cause: FailureJournalCategory? = nil, reason: FeedFailureReason? = nil
    ) {
        add(
            wallMs, stage, side == .a ? .a : .b, .main,
            FailureJournalFailure(category: category, causes: cause.map { [$0] } ?? [], frames: []), reason)
    }

    private func add(
        _ wallMs: Int64, _ stage: FailureJournalStage, _ slot: FailureJournalSlot, _ thread: FailureJournalThread,
        _ failure: FailureJournalFailure, _ reason: FeedFailureReason? = nil
    ) {
        journals.add(
            FailureJournalObservation(
                timestampMs: min(max(wallMs, 0), failureJournalLimits().timestampMs), sessionId: session, stage: stage,
                slot: slot, thread: thread, blocked: false, failure: failure, reason: reason))
    }

    /// A stream's quality default could not be saved.
    func qualityNotSaved(at wallMs: Int64, _ error: any Error) {
        add(
            wallMs, .qualitySettingsSave, .none, .worker,
            FailureJournalFailure(category: FailureJournalCategory(settings: error), causes: [], frames: []))
    }

    /// The viewer was stopped, and the end of its routes is not confirmed.
    func routesUnconfirmed(at wallMs: Int64, _ stage: FailureJournalStage) {
        add(wallMs, stage, .none, .main, FailureJournalFailure(category: .none, causes: [], frames: []))
    }

    /// What `sample`, taken now from the feed's player number `player`, shows
    /// of its progress. A new player starts afresh.
    fileprivate func observe(
        _ side: FeedSide, player: Int64?, _ sample: FeedPlaybackSample?
    ) -> NativePlaybackLivenessObservation {
        var health = health[side].flatMap { $0.player == player ? $0 : nil } ?? Health(player: player)
        let step = nativePlaybackLivenessObserve(
            tracker: health.tracker,
            sample: sample.map {
                NativePlaybackLivenessSample(
                    observedAtElapsedMs: $0.observedAtMs, sampleAgeMs: $0.sampleAgeMs, released: $0.released,
                    playWhenReady: $0.playWhenReady, playing: $0.playing, state: $0.activity.state, suppressionReason: 0,
                    error: $0.error, clockMs: $0.clockMs, liveClock: $0.liveClock, renderedFrames: nil, decoderGeneration: nil)
            })
        health.tracker = step.tracker
        self.health[side] = health
        return step.observation
    }

    /// Counters and ages that only go on are no reason for a record: they would
    /// push an earlier failure out while playback is fine.
    fileprivate func add(_ record: PlaybackHealthRecord, _ side: FeedSide) {
        var state = record
        state.timestampMs = 0
        state.reason = .sampleStateChanged
        state.player?.positionMs = nil
        state.player?.durationMs = nil
        state.player?.bufferedMs = nil
        state.player?.clockProgressAgeMs = nil
        state.transport?.ageMs = 0
        if record.reason == .sampleStateChanged, health[side]?.last == state { return }
        health[side]?.last = state
        journals.add(record)
    }

    fileprivate func add(_ evidence: TimingFailureEvidence) { journals.add(evidence) }
}

extension PlayerActivity {
    /// The journals name a player's state by Media3's number.
    fileprivate var state: Int32 {
        switch self {
        case .idle: 1
        case .buffering: 2
        case .ready: 3
        case .ended: 4
        }
    }
}

extension FeedPlayer {
    fileprivate func sample(nowMs: Int64) -> FeedPlaybackSample {
        let reading = reading
        return feedPlaybackSample(sample: reading.sample, ended: reading.ended, failed: failure != nil, nowMs: nowMs)
    }
}

extension Watch {
    // MARK: Failures

    /// The feed failed. A normal end, a stop and a wait for a show are none.
    func recordFailure(_ side: FeedSide, _ failure: FeedFailure, waits: Bool) {
        guard let diagnostics, let feed = feeds[side] else { return }
        switch failure.reason {
        case .stopped, .replayEnded, .broadcastEnded: return
        default: if waits { return }
        }
        // The request behind it, whose failure the feed's reason only sums up.
        let transport = feed.session?.evidence?.transport
        if let evidence = feed.session?.evidence {
            let stage: FailureJournalStage =
                switch (feed.session?.player, evidence.stage) {
                case (nil, _): feed.stream.isAbema ? .cachedAbemaSourcePrepare : .twitchPrepare
                case (_, .requestRead): .mediaRequestRead
                case (_, .requestOpen), (_, .other): .mediaRequestOpen
                }
            if let transport {
                diagnostics.failed(side, at: wallMs(), stage, failureJournalTransportCategory(transport: transport))
            } else if evidence.httpStatus != nil {
                diagnostics.failed(side, at: wallMs(), stage, failureJournalMediaCategory(failure: .httpRejected))
            }
        }
        if let category = feed.session?.refusedCategory {
            diagnostics.failed(side, at: wallMs(), .cachedAbemaSourcePrepare, category)
        }
        diagnostics.failed(
            side, at: wallMs(), .feedFailure, failure.startup.map { failureJournalStartupCategory(startup: $0) } ?? .none,
            cause: failure.startup == nil ? nil : transport.map { failureJournalTransportCategory(transport: $0) },
            reason: failure.reason)
    }

    /// The end of the feed's player, or of its route, is not confirmed.
    func recordUnconfirmed(_ side: FeedSide, _ stage: FailureJournalStage = .feedCleanupUnconfirmed) {
        diagnostics?.failed(side, at: wallMs(), stage)
    }

    // MARK: Playback health

    /// Records how the feed plays. The sampled reason adds a record only when
    /// more than counters changed.
    func recordHealth(_ side: FeedSide, _ reason: PlaybackHealthReason) {
        guard let diagnostics, let feed = feeds[side] else { return }
        let player = feed.session?.player
        let reading = player?.reading.sample
        let sample = player?.sample(nowMs: nowMs())
        let progress = diagnostics.observe(side, player: player == nil ? nil : feed.number, sample)
        let evidence = feed.session?.evidence
        diagnostics.add(
            PlaybackHealthRecord(
                timestampMs: max(wallMs(), 0), slot: side == .a ? .a : .b, reason: reason, health: progress.state, intent: intent,
                intentRevision: intentRevision, appDesiredPlaying: desiredPlaying, prepared: feed.prepared,
                retryRequested: reason == .retryRequested || reason == .autoRetryStarted, retrying: feed.retrying,
                timingBusy: transport.busy, offsetBusy: offset?.busy == true, barrierPending: false,
                player: sample.map {
                    // AVFoundation says nothing of suppression, and its error
                    // codes and frame counts are not the journal's.
                    PlaybackHealthPlayer(
                        sampleAgeMs: $0.sampleAgeMs, released: $0.released, playWhenReady: $0.playWhenReady, playing: $0.playing,
                        state: $0.activity.state, suppressionReason: 0, errorCode: nil, positionMs: reading?.positionMs,
                        durationMs: reading?.durationMs.flatMap { $0 >= 0 ? $0 : nil }, bufferedMs: reading?.bufferedMs,
                        clockProgressAgeMs: progress.clockProgressAgeMs, renderProgressAgeMs: nil, renderedFrames: nil,
                        droppedFrames: nil, decoderGeneration: nil)
                },
                transport: evidence?.transport.map {
                    PlaybackHealthTransport(ageMs: max(evidence?.ageMs ?? 0, 0), evidence: $0, stage: evidence?.stage.native)
                }), side)
    }

    // MARK: Timing

    /// Follows a step until it settled, or records it when it was refused.
    func followTiming(_ kind: TimingFailureKind, deltaMs: Int64, since pair: FeedTransport.Pair?, _ outcome: SeekOutcome) {
        guard let diagnostics, let pair else { return }
        let timing = WatchDiagnostics.Timing(
            pair: pair.id, kind: kind, deltaMs: deltaMs, beforeRevision: pair.settlement?.revision ?? 0,
            pending: transport.pendingTargets)
        switch outcome {
        case .requested: diagnostics.timing = transport.busy ? timing : nil
        case .noChange: break
        default: record(timing)
        }
    }

    /// The user ended the step.
    func dropTiming() { diagnostics?.timing = nil }

    /// Keeps where the feeds were sent, which is gone once they are there.
    func holdTimingTargets() {
        if let pending = transport.pendingTargets { diagnostics?.timing?.pending = pending }
    }

    /// Records a step that ended otherwise than asked. `failed`: one of its
    /// feeds just did.
    func finishTiming(failed: Bool = false) {
        guard let diagnostics, let timing = diagnostics.timing else { return }
        guard let pair = transport.pair, pair.id == timing.pair else { return diagnostics.timing = nil }
        guard failed || !transport.busy else { return }
        diagnostics.timing = nil
        let settled = pair.settlement
        if failed || settled?.revision != timing.beforeRevision + 1 || settled?.deltaMs != timing.deltaMs { record(timing) }
    }

    private func record(_ timing: WatchDiagnostics.Timing) {
        let limits = timingFailureJournalLimits()
        let targets = FeedSide.both.map { side in
            let reading = reading(side)?.sample
            let sample = transport.players[side]?.sample(nowMs: nowMs())
            let target = timing.pending?.targets.first { $0.side == side }
            var errorMs: Int64?
            if let target, let clock = sample?.clockMs, sample?.liveClock == target.liveClock {
                let (difference, overflow) = clock.subtractingReportingOverflow(target.targetClockMs)
                if !overflow { errorMs = difference }
            }
            return TimingFailureTarget(
                side: side == .a ? .a : .b, ownClockErrorMs: errorMs,
                elapsedMs: target == nil ? 0 : min(max(timing.pending?.elapsedMs ?? 0, 0), limits.maxElapsedMs),
                state: sample?.activity.state, positionMs: reading?.positionMs,
                durationMs: reading?.durationMs.flatMap { $0 >= 0 ? $0 : nil }, bufferedMs: reading?.bufferedMs,
                playing: reading?.playing, playWhenReady: reading?.playRequested, playingAd: reading?.playingAd)
        }
        diagnostics?.add(
            TimingFailureEvidence(kind: timing.kind, requestedDeltaMs: timing.deltaMs, targets: targets, outcome: .unconfirmed))
    }
}

extension MediaFailureStage {
    fileprivate var native: NativeFailureStage? {
        switch self {
        case .requestOpen: .mediaRequestOpen
        case .requestRead: .mediaRequestRead
        case .other: nil
        }
    }
}
