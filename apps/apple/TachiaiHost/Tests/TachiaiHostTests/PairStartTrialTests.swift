#if canImport(AVFoundation)
@testable import TachiaiHost
import XCTest

/// How evenly AVPlayer starts a pair (#1637), on this repository's own clips.
@MainActor
final class PairStartTrialTests: XCTestCase {
    func testFeedsStartTogether() async throws {
        let starts = await measure(rounds: 1, ways: [.joint]).starts
        XCTAssertEqual(starts.count, 20)
        // One start may meet a busy machine.
        let apart = starts.filter { $0.plannedMs == nil || abs($0.shiftMs) > 10 }
        XCTAssertLessThanOrEqual(apart.count, 1, "\(apart)")
    }

    /// The whole measurement, both ways, for `TEST_RUNNER_PAIR_START_ROUNDS`.
    func testBothWays() async throws {
        guard let rounds = ProcessInfo.processInfo.environment["PAIR_START_ROUNDS"].flatMap(Int.init), rounds > 0 else {
            throw XCTSkip("PAIR_START_ROUNDS is not set")
        }
        _ = await measure(rounds: rounds, ways: PairStartTrial.Way.allCases)
    }

    private func measure(rounds: Int, ways: [PairStartTrial.Way]) async -> PairStartTrial {
        let trial = PairStartTrial(report: nil)
        await trial.run(clips: TestMedia.directory, rounds: rounds, ways: ways)
        trial.finish()
        return trial
    }
}
#endif
