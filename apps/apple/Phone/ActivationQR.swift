import CoreImage.CIFilterBuiltins
import SwiftUI
import TachiaiCore

/// A sign-in's activation link as a QR code, for approving on another device
/// (Android's `TwitchActivationQr`). It is drawn here and kept nowhere.
struct ActivationQR: View {
    private let modules: CGImage?

    init(link: String) {
        modules = Self.modules(link)
    }

    var body: some View {
        if let modules {
            Text(settingsText(line: .twitchActivationQrHelp).render())
            Image(decorative: modules, scale: 1)
                .interpolation(.none)
                .resizable()
                .aspectRatio(1, contentMode: .fit)
                // The quiet zone, in modules.
                .modifier(QuietZone(modules: modules.width))
                .frame(maxWidth: 320)
                .frame(maxWidth: .infinity)
                .accessibilityElement()
                .accessibilityLabel(settingsText(line: .twitchActivationQr).render())
                .accessibilityAddTraits(.isImage)
        } else {
            Text(settingsText(line: .twitchActivationQrUnavailable).render())
        }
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
