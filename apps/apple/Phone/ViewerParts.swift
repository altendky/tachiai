import AVFoundation
import SwiftUI
import TachiaiCore
import TachiaiHost

/// A player's video, whole, within the pane, with Translate text in
/// video's chips over it (#664).
struct PlayerPicture: UIViewRepresentable {
    let player: AVPlayer?
    var text: FrameTextShown?
    var insets = ViewerInsets(top: 0, right: 0, bottom: 0)
    /// Told the displayed video's size in pixels, which sizes the sampled
    /// pictures.
    var shown: ((_ width: Int32, _ height: Int32) -> Void)?

    func makeUIView(context: Context) -> Picture { Picture() }

    func updateUIView(_ view: Picture, context: Context) {
        view.shown = shown
        view.chips.shown = text
        view.chips.insets = insets
        guard view.picture.player !== player else { return }
        view.picture.player = player
    }

    static func dismantleUIView(_ view: Picture, coordinator: ()) {
        view.picture.player = nil
        view.chips.shown = nil
    }

    final class Picture: UIView {
        override static var layerClass: AnyClass { AVPlayerLayer.self }
        var picture: AVPlayerLayer { layer as! AVPlayerLayer }
        let chips = FrameTextChips()
        var shown: ((Int32, Int32) -> Void)?
        private var watching: NSKeyValueObservation?
        private var reported: CGSize?

        override init(frame: CGRect) {
            super.init(frame: frame)
            addSubview(chips)
            // The video's place changes once its size is known.
            watching = picture.observe(\.videoRect) { [weak self] _, _ in
                guard let self else { return }
                Task { @MainActor [weak self] in self?.setNeedsLayout() }
            }
        }

        required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

        override func layoutSubviews() {
            super.layoutSubviews()
            chips.frame = bounds
            let video = picture.videoRect
            chips.video = video
            let scale = window?.screen.scale ?? traitCollection.displayScale
            let pixels = CGSize(width: (video.width * scale).rounded(), height: (video.height * scale).rounded())
            if pixels != reported {
                reported = pixels
                shown?(Int32(pixels.width), Int32(pixels.height))
            }
        }
    }
}

/// ⋯ More: the system's menu on the viewer's own control. UIKit's button is
/// used because SwiftUI's menu does not say when it is open, which keeps the
/// controls shown; tvOS has no such button.
struct MoreButton: View {
    let model: ViewerModel

    #if os(tvOS)
    /// On Apple TV, SwiftUI's menu, with the floating feed's submenus. It
    /// does not say when it is open: the viewer learns it from the focus,
    /// which the open menu takes.
    var body: some View {
        Menu {
            ForEach(Array(model.controls.menu.enumerated()), id: \.offset) { _, item in
                if item.items.isEmpty {
                    choice(item)
                } else {
                    Menu(item.title) {
                        ForEach(Array(item.items.enumerated()), id: \.offset) { _, choice in self.choice(choice) }
                    }
                    .menuOrder(.fixed)
                    .disabled(!item.enabled)
                }
            }
        } label: {
            Text("⋯")
        }
        .menuOrder(.fixed)
        .accessibilityLabel(viewerText(line: .more).render())
    }

    private func choice(_ item: ViewerModel.MenuItem) -> some View {
        Button {
            model.choose(item.action)
        } label: {
            if item.checked == true { Label(item.title, systemImage: "checkmark") } else { Text(item.title) }
        }
        .disabled(!item.enabled)
    }
    #else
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
                    UIAction(
                        title: item.title, attributes: item.enabled ? [] : .disabled,
                        state: item.checked == true ? .on : .off
                    ) { _ in model.choose(item.action) }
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
    #endif
}

/// Which way the iPhone is held. As on Android, the viewer opens in landscape
/// and ⋯ More turns it; other screens follow the phone. An iPad window keeps
/// its shape, and the viewer takes the layout asked for instead, as does a TV.
@MainActor
enum Orientation {
    /// The display's pixels, held upright.
    static var display: CGSize { UIScreen.main.nativeBounds.size }

    #if os(tvOS)
    static let turns = false
    #else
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
            // The viewer's status bar window too, which is above the app's.
            for window in scene.windows { window.rootViewController?.setNeedsUpdateOfSupportedInterfaceOrientations() }
            // iOS may refuse while the app leaves the screen, and calls this
            // on a queue of its own.
            scene.requestGeometryUpdate(.iOS(interfaceOrientations: orientation)) { @Sendable _ in }
        }
    }
    #endif
}

#if os(iOS)
/// The status bar's time and icons are light while the viewer is open, over
/// its black, as Android's viewer paints the system bars black with light
/// icons (#1956); other screens keep the system's. SwiftUI gives a view no say
/// over the status bar, so a window of its own above the app's, which shows
/// nothing and takes no touches, asks for it.
@MainActor
enum ViewerStatusBar {
    private static var window: UIWindow?

    static func show() {
        guard window == nil, let scene = UIApplication.shared.connectedScenes
            .compactMap({ $0 as? UIWindowScene }).first(where: { $0.keyWindow != nil })
        else { return }
        let window = Window(windowScene: scene)
        window.windowLevel = .normal + 1
        window.isUserInteractionEnabled = false
        window.accessibilityElementsHidden = true
        window.rootViewController = Light()
        window.isHidden = false
        self.window = window
    }

    static func hide() {
        window?.isHidden = true
        window = nil
    }

    /// Touches, and accessibility's, go to the app's window beneath.
    private final class Window: UIWindow {
        override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? { nil }
    }

    private final class Light: UIViewController {
        override func loadView() {
            view = UIView()
            view.backgroundColor = .clear
            view.isUserInteractionEnabled = false
        }

        override var preferredStatusBarStyle: UIStatusBarStyle { .lightContent }
        /// The topmost window may decide the screen's orientation.
        override var supportedInterfaceOrientations: UIInterfaceOrientationMask { Orientation.allowed }
    }
}

final class PhoneDelegate: NSObject, UIApplicationDelegate {
    func application(
        _ application: UIApplication, supportedInterfaceOrientationsFor window: UIWindow?
    ) -> UIInterfaceOrientationMask {
        Orientation.allowed
    }
}
#endif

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
