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
        /// The same a second later, when the player waits by itself again.
        let laterMs: Double
        /// That shift on the streams' own clocks, if they have one: it tells
        /// whether the content moved or only the player's count of it.
        let laterDatesMs: Double?
        var shiftMs: Double { bMs - aMs }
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
        line("clip way move: shift in ms, shift a second later, by the streams' clocks, when A's and B's ran")
    }

    /// Plays two of a clip `rounds` times each way, in turn, as both ways then
    /// meet the same conditions.
    public func run(_ clip: String, _ media: FeedMedia, rounds: Int, ways: [Way] = Way.allCases) async {
        for round in 1...rounds {
            for way in ways {
                do { try await measure(media, way, "\(clip) \(way.rawValue)") } catch {
                    line("\(clip) \(way.rawValue) round \(round) stopped: \(describe())")
                }
                close()
            }
        }
    }

    /// Sums up what was measured.
    public func finish() {
        for name in Set(starts.map(\.name)).sorted() {
            let shifts = starts.filter { $0.name == name }.map(\.shiftMs).sorted()
            let sizes = shifts.map(abs).sorted()
            line(
                "SUMMARY \(name): \(shifts.count) starts, shift \(ms(shifts.first!)) to \(ms(shifts.last!)), "
                    + "size median \(ms(sizes[sizes.count / 2])) most \(ms(sizes.last!))")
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

    private func measure(_ media: FeedMedia, _ way: Way, _ name: String) async throws {
        let joint = way == .joint ? JointStart() : nil
        transport = FeedTransport(
            paired: true, nowMs: { [began] in Int64((ContinuousClock.now - began) / .milliseconds(1)) }, allowed: { true },
            acquireFocus: { true })
        for side in FeedSide.both { players[side] = AVFeedPlayer(media, joint: joint) }
        players.values.forEach { _ = $0.setVolume(0) }
        changed?()
        try await wait { both(\.ready) }
        let end = players[.a]?.reading.sample?.durationMs ?? 0
        for (side, back) in [(FeedSide.a, Int64(8_000)), (.b, 14_000)] {
            _ = players[side]?.seek(toMs: media.kind == .live ? end - back : back)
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
                _ = transport.move(.skip(deltaMs: media.kind == .live ? -2_000 : 10_000))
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
        let (held, heldDates, told) = (times(), dates(), ContinuousClock.now)
        /// When each clock ran: what passed less what it played.
        func started() -> (a: Double, b: Double) {
            let (now, passed) = (times(), (ContinuousClock.now - told) / .milliseconds(1))
            return (passed - (now.a - held.a), passed - (now.b - held.b))
        }
        try await wait {
            let now = times()
            return now.a - held.a > 300 && now.b - held.b > 300
        }
        let first = started()
        try await Task.sleep(for: .seconds(1))
        let (later, laterDates) = (started(), dates())
        let moved = heldDates.flatMap { held in laterDates.map { $0 - held } }
        let start = Start(name: name, aMs: first.a, bMs: first.b, laterMs: later.b - later.a, laterDatesMs: moved)
        line(
            "\(name): \(ms(start.shiftMs)), \(ms(start.laterMs)), \(moved.map(ms) ?? "-"), "
                + "\(ms(start.aMs)) \(ms(start.bMs))")
        return start
    }
}
#endif
