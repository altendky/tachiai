import SwiftUI

/// Android's palette (`res/values*/prototype-colors.xml`), in light and dark.
enum Palette {
    static let background = Color(uiColor: themed(light: 0xFAF8F3, dark: 0x171A1C))
    static let text = Color(uiColor: noticeText)
    static let muted = Color(uiColor: themed(light: 0x54615D, dark: 0xBAC7C4))
    static let primary = Color(uiColor: themed(light: 0x795900, dark: 0xE6B866))
    static let onPrimary = Color(uiColor: themed(light: 0xFFFFFF, dark: 0x302200))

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
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Text(title)
                .foregroundStyle(enabled ? Palette.onPrimary : Palette.muted)
        }
        .buttonStyle(.borderedProminent)
        .buttonBorderShape(.capsule)
    }
}

extension View {
    /// Fills the screen with the app's background and text colour.
    func screen() -> some View {
        frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            .foregroundStyle(Palette.text)
            .background(Palette.background)
    }

    /// A page reached from another: its title beside the system's Back, on two
    /// lines when long.
    func page(_ title: String) -> some View {
        screen()
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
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
