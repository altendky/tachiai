import Foundation
import Observation
import TachiaiCore

// Display-only translation of provider-supplied text (#643, #765; Android's
// `ProviderTextTranslation.kt` and `ProviderText.kt`). Search, matching,
// persistence and IDs always keep the original; Tachiai's own strings never
// enter this layer. The shared core decides what is translated, what an
// answer means, when a failed model is retried and what the settings say;
// the shared translator (#1751) translates. Provider text and translations
// stay in memory: nothing here logs, stores or sends them.

/// Which provider supplied a text; the instance selects its Source language
/// and switch. The names of the stream it belongs to (title, channel or
/// source name) choose the glossary (#1771); they are never logged.
public struct ProviderTextSource: Equatable, Hashable, Sendable {
    public let service: Service
    public let instance: String?
    public let streamNames: [String]

    public init(service: Service, instance: String?, streamNames: [String] = []) {
        self.service = service
        self.instance = instance
        self.streamNames = streamNames
    }

    /// The provider the core's catalog names with `token`, or nil for one this
    /// version does not know.
    init?(provider token: String, instance: String?) {
        guard let service = serviceFromToken(token: token) else { return nil }
        self.init(service: service, instance: instance)
    }

    /// This source for text of the stream with these names, beside any it
    /// already has.
    public func forStream(_ names: String?...) -> ProviderTextSource {
        var all = streamNames
        for name in names.compactMap({ $0 }) where !all.contains(name) { all.append(name) }
        return ProviderTextSource(service: service, instance: instance, streamNames: all)
    }

    /// The source for a catalog title, with the resource's identity among its
    /// stream's names, or nil when Tachiai made the title (never translated).
    func catalogTitle(_ resource: CatalogResourceKey, _ title: String) -> ProviderTextSource? {
        let link = resource.provider == "abema" ? abemaLinkTitle(resource: Resource(resource)) : nil
        guard !catalogTitleIsTachiai(resource: resource, title: title, linkTitle: link) else { return nil }
        return forStream(resource.identity)
    }
}

/// What is sent to the translator, and its cache key. With `glossary` the
/// text has the glossary's English forms in place (#1771), so a translation
/// made without them is never reused; a `literal` text is shown as it is,
/// without the engine.
struct TranslationRequest: Hashable, Sendable {
    let text: String
    /// The Source language: `auto` or a fixed tag.
    let source: String
    /// The device language as the core's rules name it.
    let target: String
    /// The device language as the models name it (`zh-Hant`, `nb`).
    let modelTarget: String
    var glossary = false
    var literal = false

    var auto: Bool { source == "auto" }
}

/// The app's text settings and the translator they use (Android's
/// `ProviderTextTranslation` object): each provider's Translate provider text
/// switch and Source language, read from and saved to the model's document,
/// and what a provider text shows. The translator starts only once a switch
/// is on.
@MainActor
@Observable
public final class ProviderTextTranslation {
    /// The model's text settings document.
    public private(set) var settings = ProviderTextSettings(languages: [], frameText: [], providerText: [], schemaMinor: 0, extra: [])
    /// The last change could not be saved.
    public private(set) var saveFailed = false
    /// Whether translation can run, as the settings show it.
    public private(set) var availability: TranslationAvailability = .idle
    /// Changes whenever a translation became ready, so what shows provider
    /// text reads it again.
    private var translated = 0
    /// The stored settings were read, so what showed originals reads again.
    private var loaded = false

    @ObservationIgnored private let records: RecordStore
    @ObservationIgnored private let engine: @Sendable () -> any TextTranslationEngine
    @ObservationIgnored private let locale: @Sendable () -> String
    @ObservationIgnored private var reading: Task<Void, Never>?
    @ObservationIgnored private var saving: Task<Void, Never>?
    @ObservationIgnored private var instance: ProviderTextTranslator?
    /// Text in the video's translator (#664): the same engine and models,
    /// with a small cache of its own so frequent on-screen text never evicts
    /// titles.
    @ObservationIgnored private var frameInstance: ProviderTextTranslator?
    /// The one engine both translators share.
    @ObservationIgnored private var madeEngine: (any TextTranslationEngine)?
    /// Requests waiting for the translator, so a redraw asks only once.
    @ObservationIgnored private var asked: Set<TranslationRequest> = []
    /// The sign-in header's Translate checkbox (#1936), as this device last
    /// left it: off the first time.
    public private(set) var signInTranslate = false
    @ObservationIgnored private var signInSaving: Task<Void, Never>?
    @ObservationIgnored private var signInReading: Task<Void, Never>?
    @ObservationIgnored private var signInChanges = 0
    /// The sign-in page's text recognizer: the core's, or a stand-in in UI
    /// tests.
    @ObservationIgnored var signInRecognizer: () -> any FrameTextRecognizing = { FrameTextOcr() }

    /// `engine` is made once a switch is on; `locale` is the device's first
    /// preferred language as a BCP-47 tag.
    public init(
        records: RecordStore, engine: @escaping @Sendable () -> any TextTranslationEngine,
        locale: @escaping @Sendable () -> String = { Locale.preferredLanguages.first ?? "en" }
    ) {
        self.records = records
        self.engine = engine
        self.locale = locale
    }

    // MARK: The settings

    /// The device language as the translation target, or nil when it is not a
    /// plain language.
    public var target: String? { translationTargetLanguage(localeTag: locale()) }

    /// Whether this instance's provider-supplied text is translated; off
    /// unless chosen.
    public func providerText(_ instance: String?) -> Bool {
        instance.map { settings.providerText.contains($0) } ?? false
    }

    /// Whether this instance's Translate text in video default is on; off
    /// unless chosen. While watching, ⋯ More turns it over for one stream.
    public func frameText(_ instance: String?) -> Bool {
        instance.map { settings.frameText.contains($0) } ?? false
    }

    /// The instance's Source language tag: its choice, or its service's default.
    public func sourceLanguage(_ service: Service, _ instance: String?) -> String {
        if let instance, let tag = offered(textSettingsLanguage(settings: settings, instance: instance, service: service)) {
            return tag
        }
        return defaultSourceLanguage(service)
    }

    /// The model's default: ABEMA text is Japanese; kanji-only strings would
    /// otherwise be detected as Chinese.
    public func defaultSourceLanguage(_ service: Service) -> String {
        offered(sourceLanguageDefault(service: service)) ?? "auto"
    }

    /// Nil for a language from a newer version, which this one does not offer.
    private func offered(_ language: SourceLanguage) -> String? {
        if case .unsupported = language { return nil }
        return sourceLanguageTag(language: language)
    }

    /// Reads the stored settings again, as when a page opens. An unreadable
    /// record keeps translation off: originals are always safe.
    public func refresh() {
        guard reading == nil else { return }
        reading = Task { [saving] in
            // A change being saved is newer than what is read.
            await saving?.value
            if let data = try? await records.read(.textSettings), let read = try? textSettingsFromJson(json: data) {
                settings = read
            }
            loaded = true
            reading = nil
        }
    }

    public func setProviderText(_ on: Bool, instance: String, existing: [String]) {
        update { try textSettingsSetProviderText(settings: $0, instance: instance, on: on, existing: existing) }
    }

    public func setFrameText(_ on: Bool, instance: String, existing: [String]) {
        update { try textSettingsSetFrameText(settings: $0, instance: instance, on: on, existing: existing) }
    }

    public func setSourceLanguage(_ tag: String, instance: String, service: Service, existing: [String]) {
        guard let language = sourceLanguageFromTag(tag: tag) else { return }
        update {
            try textSettingsSetLanguage(settings: $0, instance: instance, service: service, language: language, existing: existing)
        }
    }

    /// A deleted instance's choices do not outlive it.
    func forget(_ instance: String) async {
        await saving?.value
        let changed = try? await records.update(.textSettings) {
            (stored: Result<Data?, RecordError>) throws -> (Data?, ProviderTextSettings?) in
            guard let data = try stored.get() else { return (nil, nil) }
            let next = textSettingsWithoutInstance(settings: try textSettingsFromJson(json: data), instance: instance)
            return (try textSettingsToJson(settings: next), next)
        }
        if let changed { settings = changed }
    }

    /// Saves each change after the one before it, from the stored document.
    private func update(_ change: @escaping @Sendable (ProviderTextSettings) throws -> ProviderTextSettings) {
        saving = Task { [saving, records] in
            await saving?.value
            do {
                settings = try await records.update(.textSettings) {
                    (stored: Result<Data?, RecordError>) throws -> (Data?, ProviderTextSettings) in
                    let current = try stored.get().map { try textSettingsFromJson(json: $0) }
                        ?? ProviderTextSettings(languages: [], frameText: [], providerText: [], schemaMinor: 0, extra: [])
                    let next = try change(current)
                    return (try textSettingsToJson(settings: next), next)
                }
                saveFailed = false
            } catch {
                saveFailed = true
            }
        }
    }

    /// Waits for the changes asked for.
    func settled() async {
        await reading?.value
        await saving?.value
        await signInReading?.value
        await signInSaving?.value
    }

    // MARK: What provider text shows

    /// The text to show now for a provider text: a ready translation, or the
    /// original until one is. Reading it again after a translation is ready
    /// gives the translation. Callers keep the original for keys, search,
    /// matching and storage.
    public func display(_ text: String, _ source: ProviderTextSource?) -> String {
        _ = translated
        guard let source else { return text }
        if !loaded {
            refresh()
            return text
        }
        guard let request = request(text, source) else { return text }
        let translator = translator()
        if let cached = translator.cached(request) { return cached }
        if asked.insert(request).inserted {
            Task {
                let translation = await translator.translate(request)
                asked.remove(request)
                if translation != nil { translated += 1 }
            }
        }
        return text
    }

    /// Nil means show the original without the translator, also while this
    /// provider's switch is off. On a sumo programme the glossary applies
    /// first (#1771).
    func request(_ text: String, _ source: ProviderTextSource) -> TranslationRequest? {
        guard providerText(source.instance), let request = languageRequest(text, source) else { return nil }
        let (language, target, modelTarget) = (request.source, request.target, request.modelTarget)
        switch providerTextGlossary(
            glossary: SumoGlossary.shared.current, text: text, names: source.streamNames,
            romanize: frameTextRomanizes(targetLanguage: target))
        {
        case .unchanged: return request
        case .translate(let glossed):
            return TranslationRequest(text: glossed, source: language, target: target, modelTarget: modelTarget, glossary: true)
        case .literal(let glossed):
            return TranslationRequest(
                text: glossed, source: language, target: target, modelTarget: modelTarget, glossary: true, literal: true)
        }
    }

    /// The same language rules without the Translate provider text switch
    /// (Android's `languageRequest`). Text recognized in the video (#664)
    /// has its own switch and in-stream override, and uses this provider's
    /// Source language; its glossary applied before.
    func languageRequest(_ text: String, _ source: ProviderTextSource) -> TranslationRequest? {
        guard let target, let modelTarget = translationModelTarget(localeTag: locale()) else { return nil }
        let language = sourceLanguage(source.service, source.instance)
        guard translationWanted(text: text, sourceLanguage: language, targetLanguage: target) else { return nil }
        return TranslationRequest(text: text, source: language, target: target, modelTarget: modelTarget)
    }

    /// Starts the model download for a fixed Source language while the
    /// instance's switch is on.
    public func prepare(_ language: String) {
        guard let target, let modelTarget = translationModelTarget(localeTag: locale()), language != "auto" else { return }
        translator().prepare([language], target: target, modelTarget: modelTarget)
    }

    /// The translator, made on first use. Models download while a switch of
    /// either kind is on.
    func translator() -> ProviderTextTranslator {
        if let instance { return instance }
        let made = ProviderTextTranslator(
            engine: sharedEngine(),
            enabled: { [weak self] in self.map { !$0.settings.providerText.isEmpty || !$0.settings.frameText.isEmpty } ?? false },
            publish: { [weak self] availability in
                if self?.availability != availability { self?.availability = availability }
            })
        instance = made
        return made
    }

    /// Text in a feed's video translated for that feed (Android's
    /// `FrameTextRunner.translator`), with its own cache; the Translate
    /// provider text switch does not apply. It runs only while Translate
    /// text in video does, for this feed or by ⋯ More, which allows its
    /// models to download.
    func frameTextTranslator(_ source: ProviderTextSource) -> any FrameTextTranslating {
        let translator = frameInstance ?? ProviderTextTranslator(
            engine: sharedEngine(), enabled: { true }, cacheEntries: Int(frameTextTuning().cacheEntries), publish: { _ in })
        frameInstance = translator
        return FrameTextTranslation(translation: self, translator: translator, source: source)
    }

    /// A sign-in page's translation (#1936): `source`'s Source language into
    /// the device's, as for text in the video, with a translator and cache
    /// of its own for each time it starts, dropped when it stops or the page
    /// closes, since the page's text can include the email being typed. It runs only while the header's
    /// Translate checkbox is checked, which allows its models to download.
    public func signInReader(_ source: ProviderTextSource, show: @escaping (FrameTextShown?) -> Void) -> SignInTextReader {
        let engine = sharedEngine()
        return SignInTextReader(
            recognizer: signInRecognizer(),
            translator: { [unowned self] in
                let translator = ProviderTextTranslator(
                    engine: engine, enabled: { true }, cacheEntries: Int(frameTextTuning().cacheEntries), publish: { _ in })
                return FrameTextTranslation(translation: self, translator: translator, source: source)
            }, show: show)
    }

    // MARK: The sign-in page's checkbox (#1936)

    /// Reads the stored Translate checkbox again, as when a sign-in page
    /// opens. An unreadable record leaves it off.
    public func refreshSignIn() {
        let changes = signInChanges
        signInReading = Task { [signInSaving, records] in
            await signInSaving?.value
            let stored = try? await records.read(.signInSettings)
            let settings = stored.flatMap { try? signInSettingsFromJson(json: $0) } ?? signInSettingsNew()
            // A choice made meanwhile is newer than what was read.
            if signInChanges == changes { signInTranslate = settings.translate }
        }
    }

    /// The user checked or cleared the checkbox: the device remembers it.
    public func setSignInTranslate(_ on: Bool) {
        signInTranslate = on
        signInChanges += 1
        signInSaving = Task { [signInSaving, records] in
            await signInSaving?.value
            _ = try? await records.update(.signInSettings) {
                (stored: Result<Data?, RecordError>) throws -> (Data?, Bool) in
                let current = try stored.get().map { try signInSettingsFromJson(json: $0) } ?? signInSettingsNew()
                return (try signInSettingsToJson(settings: signInSettingsSetTranslate(settings: current, on: on)), on)
            }
        }
    }

    private func sharedEngine() -> any TextTranslationEngine {
        if let madeEngine { return madeEngine }
        let made = engine()
        madeEngine = made
        return made
    }
}

/// A feed's frame text translations through the shared frame translator.
@MainActor
private final class FrameTextTranslation: FrameTextTranslating {
    private let translation: ProviderTextTranslation
    private let translator: ProviderTextTranslator
    private let source: ProviderTextSource

    init(translation: ProviderTextTranslation, translator: ProviderTextTranslator, source: ProviderTextSource) {
        self.translation = translation
        self.translator = translator
        self.source = source
    }

    func cached(_ text: String) -> String? {
        translation.languageRequest(text, source).flatMap { translator.cached($0) }
    }

    func translate(_ text: String) async -> String? {
        guard let request = translation.languageRequest(text, source) else { return nil }
        return await translator.translate(request)
    }

    var romanizes: Bool { frameTextRomanizes(targetLanguage: translation.target) }
}
