import Foundation
import TachiaiCore

/// A provider instance's Provider text, Source language and Text in video
/// sections (Android's `ProviderTextSettings`, `ProviderSourceLanguageSettings`
/// and `ProviderFrameTextSettings`), in the core's words.
@MainActor
public final class ProviderTextPage {
    public let translation: ProviderTextTranslation
    let instance: String
    let service: Service
    /// The setup's instances, whose choices the document may keep.
    var existing: [String] = []

    init(translation: ProviderTextTranslation, instance: String, service: Service) {
        self.translation = translation
        self.instance = instance
        self.service = service
    }

    /// This instance's text, as its sign-in page's translation reads it
    /// (#1936).
    public var source: ProviderTextSource { ProviderTextSource(service: service, instance: instance) }

    /// Translate provider text is on.
    public var on: Bool { translation.providerText(instance) }

    /// The Source language's tag.
    public var language: String { translation.sourceLanguage(service, instance) }

    /// The Source language choices: Auto, then the core's languages.
    public var choices: [String] { ["auto"] + translationSourceLanguages().map(\.tag) }

    public func label(_ tag: String) -> String {
        text(.sourceLanguageChoice(tag: tag, default: tag == translation.defaultSourceLanguage(service)))
    }

    public var languageButton: String {
        text(.sourceLanguageButton(tag: language, default: language == translation.defaultSourceLanguage(service)))
    }

    /// The switch's status line.
    public var status: String {
        text(
            .providerTextStatus(
                on: on, targetKnown: translation.target != nil, availability: on ? translation.availability : .idle))
    }

    /// The Source language's status while no switch of the instance is on.
    public var languageStatus: String? {
        on || frameText ? nil : text(.translationOff)
    }

    public var saveFailure: String? { translation.saveFailed ? text(.saveFailed) : nil }

    public func set(_ on: Bool) { translation.setProviderText(on, instance: instance, existing: existing) }

    /// Text in video is offered: only with a text recognizer, which the
    /// Apple TV library lacks for now (#2052).
    public var frameTextOffered: Bool { TachiaiCore.frameTextOffered(recognizerSupported: textRecognizerSupported()) }

    /// Translate text in video's default for this provider is on (#664),
    /// where it is offered.
    public var frameText: Bool { frameTextOffered && translation.frameText(instance) }

    /// Its status line, from the shared translator's availability.
    public var frameTextStatus: String {
        text(
            .textInVideoStatus(
                on: frameText, targetKnown: translation.target != nil,
                availability: frameText ? translation.availability : .idle))
    }

    public func setFrameText(_ on: Bool) { translation.setFrameText(on, instance: instance, existing: existing) }

    public func choose(_ tag: String) {
        translation.setSourceLanguage(tag, instance: instance, service: service, existing: existing)
    }

    /// While either switch is on with a fixed language, its model is
    /// fetched; never the recognizer's where Text in video is not offered.
    public func prepare() {
        if on || frameText { translation.prepare(language) }
        // The text recognizer's models too, so the first chips need not wait.
        if frameText { Task { try? await FrameTextModels.shared.install(enabled: true) } }
    }

    public func text(_ line: TranslationSettingsLine) -> String { translationSettingsText(line: line).render() }
}
