import CoreImage.CIFilterBuiltins
import SwiftUI
import TachiaiCore

/// A sign-in's activation link as a QR code, for approving on another device
/// (Android's `DeviceActivationQr`): Twitch's activation, or ABEMA's TV
/// sign-in with its own lines. It is drawn here and kept nowhere.
struct ActivationQR: View {
    private let modules: CGImage?
    private let label: SettingsLine
    private let help: SettingsLine
    private let unavailable: SettingsLine
    @Environment(\.television) private var television

    init(
        link: String, label: SettingsLine = .twitchActivationQr, help: SettingsLine = .twitchActivationQrHelp,
        unavailable: SettingsLine = .twitchActivationQrUnavailable
    ) {
        modules = Self.modules(link)
        self.label = label
        self.help = help
        self.unavailable = unavailable
    }

    var body: some View {
        if let modules {
            Text(settingsText(line: help).render())
            Image(decorative: modules, scale: 1)
                .interpolation(.none)
                .resizable()
                .aspectRatio(1, contentMode: .fit)
                // The quiet zone, in modules.
                .modifier(QuietZone(modules: modules.width))
                .frame(maxWidth: largest)
                .frame(maxWidth: .infinity)
                .accessibilityElement()
                .accessibilityLabel(settingsText(line: label).render())
                .accessibilityAddTraits(.isImage)
        } else {
            Text(settingsText(line: unavailable).render())
        }
    }

    /// The code's largest size: 320 points, as Android's 320 dp, or on a TV
    /// half the screen's height. Android TV caps its 320 dp at half the
    /// screen's height, which is less on every TV (270 of a 1080p TV's
    /// 540 dp), so its code is half the screen's height too.
    private var largest: CGFloat {
        television ? UIScreen.main.bounds.height / 2 : 320
    }

    private static func modules(_ link: String) -> CGImage? {
        let filter = CIFilter.qrCodeGenerator()
        filter.message = Data(link.utf8)
        filter.correctionLevel = switch twitchActivationQr().errorCorrection {
        case .l: "L"
        case .m: "M"
        case .q: "Q"
        case .h: "H"
        }
        // One pixel for each module, with one module of margin around them.
        guard let image = filter.outputImage else { return nil }
        let code = image.extent.insetBy(dx: 1, dy: 1)
        return CIContext().createCGImage(image, from: code)
    }

    private struct QuietZone: ViewModifier {
        let modules: Int

        func body(content: Content) -> some View {
            let margin = CGFloat(twitchActivationQr().margin)
            GeometryReader { space in
                let module = space.size.width / (CGFloat(modules) + 2 * margin)
                content.padding(module * margin)
            }
            .aspectRatio(1, contentMode: .fit)
            .background(.white)
        }
    }
}
