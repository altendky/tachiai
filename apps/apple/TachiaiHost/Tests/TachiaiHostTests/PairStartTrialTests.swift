#if canImport(AVFoundation)
@testable import TachiaiHost
import XCTest

/// How evenly AVPlayer starts a pair (#1637), on this repository's own clips.
@MainActor
final class PairStartTrialTests: XCTestCase {
    func testFeedsStartTogether() async throws {
        let trial = PairStartTrial(report: nil)
        await trial.run("replay", FeedMedia(address: TestMedia.replay, kind: .replay), rounds: 8)
        for _ in 1...6 {
            // The live clip is too short for more than one round.
            let server = try LiveServer(window: 30)
            await trial.run("live", FeedMedia(address: try await server.start(), kind: .live), rounds: 1)
            server.stop()
        }
        trial.finish()
        XCTAssertFalse(trial.starts.isEmpty)
    }
}
#endif
