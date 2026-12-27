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

    /// Only the model session follows a redirect, and only from a model's own
    /// address to ModelScope's CDN; the app's other downloads still refuse
    /// every redirect.
    func testOnlyModelAddressesRedirectToTheCdn() async {
        let set = frameTextModelSet()
        let cdn = "https://cdn-lfs-cn-1.modelscope.cn/prod/lfs-objects/4d/97/x?filename=a.onnx&auth_key=1-0-0-ab"
        let models = FrameTextModelRedirects()
        let shared = NoRedirects()
        func redirect(shared useShared: Bool = false, from: String, to: String) async -> URLRequest? {
            let response = HTTPURLResponse(
                url: URL(string: from)!, statusCode: 302, httpVersion: nil, headerFields: ["Location": to])!
            let task = URLSession.shared.dataTask(with: URL(string: from)!)
            let request = URLRequest(url: URL(string: to)!)
            if useShared {
                return await shared.urlSession(
                    URLSession.shared, task: task, willPerformHTTPRedirection: response, newRequest: request)
            }
            return await models.urlSession(
                URLSession.shared, task: task, willPerformHTTPRedirection: response, newRequest: request)
        }
        for file in set.files {
            let followed = await redirect(from: file.url, to: cdn)
            XCTAssertEqual(followed?.url?.absoluteString, cdn)
            let refused = await redirect(shared: true, from: file.url, to: cdn)
            XCTAssertNil(refused)
        }
        let again = await redirect(from: cdn, to: cdn)
        XCTAssertNil(again)
        let other = await redirect(from: "https://firefox-settings-attachments.cdn.mozilla.net/main-workspace/x.bin", to: cdn)
        XCTAssertNil(other)
        let elsewhere = await redirect(from: set.files[0].url, to: "https://www.modelscope.cn/x")
        XCTAssertNil(elsewhere)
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
