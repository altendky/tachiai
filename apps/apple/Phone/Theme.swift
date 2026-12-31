import SwiftUI

/// Android's palette (`res/values*/prototype-colors.xml`), in light and dark.
enum Palette {
    static let background = Color(uiColor: themed(light: 0xFAF8F3, dark: 0x171A1C))
    static let text = Color(uiColor: noticeText)
    static let muted = Color(uiColor: themed(light: 0x54615D, dark: 0xBAC7C4))
    static let primary = Color(uiColor: themed(light: 0x795900, dark: 0xE6B866))
    static let onPrimary = Color(uiColor: themed(light: 0xFFFFFF, dark: 0x302200))
    static let secondary = Color(uiColor: themed(light: 0x296A67, dark: 0x93D0C8))
    static let surface = Color(uiColor: themed(light: 0xEEE8DD, dark: 0x30383A))
    /// Material's own, which Android's theme keeps.
    static let error = Color(uiColor: themed(light: 0xB3261E, dark: 0xF2B8B5))
    static let outline = Color(uiColor: themed(light: 0x7B8580, dark: 0x83938F))
    /// A panel over the video, which shows through it a little.
    static let panel = Color(uiColor: themed(light: 0xFAF7F0, dark: 0x242A2C)).opacity(230.0 / 255)

    /// `text`, for UIKit.
    static let noticeText = themed(light: 0x202628, dark: 0xE8ECEE)

    private static func themed(light: UInt32, dark: UInt32) -> UIColor {
        UIColor { traits in
            let rgb = traits.userInterfaceStyle == .dark ? dark : light
            return UIColor(
                red: CGFloat(rgb >> 16 & 0xFF) / 255,
                green: CGFloat(rgb >> 8 & 0xFF) / 255,
                blue: CGFloat(rgb & 0xFF) / 255,
                alpha: 1)
        }
    }
}

/// A main action: the system's prominent button in the app's colours.
struct ActionButton: View {
    @Environment(\.isEnabled) private var enabled
    let title: String
    /// As wide as it can be.
    var wide = false
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Text(title)
                .labelColor(enabled ? Palette.onPrimary : Palette.muted)
                .frame(maxWidth: wide ? .infinity : nil)
        }
        .buttonStyle(.borderedProminent)
        .buttonBorderShape(.capsule)
    }
}

/// The viewer's controls over the video (Android's `stylePrototypeControl`).
/// On Apple TV the focused one lifts and is highlighted, as tvOS's own
/// buttons are, where Android TV outlines it (UX-030).
struct ControlStyle: ButtonStyle {
    /// Marked as on, such as a muted feed's button.
    var selected = false
    /// Drawn as enabled while disabled, as a control disabled only to keep
    /// the remote's focus elsewhere is.
    var drawnEnabled = false

    func makeBody(configuration: Configuration) -> some View {
        Control(configuration: configuration, selected: selected, drawnEnabled: drawnEnabled)
    }

    private struct Control: View {
        @Environment(\.isEnabled) private var enabled
        #if os(tvOS)
        @Environment(\.isFocused) private var focused
        #else
        private var focused: Bool { false }
        #endif
        let configuration: ButtonStyleConfiguration
        let selected: Bool
        let drawnEnabled: Bool

        var body: some View {
            let shape = RoundedRectangle(cornerRadius: 8)
            let enabled = self.enabled || drawnEnabled
            let marked = selected && enabled
            // tvOS's focused button is white with dark text.
            let lit = focused && !marked
            configuration.label
                .font(.caption)
                .multilineTextAlignment(.center)
                .padding(.horizontal, 4)
                .frame(minWidth: 48, minHeight: 48)
                .foregroundStyle(
                    !enabled ? Palette.muted : marked ? Palette.onPrimary : lit ? Color.black : Palette.text)
                .background(marked ? Palette.primary : lit ? Color.white : Palette.surface, in: shape)
                .overlay { if !marked && !lit { shape.strokeBorder(Palette.outline) } }
                .opacity(configuration.isPressed ? 0.7 : 1)
                .contentShape(shape)
                #if os(tvOS)
                .scaleEffect(focused ? 1.1 : 1)
                .shadow(color: .black.opacity(focused ? 0.5 : 0), radius: 10, y: 6)
                .animation(.easeOut(duration: 0.15), value: focused)
                #endif
                .accessibilityAddTraits(selected ? .isSelected : [])
        }
    }
}

extension View {
    /// Fills the screen with the app's background and text colour.
    func screen() -> some View {
        frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            .foregroundStyle(Palette.text)
            .background(Palette.background)
    }

    /// A page whose heading, on Apple TV, is the first row of its content
    /// (`TelevisionHeading`) and scrolls away with it, as Android TV's does:
    /// tvOS's navigation bar would stay over the content. Elsewhere it is
    /// `page`.
    @ViewBuilder
    func headedPage(_ title: String) -> some View {
        #if os(tvOS)
        screen()
            .navigationTitle(title)
            .toolbar(.hidden, for: .navigationBar)
        #else
        page(title)
        #endif
    }

    /// A page reached from another: its title beside the system's Back, on two
    /// lines when long.
    func page(_ title: String) -> some View {
        screen()
            .navigationTitle(title)
            #if !os(tvOS)
            .navigationBarTitleDisplayMode(.inline)
            #endif
            .toolbar {
                ToolbarItem(placement: .principal) {
                    Text(title)
                        .font(.headline)
                        .foregroundStyle(Palette.primary)
                        .multilineTextAlignment(.center)
                        .lineLimit(2)
                        .minimumScaleFactor(0.7)
                        .accessibilityAddTraits(.isHeader)
                }
            }
    }
}

#if os(tvOS)
/// An Apple TV page's heading (Android's `SettingsPageHeader`, without its
/// Back, UX-054): its title and its actions, such as ⓘ, as the first row of
/// the page's content (`headedPage`). Its actions take `first`, which the
/// page gives the focus when it opens (Android TV's first control after its
/// Back).
struct TelevisionHeading<Actions: View>: View {
    let title: String
    var first: FocusState<Bool>.Binding?
    @ViewBuilder var actions: Actions

    var body: some View {
        HStack(spacing: 8) {
            Text(title)
                .font(.headline)
                .foregroundStyle(Palette.primary)
                .lineLimit(2)
                .accessibilityAddTraits(.isHeader)
                .frame(maxWidth: .infinity, alignment: .leading)
            if let first { actions.focused(first) } else { actions }
        }
        .frame(minHeight: 48)
        .padding(.bottom, 12)
        .televisionRow()
    }
}

extension TelevisionHeading where Actions == EmptyView {
    init(title: String) {
        self.init(title: title) { EmptyView() }
    }
}
#endif
