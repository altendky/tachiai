@testable import TachiaiHost
import TachiaiCore
import XCTest

/// The shared text recognizer (#1751) as the host reaches it: its library is
/// linked, its models are fetched only while Translate text in video is on,
/// and its speed check reads the synthetic frames when the models are at hand.
final class FrameTextRecognizerTests: XCTestCase {
    /// The Apple TV library has no ONNX Runtime and says so.
    func testMissingModelsFailToLoad() {
        #if os(tvOS)
        XCTAssertFalse(textRecognizerSupported())
        #else
        XCTAssertTrue(textRecognizerSupported())
        #endif
        XCTAssertThrowsError(
            try TextRecognizer(
                models: TextRecognizerModels(detection: "/nonexistent/detection.onnx", recognition: "/nonexistent/recognition.onnx"),
                options: TextRecognizerOptions(threads: 1, japaneseOnly: true))
        ) { error in
            #if os(tvOS)
            guard case .Unsupported? = error as? TextRecognizerError else { return XCTFail("\(error)") }
            #else
            guard case .ModelLoad? = error as? TextRecognizerError else { return XCTFail("\(error)") }
            #endif
        }
    }

    func testLinesAreScoredByCharacter() {
        let score = textLinesAccuracy(expected: ["横綱", "大の里"], recognized: ["横網", "大の", "里"])
        XCTAssertEqual(score.exact, 1)
        XCTAssertEqual(score.expected, 2)
        XCTAssertEqual(score.accuracy, 0.75, accuracy: 1e-9)
    }

    func testModelsAreNotFetchedWhileOff() async throws {
        let root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let models = FrameTextModels(root: root)
        let installed = await models.installed
        XCTAssertFalse(installed)
        do {
            try await models.install(enabled: false)
            XCTFail("installed while off")
        } catch FrameTextModels.Failure.notDue {}
        XCTAssertFalse(FileManager.default.fileExists(atPath: root.path))
    }

    /// The speed check on the Simulator, with the models already in
    /// `TEST_RUNNER_FRAME_TEXT_MODELS` (an Application Support-like folder
    /// holding `text-recognition-models/`), so nothing is downloaded.
    #if DEBUG && os(iOS)
    func testSpeedCheck() async throws {
        guard let folder = ProcessInfo.processInfo.environment["FRAME_TEXT_MODELS"], !folder.isEmpty else {
            throw XCTSkip("FRAME_TEXT_MODELS is not set")
        }
        let models = FrameTextModels(root: URL(filePath: folder))
        let installed = await models.installed
        try XCTSkipUnless(installed, "The models are not installed in FRAME_TEXT_MODELS")
        let collected = Collected()
        let check = FrameTextSpeedCheck(report: nil) { lines in collected.set(lines) }
        await check.run(media: TestMedia.directory, rounds: 1, models: models)
        let lines = collected.get()
        XCTAssertEqual(lines.last, "finished")
        XCTAssertFalse(lines.contains { $0.hasPrefix("ERROR") }, "\(lines)")
    }
    #endif
}

private final class Collected: @unchecked Sendable {
    private let lock = NSLock()
    private var lines: [String] = []

    func set(_ lines: [String]) { lock.withLock { self.lines = lines } }
    func get() -> [String] { lock.withLock { lines } }
}
