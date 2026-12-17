import Foundation
import TachiaiCore

/// A provider instance's Provider text and Source language sections (Android's
/// `ProviderTextSettings` and `ProviderSourceLanguageSettings`), in the core's
/// words. Text in video (#664) is Android's only.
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
        on || translation.frameText(instance) ? nil : text(.translationOff)
    }

    public var saveFailure: String? { translation.saveFailed ? text(.saveFailed) : nil }

    public func set(_ on: Bool) { translation.setProviderText(on, instance: instance, existing: existing) }

    public func choose(_ tag: String) {
        translation.setSourceLanguage(tag, instance: instance, service: service, existing: existing)
    }

    /// While the switch is on with a fixed language, its model is fetched.
    public func prepare() {
        if on { translation.prepare(language) }
    }

    public func text(_ line: TranslationSettingsLine) -> String { translationSettingsText(line: line).render() }
}
