import SwiftUI
import TachiaiCore
import TachiaiHost

/// A provider instance's Translate provider text switch (#765), off by
/// default, its Source language and its Translate text in video default
/// (#664), off by default (Android's `ProviderTextSettings`,
/// `ProviderSourceLanguageSettings` and `ProviderFrameTextSettings`). Text in
/// video is left out where it is not offered: Apple TV for now (UX-055).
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
            if text.frameTextOffered {
                SettingsSection(title: text.text(.textInVideo), help: text.text(.textInVideoHelp))
                Toggle(text.text(.translateTextInVideo), isOn: Binding { text.frameText } set: { text.setFrameText($0) })
                    .frame(minHeight: 48)
                    .disabled(!enabled)
                Text(text.frameTextStatus)
                    .font(.caption)
            }
        }
        // While either switch is on with a fixed language, its model is fetched.
        .task(id: [String(text.on), String(text.frameText), text.language]) { text.prepare() }
    }
}
