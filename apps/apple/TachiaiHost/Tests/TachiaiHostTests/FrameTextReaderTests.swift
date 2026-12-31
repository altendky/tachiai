import CoreVideo
import Foundation
import TachiaiCore
@testable import TachiaiHost
import XCTest

/// Translate text in video (#664) on the iPhone with synthetic pictures and a
/// stand-in recognizer: never a provider's video. The core's own tests cover
/// its rules.
@MainActor
final class FrameTextReaderTests: XCTestCase {
    /// Twitch's default instance: the text settings keep only real instances.
    private let instance = providerRegistryUncommittedDefault().instances[1].id
    private let notices = (
        choice: frameTextNoticeText(notice: .choice).render(),
        unavailableChoice: frameTextNoticeText(notice: .choiceUnavailable).render(),
        on: frameTextNoticeText(notice: .turnedOn).render(),
        off: frameTextNoticeText(notice: .turnedOff).render(),
        unavailable: frameTextNoticeText(notice: .unavailable).render()
    )

    // MARK: Pictures

    func testAPictureIsScaledToTheSampleSize() throws {
        let buffer = try XCTUnwrap(Self.picture(width: 1920, height: 1080, level: 200))
        let frame = try XCTUnwrap(FrameTextPixels(buffer, width: 960, height: 540))
        XCTAssertEqual(frame.data.count, 960 * 540 * 4)
        XCTAssertEqual(Array(frame.data.prefix(4)), [200, 200, 200, 255])
        let crop = try XCTUnwrap(frame.cropped(ViewerRect(left: 10, top: 20, width: 100, height: 30), zoom: 2))
        XCTAssertEqual([crop.width, crop.height], [200, 60])
        XCTAssertEqual(Array(crop.data.suffix(4)), [200, 200, 200, 255])
        XCTAssertNil(frame.cropped(ViewerRect(left: 900, top: 0, width: 100, height: 30), zoom: 2))
    }

    // MARK: Sampling

    func testSteadyTextIsHeldAndAnUnchangedPictureIsNotReadAgain() async throws {
        let recognizer = FakeRecognizer(lines: [Self.line("横綱", left: 100, top: 100)])
        let sampling = FrameTextSampling(recognizer: recognizer, clock: { 0 })
        let frame = Self.frame(level: 40)
        let first = try await sampling.sample(frame, detail: nil, romanize: true, generation: 0)
        XCTAssertEqual(first.held, [])
        XCTAssertNotNil(first.ocrMs)
        let second = try await sampling.sample(frame, detail: nil, romanize: true, generation: 0)
        XCTAssertEqual(second.held.map(\.text), ["横綱"])
        XCTAssertNil(second.ocrMs)
        let read = await recognizer.reads
        XCTAssertEqual(read, 1)

        await sampling.clear(generation: 1)
        let cleared = try await sampling.sample(frame, detail: nil, romanize: true, generation: 1)
        XCTAssertEqual(cleared.held, [])
    }

    func testAfterAResetTheNextSampleStartsFresh() async throws {
        let recognizer = FakeRecognizer(lines: [Self.line("横綱", left: 100, top: 100)])
        let sampling = FrameTextSampling(recognizer: recognizer, clock: { 0 })
        let frame = Self.frame(level: 40)
        _ = try await sampling.sample(frame, detail: nil, romanize: true, generation: 0)
        let held = try await sampling.sample(frame, detail: nil, romanize: true, generation: 0)
        XCTAssertEqual(held.held.map(\.text), ["横綱"])

        // The reset's own clear has not arrived: the sample clears first, so
        // the same picture is read again and its text must settle again.
        let fresh = try await sampling.sample(frame, detail: nil, romanize: true, generation: 1)
        XCTAssertTrue(fresh.current)
        XCTAssertEqual(fresh.held, [])
        XCTAssertNotNil(fresh.ocrMs)
        let reads = await recognizer.reads
        XCTAssertEqual(reads, 2)

        // Arriving late, it clears nothing more.
        await sampling.clear(generation: 1)
        let settled = try await sampling.sample(frame, detail: nil, romanize: true, generation: 1)
        XCTAssertEqual(settled.held.map(\.text), ["横綱"])
        XCTAssertNil(settled.ocrMs)
    }

    func testCharactersBecomeWordsSoANameMeetsItsReading() {
        let line = Self.line("前頭七枚目 若元春", left: 0, top: 0)
        let words = frameTextRecognizedLines(lines: [FrameTextSampling.recognized(line)]).first?.elements.map(\.text)
        XCTAssertEqual(words, ["前頭七枚目", "若元春"])
    }

    // MARK: Reading a feed

    func testTheFeedsSteadyTextShowsItsTranslation() async throws {
        let video = FakeVideo(Self.picture(width: 1280, height: 720, level: 60))
        let translator = FakeFrameTranslator()
        var shown: [FeedSide: FrameTextShown] = [:]
        let reader = FrameTextReader(
            recognizer: FakeRecognizer(lines: [Self.line("横綱", left: 200, top: 120)]), clock: { 0 }
        ) { side, text in shown[side] = text }
        reader.attach(
            .a, video: video, source: ProviderTextSource(service: .abema, instance: "abema"), glossary: nil,
            translator: translator, displayed: { (1920, 1080) })
        // Text must be read in two samples about 2 s apart before it shows.
        var waited = 0
        while shown[.a]?.chips.isEmpty != false, waited < 200 {
            try await Task.sleep(for: .milliseconds(100))
            waited += 1
        }
        XCTAssertEqual(shown[.a]?.chips.map(\.text), ["Yokozuna"])
        XCTAssertEqual(shown[.a].map { [$0.width, $0.height] }, [960, 540])
        XCTAssertEqual(translator.asked, ["横綱"])

        // A seek drops the chips until the text settles again.
        video.jumped?()
        XCTAssertNil(shown[.a])

        reader.detach()
        XCTAssertNil(shown[.a])
        XCTAssertTrue(video.stopped)
    }

    /// A channel whose names lack the glossary's words uses it while it airs
    /// a programme that has them, and looks again when that one ends.
    func testALiveChannelsAiringProgrammeChoosesItsGlossary() {
        let lookup = FrameTextAiringLookup(streamNames: ["Channel"], nowEpochMs: 1_000)
        XCTAssertEqual(lookup.names, ["Channel"])
        XCTAssertTrue(lookup.begin(nowEpochMs: 1_000))
        XCTAssertFalse(lookup.begin(nowEpochMs: 1_000))
        lookup.complete(
            [GlossaryProgram(title: "大相撲 九州場所", startEpochMs: 0, endEpochMs: 5_000)], nowEpochMs: 1_000)
        XCTAssertEqual(lookup.names, ["Channel", "大相撲 九州場所"])
        XCTAssertNotNil(SumoGlossary.shared.selected(lookup.names))
        XCTAssertFalse(lookup.begin(nowEpochMs: 4_999))
        XCTAssertTrue(lookup.begin(nowEpochMs: 5_000))
        // A failed lookup keeps what was known.
        lookup.complete(nil, nowEpochMs: 5_000)
        XCTAssertEqual(lookup.names, ["Channel"])
        XCTAssertFalse(lookup.begin(nowEpochMs: 6_000))
    }

    // MARK: The viewer

    func testMoreTurnsTheMainFeedsTextOverForThisViewer() async throws {
        try XCTSkipUnless(textRecognizerSupported(), "Apple TV offers no Text in video (#2052)")
        let (viewer, translation) = try await viewer(on: false)
        let player = viewer.player("One")
        player.frameTextVideo = FakeVideo(nil)
        viewer.model.makeFrameTextRecognizer = { FakeRecognizer(lines: []) }
        viewer.tick()
        let item = try XCTUnwrap(viewer.model.controls.menu.first { $0.action == .frameText })
        XCTAssertEqual(item.title, notices.choice)
        XCTAssertEqual(item.checked, false)
        XCTAssertTrue(item.enabled)
        let titles = viewer.model.controls.menu.map(\.action)
        XCTAssertEqual(titles.firstIndex(of: .frameText), titles.firstIndex(of: .quality).map { $0 + 1 })
        XCTAssertNil(viewer.model.frameTextReader?.side)

        viewer.model.choose(.frameText)
        XCTAssertEqual(viewer.model.notice, notices.on)
        XCTAssertEqual(viewer.model.controls.menu.first { $0.action == .frameText }?.checked, true)
        XCTAssertEqual(viewer.model.frameTextReader?.side, .a)

        viewer.model.choose(.frameText)
        XCTAssertEqual(viewer.model.notice, notices.off)
        XCTAssertNil(viewer.model.frameTextReader?.side)
        // The provider's default is unchanged.
        XCTAssertFalse(translation.frameText(instance))
    }

    func testAFeedWhosePicturesCannotBeReadSaysSoOnce() async throws {
        try XCTSkipUnless(textRecognizerSupported(), "Apple TV offers no Text in video (#2052)")
        let (viewer, _) = try await viewer(on: true)
        viewer.tick()
        let item = try XCTUnwrap(viewer.model.controls.menu.first { $0.action == .frameText })
        XCTAssertEqual(item.title, notices.unavailableChoice)
        XCTAssertFalse(item.enabled)
        XCTAssertEqual(item.checked, false)
        // Held first, with the feed's own notice after it.
        XCTAssertEqual(viewer.model.notice?.components(separatedBy: "\n").first, notices.unavailable)
        viewer.tick(after: Int64(viewerNoticeTiming().shownMs) + 1)
        XCTAssertNotEqual(viewer.model.notice?.components(separatedBy: "\n").first, notices.unavailable)
        viewer.tick()
        XCTAssertNotEqual(viewer.model.notice?.components(separatedBy: "\n").first, notices.unavailable)
    }

    /// Apple TV has no text recognizer yet, so it offers no Text in video
    /// (#2052): no item and nothing read, even with the provider's default on.
    func testWithoutARecognizerThereIsNoItemAndNothingIsRead() async throws {
        try XCTSkipIf(textRecognizerSupported(), "This platform has a text recognizer")
        let (viewer, _) = try await viewer(on: true)
        viewer.player("One").frameTextVideo = FakeVideo(nil)
        viewer.model.makeFrameTextRecognizer = { FakeRecognizer(lines: []) }
        viewer.tick()
        XCTAssertFalse(viewer.model.controls.menu.contains { $0.action == .frameText })
        XCTAssertNil(viewer.model.frameTextReader?.side)
        XCTAssertNotEqual(viewer.model.notice?.components(separatedBy: "\n").first, notices.unavailable)
    }

    func testThereIsNoItemWithoutTheTextSettings() {
        let viewer = FakeViewer(a: .twitch(title: "One", replay: true), b: nil)
        viewer.session("One").player = FakePlayer()
        viewer.tick()
        XCTAssertFalse(viewer.model.controls.menu.contains { $0.action == .frameText })
    }

    // MARK: Helpers

    private func viewer(on: Bool) async throws -> (FakeViewer, ProviderTextTranslation) {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        addTeardownBlock { try? FileManager.default.removeItem(at: directory) }
        let translation = ProviderTextTranslation(
            records: RecordStore(directory: directory, keys: FakeKeys()), engine: { FakeEngine() }, locale: { "en-US" })
        translation.refresh()
        await translation.settled()
        if on {
            translation.setFrameText(true, instance: instance, existing: [instance])
            await translation.settled()
        }
        var stream = ChosenStream.twitch(title: "One", replay: true)
        stream = ChosenStream(
            instance: instance, provider: stream.provider, title: stream.title, feed: stream.feed, id: "stream",
            textSource: ProviderTextSource(service: .twitch, instance: instance).forStream("One"))
        let viewer = FakeViewer(a: stream, b: nil)
        viewer.model.watch.translation = translation
        viewer.session("One").player = FakePlayer()
        return (viewer, translation)
    }

    /// A 960 × 540 picture of one grey level.
    private static func frame(level: UInt8) -> FrameTextPixels {
        var data = Data(repeating: level, count: 960 * 540 * 4)
        for alpha in stride(from: 3, to: data.count, by: 4) { data[alpha] = 255 }
        return FrameTextPixels(data: data, width: 960, height: 540)
    }

    private static func picture(width: Int, height: Int, level: UInt8) -> CVPixelBuffer? {
        var made: CVPixelBuffer?
        CVPixelBufferCreate(kCFAllocatorDefault, width, height, kCVPixelFormatType_32BGRA, nil, &made)
        guard let buffer = made else { return nil }
        CVPixelBufferLockBaseAddress(buffer, [])
        defer { CVPixelBufferUnlockBaseAddress(buffer, []) }
        let row = CVPixelBufferGetBytesPerRow(buffer)
        let base = CVPixelBufferGetBaseAddress(buffer)!.assumingMemoryBound(to: UInt8.self)
        for y in 0..<height {
            for x in 0..<width {
                let pixel = base + y * row + x * 4
                (pixel[0], pixel[1], pixel[2], pixel[3]) = (level, level, level, 255)
            }
        }
        return buffer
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

/// Reads the same lines in every picture.
private actor FakeRecognizer: FrameTextRecognizing {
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
private final class FakeVideo: FrameTextVideo {
    private let shown: CVPixelBuffer?
    var jumped: (() -> Void)?
    private(set) var stopped = false
    let item: ObjectIdentifier? = ObjectIdentifier(NSObject.self)
    var position: FrameTextPosition? { nil }

    init(_ shown: CVPixelBuffer?) {
        self.shown = shown
    }

    func picture() -> CVPixelBuffer? { shown }

    func stop() { stopped = true }
}

@MainActor
private final class FakeFrameTranslator: FrameTextTranslating {
    private var made: [String: String] = [:]
    private(set) var asked: [String] = []
    let romanizes = true

    func cached(_ text: String) -> String? { made[text] }

    func translate(_ text: String) async -> String? {
        asked.append(text)
        made[text] = text == "横綱" ? "Yokozuna" : "Translated"
        return made[text]
    }
}

/// Translates nothing; the viewer's tests read only its switches.
private struct FakeEngine: TextTranslationEngine {
    func identify(_ text: String) async -> String? { nil }
    func supports(target: String, enabled: Bool) async -> Bool? { true }
    func supports(source: String, target: String, enabled: Bool) async -> Bool? { true }
    func prepare(source: String, target: String, enabled: Bool) async throws {}
    func translate(_ text: String, source: String, target: String) async throws -> String { text }
}
