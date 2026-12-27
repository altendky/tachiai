import TachiaiCore
@testable import TachiaiHost
import XCTest

@MainActor
final class ViewerStatusPanelTests: XCTestCase {
    func testItShowsThePairsStatusRoutesAndQuality() async throws {
        let viewer = FakeViewer.playingPair()
        viewer.player("One").quality = avPlayerQuality(
            reading: AvPlayerQualityReading(
                playing: [
                    AvPlayerFormat(
                        kind: .video, codec: "avc1", width: 1_280, height: 720, channelCount: nil, sampleRateHz: nil)
                ], variants: [], indicatedBps: 3_000_000, observedBps: 9_000_000, renditions: [],
                videoRequest: QualityRequest(track: nil), audioRequest: QualityRequest(track: nil)))
        XCTAssertNil(viewer.model.status)
        XCTAssertTrue(viewer.model.controls.menu.contains { $0.action == .status && $0.enabled })
        viewer.model.choose(.status)
        let status = try XCTUnwrap(viewer.model.status)
        let lines = status.details.split(separator: "\n").map(String.init)
        XCTAssertEqual(Array(lines[1...6]), [
            "Requested A relative to B: 0.0 s (not measured).", "A route: System network", "B route: System network", "A quality:",
            "Video: 1280×720 AVC 3000 kb/s; audio: unavailable", "Bandwidth estimate: 9000 kb/s.",
        ])
        XCTAssertFalse(status.details.contains("B quality:"))
        XCTAssertEqual(status.spoken, "Playback status: \(status.details)")
        XCTAssertEqual(status.copied, "\(status.details)\n\(status.note)")

        // It follows the viewer, which shows no notice of what it shows.
        viewer.player("Two").quality = viewer.player("One").quality
        viewer.tick(after: viewerNoticeTiming().shownMs)
        XCTAssertTrue(viewer.model.status?.details.contains("\nB quality:\nVideo: 1280×720 AVC") == true)
        viewer.model.playOrPause()
        XCTAssertNotEqual(viewer.model.status?.details, status.details)
        XCTAssertNil(viewer.model.notice)
        viewer.model.toggle(.status)
        XCTAssertNil(viewer.model.status)
    }
}
