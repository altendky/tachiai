import SwiftUI
import TachiaiCore

// Parts the settings pages share (Android's `SettingsComponents`).

extension EnvironmentValues {
    /// Whether the app is on screen, once the accounts were told so: pages
    /// read again when the app returns, and stop when it leaves.
    @Entry var inForeground = false

    /// The app is on a TV (Android's `LocalTelevision`), so shared screens
    /// follow the core's TV rules: on Apple TV, never on iPhone or iPad.
    #if os(tvOS)
    @Entry var television = true
    #else
    @Entry var television = false
    #endif
}

extension View {
    /// VoiceOver reads `text` when it appears or changes (Android's polite
    /// live region).
    func announces(_ text: String?) -> some View {
        onChange(of: text, initial: true) { _, now in
            if let now { AccessibilityNotification.Announcement(now).post() }
        }
    }

    /// On Apple TV, one row the remote's focus reaches from anywhere above or
    /// below: tvOS moves the focus only to what is in line with it, where
    /// Android TV searches the whole direction. Elsewhere it changes nothing.
    @ViewBuilder
    func televisionRow() -> some View {
        #if os(tvOS)
        frame(maxWidth: .infinity, alignment: .leading).focusSection()
        #else
        self
        #endif
    }

    /// A button label's colour, except on Apple TV, where tvOS colours the
    /// label for its platter, focused or not, so that it stays readable.
    @ViewBuilder
    func labelColor(_ color: Color) -> some View {
        #if os(tvOS)
        self
        #else
        foregroundStyle(color)
        #endif
    }

    /// Keeps a field's text within the core's limit, in UTF-16 units.
    func limited(_ text: Binding<String>, to units: Int) -> some View {
        onChange(of: text.wrappedValue) { _, now in
            if now.utf16.count > units { text.wrappedValue = String(now.utf16.prefix(units)) ?? String(now.dropLast()) }
        }
    }
}

/// A section's heading with its help and, before that, its action.
struct SettingsSection<Action: View>: View {
    let title: String
    let help: String?
    /// What the section does now, beside its title.
    var status: String?
    @ViewBuilder var action: Action

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Divider()
            HStack(spacing: 8) {
                Text(title)
                    .font(.headline)
                    .frame(maxWidth: status == nil ? .infinity : nil, alignment: .leading)
                    .layoutPriority(status == nil ? 0 : 1)
                    .accessibilityAddTraits(.isHeader)
                if let status {
                    Text(status)
                        .font(.caption)
                        .lineLimit(1)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                action
                if let help { SettingsHelp(title: title, text: help) }
            }
            .televisionRow()
        }
    }
}

extension SettingsSection where Action == EmptyView {
    init(title: String, help: String? = nil, status: String? = nil) {
        self.init(title: title, help: help, status: status) { EmptyView() }
    }
}

/// A button that shows a heading's help.
struct SettingsHelp: View {
    let title: String
    let text: String
    @State private var open = false

    var body: some View {
        IconButton(icon: "info.circle", label: .infoAbout(title: title)) { open = true }
            .alert(title, isPresented: $open) {
                Button(settingsText(line: .close).render()) {}
            } message: {
                Text(text)
            }
    }
}

/// A secondary action shown as its text (Android's `TextButton`).
struct TextAction: View {
    @Environment(\.isEnabled) private var enabled
    let title: String
    var icon: String?
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 4) {
                if let icon { Image(systemName: icon) }
                Text(title)
            }
            .labelColor(enabled ? Palette.primary : Palette.muted)
            .frame(minHeight: 48)
            .contentShape(Rectangle())
        }
    }
}

extension TextAction {
    init(line: SettingsLine, icon: String? = nil, action: @escaping () -> Void) {
        self.init(title: settingsText(line: line).render(), icon: icon, action: action)
    }
}

/// A 48-point button showing only an icon.
struct IconButton: View {
    let icon: String
    let label: SettingsLine
    var tint = Palette.text
    let action: () -> Void

    var body: some View {
        Button(action: action) { IconLabel(icon: icon, tint: tint) }
            .accessibilityLabel(settingsText(line: label).render())
    }
}

/// An icon with the area of a control.
struct IconLabel: View {
    @Environment(\.isEnabled) private var enabled
    let icon: String
    var tint = Palette.text

    var body: some View {
        Image(systemName: icon)
            .labelColor(tint)
            .opacity(enabled ? 1 : 0.38)
            .frame(width: 48, height: 48)
            .contentShape(Rectangle())
    }
}
