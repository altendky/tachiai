#if canImport(AVFoundation)
@testable import TachiaiHost
import XCTest

/// How evenly AVPlayer starts a pair (#1637), on this repository's own clips.
@MainActor
final class PairStartTrialTests: XCTestCase {
    func testFeedsStartTogether() async throws {
        let starts = try await measure(rounds: 1, ways: [.joint]).starts
        XCTAssertEqual(starts.count, 10)
        // One start may meet a busy machine.
        let shifts = starts.map { abs($0.shiftMs) }.sorted()
        XCTAssertLessThan(shifts[shifts.count / 2], 10, "\(shifts)")
    }

    /// The whole measurement, both ways, for `TEST_RUNNER_PAIR_START_ROUNDS`.
    func testBothWays() async throws {
        guard let rounds = ProcessInfo.processInfo.environment["PAIR_START_ROUNDS"].flatMap(Int.init), rounds > 0 else {
            throw XCTSkip("PAIR_START_ROUNDS is not set")
        }
        _ = try await measure(rounds: rounds, ways: PairStartTrial.Way.allCases)
    }

    private func measure(rounds: Int, ways: [PairStartTrial.Way]) async throws -> PairStartTrial {
        let trial = PairStartTrial(report: nil)
        await trial.run("replay", FeedMedia(address: TestMedia.replay, kind: .replay), rounds: rounds, ways: ways)
        for _ in 1...rounds {
            // The live clip is too short for more than one round.
            let server = try LiveServer(window: 30)
            await trial.run("live", FeedMedia(address: try await server.start(), kind: .live), rounds: 1, ways: ways)
            server.stop()
        }
        trial.finish()
        return trial
    }
}
#endif
