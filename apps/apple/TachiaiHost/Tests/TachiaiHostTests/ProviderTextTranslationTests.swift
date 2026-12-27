import Foundation
import TachiaiCore
@testable import TachiaiHost
import XCTest

/// Translating provider text (#643, #765) with a stand-in for the shared
/// translator (#1751): its models are too large for a test, and the core's
/// own tests cover the translator.
@MainActor
final class ProviderTextTranslationTests: XCTestCase {
    private let keys = FakeKeys()
    private let twitch = providerRegistryUncommittedDefault().instances[1]
    private let abema = providerRegistryUncommittedDefault().instances[0]
    private var directory: URL!
    private var records: RecordStore!
    private var engine: FakeTranslation!

    override func setUp() async throws {
        directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        records = RecordStore(directory: directory, keys: keys)
        engine = FakeTranslation()
    }

    override func tearDown() async throws {
        try? FileManager.default.removeItem(at: directory)
    }

    private func translation(locale: String = "en-US") -> ProviderTextTranslation {
        let engine = engine!
        return ProviderTextTranslation(records: records, engine: { engine }, locale: { locale })
    }

    private var existing: [String] { [abema.id, twitch.id] }

    private func source(_ instance: ProviderInstance) -> ProviderTextSource {
        ProviderTextSource(service: instance.service, instance: instance.id)
    }

    /// Reads the settings, as a page that opens does.
    private func read(_ translation: ProviderTextTranslation) async {
        translation.refresh()
        await translation.settled()
    }

    /// What a view shows once the translator has answered.
    private func shown(
        _ text: String, _ source: ProviderTextSource, _ translation: ProviderTextTranslation,
        file: StaticString = #filePath, line: UInt = #line
    ) async -> String {
        _ = translation.display(text, source)
        await eventually({ translation.display(text, source) != text }, file: file, line: line)
        return translation.display(text, source)
    }

    func testTextIsShownAsSuppliedWhileTheSwitchIsOff() async throws {
        let translation = translation()
        await read(translation)
        XCTAssertFalse(translation.providerText(twitch.id))
        XCTAssertEqual(translation.display("Bonjour", source(twitch)), "Bonjour")
        try await Task.sleep(for: .milliseconds(50))
        XCTAssertEqual(translation.display("Bonjour", source(twitch)), "Bonjour")
        let asked = await engine.asked
        XCTAssertEqual(asked, [])
    }

    func testTheOriginalShowsUntilItsTranslationIsReady() async throws {
        let translation = translation()
        await read(translation)
        translation.setProviderText(true, instance: twitch.id, existing: existing)
        await translation.settled()
        // Twitch's Source language is Auto, so the language is identified.
        XCTAssertEqual(translation.sourceLanguage(twitch.service, twitch.id), "auto")
        XCTAssertEqual(translation.display("Bonjour", source(twitch)), "Bonjour")
        let translated = await shown("Bonjour", source(twitch), translation)
        XCTAssertEqual(translated, "Translated from fr: Bonjour")
        // Another instance's switch is its own.
        XCTAssertEqual(translation.display("Bonjour", source(abema)), "Bonjour")
        let asked = await engine.asked
        XCTAssertEqual(asked, ["Bonjour"])
    }

    func testUnclearOrUnsupportedTextKeepsItsOriginal() async throws {
        let translation = translation()
        await read(translation)
        translation.setProviderText(true, instance: twitch.id, existing: existing)
        await translation.settled()
        // Unclear, and a language without a model, without a translation.
        for text in ["Unclear", "Ciao"] { _ = translation.display(text, source(twitch)) }
        let engine = engine!
        await eventually({ await engine.identified.count == 2 })
        try await Task.sleep(for: .milliseconds(50))
        XCTAssertEqual(translation.display("Unclear", source(twitch)), "Unclear")
        XCTAssertEqual(translation.display("Ciao", source(twitch)), "Ciao")
        let asked = await engine.asked
        XCTAssertEqual(asked, [])
    }

    func testAFixedSourceLanguageTranslatesOnlyItsOwnText() async throws {
        let translation = translation()
        await read(translation)
        translation.setProviderText(true, instance: abema.id, existing: existing)
        await translation.settled()
        // ABEMA's text is Japanese unless chosen otherwise.
        XCTAssertEqual(translation.sourceLanguage(abema.service, abema.id), "ja")
        XCTAssertEqual(translation.display("Sumo", source(abema)), "Sumo")
        let translated = await shown("相撲中継", source(abema), translation)
        XCTAssertEqual(translated, "Translated from ja: 相撲中継")
        let asked = await engine.asked
        XCTAssertEqual(asked, ["相撲中継"])
    }

    func testTheSumoGlossaryAppliesFirst() async throws {
        let translation = translation()
        await read(translation)
        translation.setProviderText(true, instance: abema.id, existing: existing)
        await translation.settled()
        let programme = source(abema).forStream("大相撲")
        guard case .literal(let literal) = providerTextGlossary(
            glossary: sumoGlossary(lists: []), text: "横綱", names: ["大相撲"], romanize: true)
        else { return XCTFail("a term alone is shown as its English form") }
        // Shown at once, without the translator.
        XCTAssertEqual(translation.display("横綱", programme), literal)
        // Outside a sumo programme the text is translated as it is.
        let translated = await shown("横綱", source(abema), translation)
        XCTAssertEqual(translated, "Translated from ja: 横綱")
        let asked = await engine.asked
        XCTAssertEqual(asked, ["横綱"])
    }

    func testTheSettingsAreSavedAndForgotten() async throws {
        let first = translation()
        await read(first)
        first.setProviderText(true, instance: twitch.id, existing: existing)
        first.setSourceLanguage("ko", instance: twitch.id, service: twitch.service, existing: existing)
        await first.settled()
        XCTAssertFalse(first.saveFailed)

        let next = translation()
        await read(next)
        XCTAssertTrue(next.providerText(twitch.id))
        XCTAssertEqual(next.sourceLanguage(twitch.service, twitch.id), "ko")

        await next.forget(twitch.id)
        XCTAssertFalse(next.providerText(twitch.id))
        XCTAssertEqual(next.sourceLanguage(twitch.service, twitch.id), "auto")
    }

    func testTheSwitchShowsTheModelsStatus() async throws {
        await engine.hold()
        let translation = translation()
        await read(translation)
        let page = ProviderTextPage(translation: translation, instance: twitch.id, service: twitch.service)
        page.existing = existing
        func status(_ on: Bool, _ availability: TranslationAvailability) -> String {
            translationSettingsText(line: .providerTextStatus(on: on, targetKnown: true, availability: availability)).render()
        }
        XCTAssertEqual(page.status, status(false, .idle))
        XCTAssertEqual(page.languageStatus, translationSettingsText(line: .translationOff).render())

        page.set(true)
        await translation.settled()
        page.choose("fr")
        await translation.settled()
        XCTAssertNil(page.languageStatus)
        XCTAssertEqual(page.label(page.language), translationSettingsText(line: .sourceLanguageChoice(tag: "fr", default: false)).render())
        page.prepare()
        let downloading = translationAvailability(
            unsupportedTarget: nil, models: [TranslationModel(source: "fr", state: .downloading)])
        await eventually({ translation.availability == downloading })
        XCTAssertEqual(page.status, status(true, downloading))

        await engine.release()
        let ready = translationAvailability(unsupportedTarget: nil, models: [TranslationModel(source: "fr", state: .ready)])
        await eventually({ translation.availability == ready })
        XCTAssertEqual(page.status, status(true, ready))
    }

    func testADeviceLanguageWithoutModelsIsShown() async throws {
        // The stand-in has models into English only.
        let translation = translation(locale: "de-DE")
        await read(translation)
        let page = ProviderTextPage(translation: translation, instance: twitch.id, service: twitch.service)
        page.existing = existing
        page.set(true)
        await translation.settled()
        XCTAssertEqual(translation.display("Bonjour", source(twitch)), "Bonjour")
        let unsupported = translationAvailability(unsupportedTarget: "de", models: [])
        await eventually({ translation.availability == unsupported })
        XCTAssertEqual(translation.display("Bonjour", source(twitch)), "Bonjour")
    }

    /// The shared translator fetches nothing, not even the models list,
    /// while every switch is off (the core's model lifecycle).
    func testTheSharedTranslatorFetchesNothingWhileOff() async throws {
        let root = directory.appending(path: "models")
        let engine = BergamotEngine(root: root)
        let target = await engine.supports(target: "en", enabled: false)
        XCTAssertNil(target)
        do {
            try await engine.prepare(source: "ja", target: "en", enabled: false)
            XCTFail("prepared while off")
        } catch {}
        XCTAssertFalse(FileManager.default.fileExists(atPath: root.path))
    }

    /// A configured stream's title on the streams screen.
    func testAConfiguredStreamIsShownTranslated() async throws {
        _ = try await ConfiguredStreamStore(twitch, records: records).write(.add(entry: FindStreamsEntry(
            key: CatalogResourceKey(provider: "twitch", kind: "video", identity: "1", intent: "VIDEO"), title: "Bonjour",
            availability: .available, scheduledStartMs: nil, durationSeconds: 3600, broadcastTimes: nil)))
        let translation = translation()
        await read(translation)
        translation.setProviderText(true, instance: twitch.id, existing: existing)
        await translation.settled()
        let picker = ProviderPages(
            records: records, oauth: FakeAccountServer(), api: FakeTwitch([]), routes: .test(records), abema: .unused,
            translation: translation
        ).picker
        await picker.refresh()
        func title() -> String? { picker.state.providers.flatMap(\.streams).first?.title }
        XCTAssertEqual(title(), "Bonjour")
        await eventually({ title() == "Translated from fr: Bonjour" })
        let row = try XCTUnwrap(picker.state.providers.flatMap(\.streams).first)
        XCTAssertEqual(row.feeds.first?.label, "Assign Translated from fr: Bonjour to feed A")

        // The viewer is given the original, and its provider text.
        picker.assign(row, to: .a, checked: true)
        let chosen = try XCTUnwrap(picker.state.chosen?.a)
        XCTAssertEqual(chosen.title, "Bonjour")
        XCTAssertEqual(translation.display(chosen.title, chosen.titleSource), "Translated from fr: Bonjour")
        await picker.settled()
    }
}

/// Reads Latin text as French, except "Unclear", and Italian, for which it
/// has no model; translates into English only.
private actor FakeTranslation: TextTranslationEngine {
    private(set) var asked: [String] = []
    private(set) var identified: [String] = []
    private var held = false

    func hold() { held = true }

    func release() { held = false }

    func identify(_ text: String) async -> String? {
        identified.append(text)
        switch text {
        case "Unclear": return nil
        case "Ciao": return "it"
        default: return "fr"
        }
    }

    func supports(target: String, enabled: Bool) async -> Bool? { target == "en" }

    func supports(source: String, target: String, enabled: Bool) async -> Bool? { target == "en" && source != "it" }

    func prepare(source: String, target: String, enabled: Bool) async throws {
        while held { try await Task.sleep(for: .milliseconds(5)) }
    }

    func translate(_ text: String, source: String, target: String) async throws -> String {
        asked.append(text)
        return "Translated from \(source): \(text)"
    }
}
