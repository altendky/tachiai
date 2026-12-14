import AVFoundation
import SwiftUI
import TachiaiCore
import TachiaiHost

/// A player's video, whole, within the pane.
struct PlayerPicture: UIViewRepresentable {
    let player: AVPlayer?

    func makeUIView(context: Context) -> Picture { Picture() }

    func updateUIView(_ view: Picture, context: Context) {
        guard view.picture.player !== player else { return }
        view.picture.player = player
    }

    static func dismantleUIView(_ view: Picture, coordinator: ()) {
        view.picture.player = nil
    }

    final class Picture: UIView {
        override static var layerClass: AnyClass { AVPlayerLayer.self }
        var picture: AVPlayerLayer { layer as! AVPlayerLayer }
    }
}

/// ⋯ More: the system's menu on the viewer's own control. UIKit's button is
/// used because SwiftUI's menu does not say when it is open, which keeps the
/// controls shown.
struct MoreButton: View {
    let model: ViewerModel

    var body: some View {
        Button("⋯") {}
            .accessibilityHidden(true)
            .allowsHitTesting(false)
            .overlay { MenuOpener(model: model, items: model.controls.menu) }
    }

    private struct MenuOpener: UIViewRepresentable {
        let model: ViewerModel
        let items: [ViewerModel.MenuItem]

        func makeUIView(context: Context) -> Opener {
            let button = Opener()
            button.showsMenuAsPrimaryAction = true
            button.preferredMenuElementOrder = .fixed
            button.accessibilityLabel = viewerText(line: .more).render()
            button.opened = { model.menuOpen = $0 }
            return button
        }

        func updateUIView(_ button: Opener, context: Context) {
            guard button.items != items else { return }
            button.items = items
            button.menu = UIMenu(
                children: items.map { item in
                    UIAction(title: item.title, attributes: item.enabled ? [] : .disabled) { _ in model.choose(item.action) }
                })
        }
    }

    final class Opener: UIButton {
        var items: [ViewerModel.MenuItem] = []
        var opened: ((Bool) -> Void)?

        override func contextMenuInteraction(
            _ interaction: UIContextMenuInteraction, willDisplayMenuFor configuration: UIContextMenuConfiguration,
            animator: (any UIContextMenuInteractionAnimating)?
        ) {
            super.contextMenuInteraction(interaction, willDisplayMenuFor: configuration, animator: animator)
            opened?(true)
        }

        override func contextMenuInteraction(
            _ interaction: UIContextMenuInteraction, willEndFor configuration: UIContextMenuConfiguration,
            animator: (any UIContextMenuInteractionAnimating)?
        ) {
            super.contextMenuInteraction(interaction, willEndFor: configuration, animator: animator)
            opened?(false)
        }
    }
}

/// Which way the iPhone is held. As on Android, the viewer opens in landscape
/// and ⋯ More turns it; other screens follow the phone. An iPad window keeps
/// its shape, and the viewer takes the layout asked for instead.
@MainActor
enum Orientation {
    /// The display's pixels, held upright.
    static var display: CGSize { UIScreen.main.nativeBounds.size }

    static let turns = UIDevice.current.userInterfaceIdiom == .phone
    private static let screens: UIInterfaceOrientationMask = turns ? .allButUpsideDown : .all
    fileprivate static var allowed = screens

    static func ask(_ orientation: UIInterfaceOrientationMask) {
        guard turns else { return }
        allowed = orientation
        turn(to: orientation)
    }

    /// Follows the phone again, upright unless it is held sideways.
    static func release() {
        guard turns else { return }
        allowed = screens
        turn(to: UIDevice.current.orientation.isLandscape ? screens : .portrait)
    }

    private static func turn(to orientation: UIInterfaceOrientationMask) {
        for case let scene as UIWindowScene in UIApplication.shared.connectedScenes {
            scene.keyWindow?.rootViewController?.setNeedsUpdateOfSupportedInterfaceOrientations()
            // iOS may refuse while the app leaves the screen, and calls this
            // on a queue of its own.
            scene.requestGeometryUpdate(.iOS(interfaceOrientations: orientation)) { @Sendable _ in }
        }
    }
}

final class PhoneDelegate: NSObject, UIApplicationDelegate {
    func application(
        _ application: UIApplication, supportedInterfaceOrientationsFor window: UIWindow?
    ) -> UIInterfaceOrientationMask {
        Orientation.allowed
    }
}

/// The app's audio session, held while a feed may play.
@MainActor
final class DeviceAudio: NSObject, PlaybackAudio {
    var lost: (() -> Void)?
    var outputChanged: ((AudioOutputEvent) -> Void)?

    override init() {
        super.init()
        NotificationCenter.default.addObserver(
            self, selector: #selector(routeChanged), name: AVAudioSession.routeChangeNotification,
            object: AVAudioSession.sharedInstance())
        NotificationCenter.default.addObserver(
            self, selector: #selector(interrupted), name: AVAudioSession.interruptionNotification,
            object: AVAudioSession.sharedInstance())
    }

    @objc private nonisolated func interrupted(_ note: Notification) {
        let type = (note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt).flatMap { AVAudioSession.InterruptionType(rawValue: $0) }
        guard type == .began else { return }
        Task { @MainActor in lost?() }
    }

    @objc private nonisolated func routeChanged(_ note: Notification) {
        let reason = (note.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt)
            .flatMap { AVAudioSession.RouteChangeReason(rawValue: $0) }
        let event: AudioOutputEvent
        switch reason {
        case .oldDeviceUnavailable: event = .lost
        case .newDeviceAvailable: event = .connected
        default: return
        }
        Task { @MainActor in outputChanged?(event) }
    }

    func acquire() -> Bool {
        let session = AVAudioSession.sharedInstance()
        do {
            try session.setCategory(.playback, mode: .moviePlayback)
            try session.setActive(true)
            return true
        } catch {
            return false
        }
    }

    func giveUp() {
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }
}
