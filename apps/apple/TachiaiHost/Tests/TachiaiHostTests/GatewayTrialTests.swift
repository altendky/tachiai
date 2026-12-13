#if os(iOS) || os(tvOS)
@testable import TachiaiHost
import XCTest

/// Runs the measurements of #1624 for the log. They are numbers to read, not
/// behaviour to hold the app to, so only their completion is checked.
@MainActor
final class GatewayTrialTests: XCTestCase {
    private static let media = URL(filePath: #filePath).deletingLastPathComponent()
        .appending(path: "../../../Phone/GatewayTrial").standardizedFileURL

    private func measure(_ names: String...) async {
        let trial = GatewayTrial(media: Self.media)
        await trial.run(names)
        XCTAssertTrue(trial.done)
        XCTAssertFalse(trial.lines.contains { $0.contains("FAILED") }, trial.lines.joined(separator: "\n"))
    }

    func testTheFarEnd() async { await measure("far") }
    #if os(iOS)
    // The iPhone's scheme leaves this one out, for the job's time limit.
    func testTheQualityPicked() async { await measure("quality") }
    #else
    func testTheWindow() async { await measure("direct", "window") }
    func testTheDistanceBehindLive() async { await measure("latency") }
    func testMemory() async { await measure("memory") }
    func testBreaks() async { await measure("breaks") }
    func testPauses() async { await measure("pause") }
    func testALostListener() async { await measure("listener") }
    #endif
}
#endif
