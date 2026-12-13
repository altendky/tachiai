import TachiaiCore

/// Play and Pause over the prepared feeds: the pair, or the one that is ready
/// (Android's `PrototypePlaybackController` and `NativeMixedPair`). The steps
/// of a Play, its checks and the Status line are the core's (`playNext`).
@MainActor
final class FeedTransport {
    private(set) var players: [FeedSide: any FeedPlayer] = [:]
    private(set) var status: ViewerStatus = .noPlayableFeeds

    private let paired: Bool
    /// Playback is wanted and may run.
    private let allowed: () -> Bool
    /// Takes the device's audio for playback; whether it was given.
    private let acquireFocus: () -> Bool

    init(paired: Bool, allowed: @escaping () -> Bool, acquireFocus: @escaping () -> Bool) {
        self.paired = paired
        self.allowed = allowed
        self.acquireFocus = acquireFocus
    }

    var playingRequested: Bool { players.values.contains { $0.reading.sample?.playRequested == true } }

    private var mode: ViewerTransportMode {
        viewerTransportMode(paired: paired, readyA: players[.a] != nil, readyB: players[.b] != nil)
    }

    private var samples: [FeedSample] {
        FeedSide.both.compactMap { side in players[side].map { FeedSample(side: side, sample: $0.reading.sample) } }
    }

    /// Attaches a prepared feed's player, or detaches it. The other feed
    /// plays on.
    func set(_ player: (any FeedPlayer)?, for side: FeedSide) {
        guard players[side] !== player else { return }
        _ = players[side]?.setPlaying(false)
        players[side] = player
        status = viewerTransportModeStatus(mode: mode, playing: playingRequested)
    }

    /// Plays every attached feed. `retire` fails a live feed that fell out of
    /// its window and says whether playback goes on without it.
    func play(retire: (FeedSide) -> Bool) -> Bool {
        var owned = players
        func current() -> Bool { owned.count == players.count && owned.allSatisfy { players[$0] === $1 } }
        var update = playNext(
            state: nil,
            event: .start(mode: mode, admitted: allowed(), busy: false, checkLiveWindow: true, isolates: true))
        while true {
            if let line = update.status { status = line }
            let event: PlayEvent
            switch update.action {
            case .cancelPending, .pause:
                let held = pause()
                event = update.action == .pause ? .paused(held: held) : .canceled(held: held)
            case .read:
                event = .read(feeds: samples)
            case .admit:
                event = .admitted(current: current(), admitted: allowed())
            case .seek(let side, let targetMs):
                let plan = players[side]?.seek(toMs: targetMs) ?? .unavailable
                event = .sought(outcome: plan.outcome, targetMs: plan.targetMs, current: current(), admitted: allowed())
            case .isolate(let side):
                let goesOn = retire(side)
                owned[side] = nil
                event = .isolated(isolated: goesOn && allowed() && current(), remaining: !players.isEmpty)
            case .restart:
                return play(retire: retire)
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
            allowed() && rejoinReady(replacement: player.reading.sample, peer: peer.reading.sample)
        }
        guard ready(), acquireFocus(), ready(), player.setPlaying(true) else { return false }
        status = .feedRejoined
        return true
    }

    @discardableResult
    func pause() -> Bool {
        let held = !players.values.map { $0.setPlaying(false) }.contains(false)
        let scope = viewerTransportOffer(mode: mode).scope
        status = held ? .paused : .pauseRefused(scope: scope)
        return held
    }

    /// Another app took the device's audio.
    func focusLost() {
        let held = pause()
        status = .focusLost(scope: viewerTransportOffer(mode: mode).scope, held: held)
    }

    /// Asks every attached feed for its gain; whether all accepted.
    func setVolume(_ gains: ViewerMixGains) -> Bool {
        !players.map { side, player in player.setVolume(side == .a ? gains.a : gains.b) }.contains(false)
    }
}
