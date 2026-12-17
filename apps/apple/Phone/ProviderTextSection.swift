import SwiftUI
import TachiaiCore
import TachiaiHost

/// A provider instance's Translate provider text switch (#765), off by
/// default, and its Source language (Android's `ProviderTextSettings` and
/// `ProviderSourceLanguageSettings`).
struct ProviderTextSection: View {
    let text: ProviderTextPage
    let enabled: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            SettingsSection(title: text.text(.providerText), help: text.text(.providerTextHelp))
            Toggle(text.text(.translateProviderText), isOn: Binding { text.on } set: { text.set($0) })
                .frame(minHeight: 48)
                .disabled(!enabled)
            Text(text.status)
                .font(.caption)
            if let failure = text.saveFailure {
                Text(failure)
                    .foregroundStyle(Palette.error)
            }
            SettingsSection(title: text.text(.sourceLanguage), help: text.text(.sourceLanguageHelp), status: text.languageStatus)
            Menu {
                ForEach(text.choices, id: \.self) { tag in
                    Button {
                        text.choose(tag)
                    } label: {
                        if tag == text.language {
                            Label(text.label(tag), systemImage: "checkmark")
                        } else {
                            Text(text.label(tag))
                        }
                    }
                }
            } label: {
                HStack(spacing: 4) {
                    Text(text.label(text.language))
                        .frame(maxWidth: .infinity, alignment: .leading)
                    Image(systemName: "chevron.down")
                }
                .frame(minHeight: 48)
                .contentShape(Rectangle())
            }
            .menuOrder(.fixed)
            .disabled(!enabled)
            .accessibilityLabel(text.languageButton)
            .accessibilityIdentifier("source-language")
        }
        // While the switch is on with a fixed language, its model is fetched.
        .task(id: [String(text.on), text.language]) { text.prepare() }
    }
}
