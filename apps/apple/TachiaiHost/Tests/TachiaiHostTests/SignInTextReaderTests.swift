import CoreGraphics
import Foundation
import TachiaiCore
@testable import TachiaiHost
import XCTest

/// Translating a provider's sign-in page (#1936) with a synthetic page and a
/// stand-in recognizer and translator: never a provider's login page. The
/// core's own tests cover its rules.
@MainActor
final class SignInTextReaderTests: XCTestCase {
    private let keys = FakeKeys()
    private var directory: URL!
    private var records: RecordStore!

    override func setUp() async throws {
        directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        records = RecordStore(directory: directory, keys: keys)
    }

    override func tearDown() async throws {
        try? FileManager.default.removeItem(at: directory)
    }

    // MARK: The checkbox

    func testTheCheckboxIsOffTheFirstTimeThenRemembered() async throws {
        let first = ProviderTextTranslation(records: records, engine: { SignInFakeEngine() })
        first.refreshSignIn()
        await first.settled()
        XCTAssertFalse(first.signInTranslate)
        first.setSignInTranslate(true)
        XCTAssertTrue(first.signInTranslate)
        await first.settled()

        // Another start of the app reads what this device last chose.
        let later = ProviderTextTranslation(records: records, engine: { SignInFakeEngine() })
        later.refreshSignIn()
        await later.settled()
        XCTAssertTrue(later.signInTranslate)
        later.setSignInTranslate(false)
        await later.settled()

        let again = ProviderTextTranslation(records: records, engine: { SignInFakeEngine() })
        again.refreshSignIn()
        await again.settled()
        XCTAssertFalse(again.signInTranslate)
    }

    // MARK: Pictures

    func testAPictureIsDrawnAtTheCaptureSize() throws {
        let image = try XCTUnwrap(Self.image(width: 390, height: 700, level: 200))
        let frame = try XCTUnwrap(FrameTextPixels(image, width: 780, height: 1400))
        XCTAssertEqual(frame.data.count, 780 * 1400 * 4)
        let middle = (700 * 780 + 390) * 4
        XCTAssertEqual(Array(frame.data[middle..<middle + 4]), [200, 200, 200, 255])
        XCTAssertNil(FrameTextPixels(image, width: 0, height: 1400))
    }

    // MARK: Reading the page

    func testThePagesTextShowsItsTranslationAndMovingRemovesItUntilItSettles() async throws {
        let page = FakePage(size: CGSize(width: 390, height: 700))
        let recognizer = SignInFakeRecognizer(lines: [Self.line("メールアドレス", left: 40, top: 100)])
        let translator = SignInFakeTranslator()
        var shown: FrameTextShown?
        let reader = SignInTextReader(recognizer: recognizer, translator: { translator }) { shown = $0 }
        reader.start(page)
        XCTAssertTrue(reader.running)
        await eventually { shown?.chips.isEmpty == false }
        XCTAssertEqual(shown?.chips.map(\.text), ["Email address"])
        XCTAssertEqual(shown.map { [$0.width, $0.height] }, [780, 1400])
        XCTAssertEqual(translator.asked, ["メールアドレス"])
        XCTAssertGreaterThanOrEqual(page.widths.first ?? 0, 780)

        // While nothing moves, the same picture is not read again.
        try await Task.sleep(for: .milliseconds(2_500))
        let unchanged = await recognizer.reads
        XCTAssertEqual(unchanged, 1)

        // Scrolling removes the chips; once the page settles it is read
        // again, and they come back.
        reader.pageChanged(.moved)
        XCTAssertNil(shown)
        await eventually { shown?.chips.isEmpty == false }
        let reads = await recognizer.reads
        XCTAssertEqual(reads, 2)

        // A new page reads again.
        page.level = 90
        reader.pageChanged(.loadStarted)
        XCTAssertNil(shown)
        reader.pageChanged(.loaded)
        await eventually { shown?.chips.isEmpty == false }
        let again = await recognizer.reads
        XCTAssertEqual(again, 3)

        reader.stop()
        XCTAssertFalse(reader.running)
        XCTAssertNil(shown)
        reader.close()
    }

    func testTextWithoutLettersIsLeftAsItIs() async throws {
        let page = FakePage(size: CGSize(width: 390, height: 700))
        let recognizer = SignInFakeRecognizer(lines: [Self.line("●●●●", left: 40, top: 300)])
        let translator = SignInFakeTranslator()
        var shown: FrameTextShown?
        let reader = SignInTextReader(recognizer: recognizer, translator: { translator }) { shown = $0 }
        reader.start(page)
        await eventually { shown != nil }
        XCTAssertEqual(shown?.chips, [])
        XCTAssertEqual(translator.asked, [])
        reader.close()
    }

    // MARK: Helpers

    fileprivate static func image(width: Int, height: Int, level: UInt8) -> CGImage? {
        var data = Data(count: width * height * 4)
        for index in stride(from: 0, to: data.count, by: 4) {
            data[index] = level
            data[index + 1] = level
            data[index + 2] = level
            data[index + 3] = 255
        }
        guard let provider = CGDataProvider(data: data as CFData) else { return nil }
        return CGImage(
            width: width, height: height, bitsPerComponent: 8, bitsPerPixel: 32, bytesPerRow: width * 4,
            space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.noneSkipLast.rawValue),
            provider: provider, decode: nil, shouldInterpolate: false, intent: .defaultIntent)
    }

    /// A horizontal line 40 pixels tall, its characters side by side.
    private static func line(_ text: String, left: Int32, top: Int32) -> TextRecognizerLine {
        var characters: [TextRecognizerCharacter] = []
        var x = left
        for character in text {
            characters.append(TextRecognizerCharacter(text: String(character), left: x, top: top, width: 36, height: 40))
            x += 40
        }
        return TextRecognizerLine(
            text: text, confidence: 0.99, corners: [], left: left, top: top, width: x - left, height: 40, vertical: false,
            characters: characters)
    }
}

/// A page of one grey level.
@MainActor
private final class FakePage: SignInPageCapturing {
    let size: CGSize
    var level: UInt8 = 230
    private(set) var widths: [Int] = []

    init(size: CGSize) {
        self.size = size
    }

    var pageSize: CGSize? { size }

    func capture(width: Int) async -> CGImage? {
        widths.append(width)
        return SignInTextReaderTests.image(width: width, height: Int(CGFloat(width) * size.height / size.width), level: level)
    }
}

/// Reads the same lines in every picture.
private actor SignInFakeRecognizer: FrameTextRecognizing {
    let lines: [TextRecognizerLine]
    private(set) var reads = 0

    init(lines: [TextRecognizerLine]) {
        self.lines = lines
    }

    func recognize(_ frame: TextRecognizerFrame) async throws -> [TextRecognizerLine] {
        reads += 1
        return lines
    }

    func unload() {}
}

@MainActor
private final class SignInFakeTranslator: FrameTextTranslating {
    private var made: [String: String] = [:]
    private(set) var asked: [String] = []
    let romanizes = true

    func cached(_ text: String) -> String? { made[text] }

    func translate(_ text: String) async -> String? {
        asked.append(text)
        made[text] = text == "メールアドレス" ? "Email address" : "Translated"
        return made[text]
    }
}

/// Translates nothing; only the checkbox is read.
private struct SignInFakeEngine: TextTranslationEngine {
    func identify(_ text: String) async -> String? { nil }
    func supports(target: String, enabled: Bool) async -> Bool? { true }
    func supports(source: String, target: String, enabled: Bool) async -> Bool? { true }
    func prepare(source: String, target: String, enabled: Bool) async throws {}
    func translate(_ text: String, source: String, target: String) async throws -> String { text }
}
