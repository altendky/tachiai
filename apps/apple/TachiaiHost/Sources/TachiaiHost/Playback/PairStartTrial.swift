#if DEBUG && canImport(AVFoundation)
import AVFoundation
import TachiaiCore

/// Measures how far two feeds shift from where they were held once they play
/// on (#1637), each starting by itself and both at one moment. It runs in the
/// Simulator's tests and, unattended, on a phone, and writes only numbers.
@MainActor
public final class PairStartTrial {
    public enum Way: String, CaseIterable, Sendable {
        case apart
        case joint
    }

    /// What both feeds of a pair play.
    private enum Clip: String, CaseIterable {
        /// A replay from a file.
        case replay
        /// A finished recording over HLS, as replays come.
        case recording
        /// A live stream over HLS.
        case live
        /// The same through the app's gateway, as it plays live feeds.
        case gateway

        var kind: FeedPlaybackKind {
            switch self {
            case .replay, .recording: .replay
            case .live, .gateway: .live
            }
        }
    }

    /// What is done to the pair before it plays.
    private enum Move: String, CaseIterable {
        case open
        case pause
        case skip
        case step
        case stepBack
    }

    /// One start: when each feed's clock ran, counted from where it was told
    /// to play, and how far A then moved ahead of B.
    struct Start {
        let name: String
        let aMs: Double
        let bMs: Double
        /// When both should have, if they were given one time.
        let plannedMs: Double?
        /// The same a second later, when the player waits by itself again.
        let laterMs: Double
        var shiftMs: Double { bMs - aMs }
        /// A feed's clock is further ahead than it can be by its time, which a
        /// shift does not show when both are.
        var early: Bool { plannedMs.map { min(aMs, bMs) < $0 - 20 } ?? false }
    }

    /// The pair that is being measured, A first.
    public var videos: [AVPlayer] { FeedSide.both.compactMap { players[$0]?.player } }
    public private(set) var lines: [String] = []
    public private(set) var done = false
    /// Called when anything above changed.
    public var changed: (() -> Void)?
    private(set) var starts: [Start] = []

    private let report: URL?
    private var players: [FeedSide: AVFeedPlayer] = [:]
    private var transport: FeedTransport!
    private let began = ContinuousClock.now

    /// Writes its lines to `report` as they come.
    public init(report: URL?) {
        self.report = report
        line(
            "clip way move: shift in ms, shift a second later, by the streams' clocks, when A's and B's ran and "
                + "should have, how far A's moved before that, the sound's delay")
    }

    /// Plays two of each clip in the directory `clips` `rounds` times each way,
    /// in turn, as both ways then meet the same conditions.
    public func run(clips: URL, rounds: Int, ways: [Way] = Way.allCases) async {
        for clip in Clip.allCases {
            for round in 1...rounds {
                for way in ways {
                    let name = "\(clip.rawValue) \(way.rawValue)"
                    do { try await measure(clip, from: clips, way, name) } catch {
                        line("\(name) round \(round) stopped: \(describe())")
                    }
                    close()
                }
            }
        }
    }

    /// Sums up what was measured.
    public func finish() {
        for name in Set(starts.map(\.name)).sorted() {
            let starts = starts.filter { $0.name == name }
            let shifts = starts.map(\.shiftMs).sorted()
            let sizes = shifts.map(abs).sorted()
            line(
                "SUMMARY \(name): \(shifts.count) starts, shift \(ms(shifts.first!)) to \(ms(shifts.last!)), "
                    + "size median \(ms(sizes[sizes.count / 2])) most \(ms(sizes.last!)), "
                    + "\(starts.filter(\.early).count) early, \(starts.filter { $0.plannedMs == nil }.count) without one time")
        }
        done = true
        line("finished")
    }

    private func line(_ text: String) {
        lines.append(text)
        print("PAIRSTART \(text)")
        if let report { try? Data((lines.joined(separator: "\n") + "\n").utf8).write(to: report, options: .atomic) }
        changed?()
    }

    private nonisolated func ms(_ value: Double) -> String { String(Int(value.rounded())) }

    private func describe() -> String {
        FeedSide.both.map { side in
            let sample = players[side]?.reading.sample
            return "\(side.letter) ready \(sample?.ready == true) playing \(sample?.playing == true)"
        }.joined(separator: ", ") + ", busy \(transport?.busy == true)"
    }

    private func close() {
        players.values.forEach { _ = $0.close() }
        players = [:]
        transport = nil
        changed?()
    }

    private struct TookTooLong: Error {}

    private func wait(_ condition: () -> Bool) async throws {
        let end = ContinuousClock.now + .seconds(20)
        while !condition() {
            guard ContinuousClock.now < end, players.values.allSatisfy({ $0.failure == nil }) else { throw TookTooLong() }
            try await Task.sleep(for: .milliseconds(5))
            transport.poll()
        }
    }

    private func both(_ holds: (TimingSample) -> Bool) -> Bool {
        FeedSide.both.allSatisfy { players[$0]?.reading.sample.map(holds) ?? false }
    }

    private func measure(_ clip: Clip, from clips: URL, _ way: Way, _ name: String) async throws {
        // The live clip is too short for more than one pair.
        let server = clip == .replay ? nil : try LiveServer(clips: clips, window: 30)
        defer { server?.stop() }
        let live = try await server?.start()
        func media() async throws -> FeedMedia {
            guard let server, let live else {
                return FeedMedia(address: clips.appending(path: "replay.mp4"), kind: clip.kind)
            }
            guard clip == .gateway else {
                return FeedMedia(address: clip == .live ? live : server.recording, kind: clip.kind)
            }
            let gateway = LiveGateway(live) { address, _ in address.host == live.host && address.port == live.port }
            return FeedMedia(address: try await gateway.start(), kind: clip.kind, gateway: gateway)
        }
        let joint = way == .joint ? JointStart() : nil
        transport = FeedTransport(
            paired: true, nowMs: { [began] in Int64((ContinuousClock.now - began) / .milliseconds(1)) }, allowed: { true },
            acquireFocus: { true })
        for side in FeedSide.both {
            let player = AVFeedPlayer(try await media(), joint: joint)
            _ = player.setVolume(0)
            // The viewer reads every feed whenever one changed.
            player.changed = { [weak self] in self?.players.values.forEach { _ = $0.reading } }
            players[side] = player
        }
        changed?()
        try await wait { both(\.ready) }
        let end = players[.a]?.reading.sample?.durationMs ?? 0
        for (side, back) in [(FeedSide.a, Int64(8_000)), (.b, 14_000)] {
            _ = players[side]?.seek(toMs: clip.kind == .live ? end - back : back)
        }
        try await wait { both(\.ready) }
        for side in FeedSide.both { transport.set(players[side], for: side) }
        for move in Move.allCases {
            switch move {
            case .open:
                _ = transport.play { _ in false }
            case .pause:
                transport.pause()
                try await wait { both { !$0.playRequested && $0.ready } }
                _ = transport.play { _ in false }
            case .skip:
                _ = transport.move(.skip(deltaMs: clip.kind == .live ? -2_000 : 10_000))
            case .step:
                _ = transport.adjust(.nudge(deltaMs: -1_000))
            case .stepBack:
                _ = transport.adjust(.nudge(deltaMs: 1_000))
            }
            try await wait { !transport.busy }
            // The feeds were told to play in this very turn.
            let measured = try await start("\(name) \(move.rawValue)")
            starts.append(measured)
        }
    }

    /// Both players' times at one moment.
    private func times() -> (a: Double, b: Double) {
        let (a, b) = (players[.a]!.player, players[.b]!.player)
        let (first, other, last) = (a.currentTime().seconds, b.currentTime().seconds, a.currentTime().seconds)
        return ((first + last) / 2 * 1000, other * 1000)
    }

    /// How far A is ahead of B by the streams' own clocks.
    private func dates() -> Double? {
        guard let a = players[.a]?.player.currentItem?.currentDate(), let b = players[.b]?.player.currentItem?.currentDate()
        else { return nil }
        return a.timeIntervalSince(b) * 1000
    }

    private func start(_ name: String) async throws -> Start {
        let (a, b) = (players[.a]!, players[.b]!)
        let (held, heldDates, toldS) = (times(), dates(), a.hostNowS)
        /// When each clock ran: what passed less what it played.
        func started() -> (a: Double, b: Double) {
            let (now, passed) = (times(), (a.hostNowS - toldS) * 1000)
            return (passed - (now.a - held.a), passed - (now.b - held.b))
        }
        var movedBefore = 0.0
        try await wait {
            let now = times()
            if let time = a.sharedStartS, a.hostNowS < time { movedBefore = now.a - held.a }
            return now.a - held.a > 300 && now.b - held.b > 300
        }
        let first = started()
        let planned = a.sharedStartS == b.sharedStartS ? a.sharedStartS.map { ($0 - toldS) * 1000 } : nil
        try await Task.sleep(for: .seconds(1))
        let (later, laterDates) = (started(), dates())
        // Whether the content moved or only the player's count of it.
        let moved = heldDates.flatMap { held in laterDates.map { $0 - held } }
        let start = Start(name: name, aMs: first.a, bMs: first.b, plannedMs: planned, laterMs: later.b - later.a)
        line(
            "\(name): \(ms(start.shiftMs)), \(ms(start.laterMs)), \(moved.map(ms) ?? "-"), "
                + "\(ms(start.aMs)) \(ms(start.bMs)) \(planned.map(ms) ?? "-"), \(ms(movedBefore)), "
                + "\(ms(AVAudioSession.sharedInstance().outputLatency * 1000))\(start.early ? " EARLY" : "")")
        return start
    }
}
#endif
