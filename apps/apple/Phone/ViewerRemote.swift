import SwiftUI
import TachiaiCore

#if os(tvOS)
import UIKit.UIGestureRecognizerSubclass
#endif

/// What has the remote's focus in the viewer on Apple TV (Android TV's
/// control keys in `NativePairViewer`).
enum ViewerFocus: Hashable {
    /// The video while the controls are hidden, which takes the remote's
    /// keys as Android TV's viewer does.
    case catcher
    case stop, audio, timing, more
    case scrub
    /// A skip button, by its step.
    case skip(Int64)
    case play, live
    /// A feed's own recovery button, such as Retry, shown over its video.
    case recovery(FeedSide)

    /// A control of the controls, whose focus keeps them shown.
    var holdsControls: Bool {
        switch self {
        case .catcher, .recovery: false
        default: true
        }
    }

    /// Revealing the controls may return to it: any of the controls but
    /// Stop, so that a reflexive Select never asks to stop.
    var remembered: Bool { holdsControls && self != .stop }
}

extension View {
    /// On Apple TV, ties this control to the viewer's `focus`; elsewhere
    /// focus stays the system's own.
    @ViewBuilder
    func remoteFocus(_ focus: FocusState<ViewerFocus?>.Binding, _ value: ViewerFocus) -> some View {
        #if os(tvOS)
        focused(focus, equals: value)
        #else
        self
        #endif
    }
}

#if os(tvOS)
/// What the remote's focus did in the viewer (Android TV's `overlayFocus`,
/// `startFocusPending` and focus restoration). It is no state to draw.
final class ViewerRemote {
    /// The control that last had the focus, never Stop.
    var last: ViewerFocus?
    /// The viewer opened while Play/Pause could not take the focus: it takes
    /// it once it can, unless a press came first.
    var startPending = true
    /// The next reveal puts the focus on Play/Pause: Select revealed them.
    var onPlay = false
    /// Counts the focus's moves, so that an older one does not retry.
    var placing = 0
    /// A held Left or Right on the scrub bar, stepping again.
    var holding: Task<Void, Never>?

    /// Android's key repeat: a held key repeats after 500 ms, then every
    /// 50 ms (`ViewConfiguration`'s key repeat timeout and delay). tvOS
    /// repeats no press.
    static let repeatAfterMs = 500
    static let repeatEveryMs = 50
}

/// Tells of the remote's arrow and Select presses in the window, their
/// start and their end, without taking them, as Android TV's viewer sees
/// each key: SwiftUI's move command tells neither, and the focus moves as
/// it would without this.
struct RemotePresses: UIViewRepresentable {
    /// The arrows whose swipes on the touch surface count, each one swipe
    /// as one press, where the focus engine moves nothing.
    let swiping: Set<UIPress.PressType>
    let began: @MainActor (UIPress.PressType) -> Void
    let ended: @MainActor (UIPress.PressType) -> Void
    let swiped: @MainActor (UIPress.PressType) -> Void
    /// The window's safe area, which SwiftUI's proxy leaves out once the
    /// viewer ignores it.
    let safeArea: @MainActor (EdgeInsets) -> Void

    func makeUIView(context: Context) -> Watcher {
        let view = Watcher()
        view.isUserInteractionEnabled = false
        return view
    }

    func updateUIView(_ view: Watcher, context: Context) {
        view.watching.began = began
        view.watching.ended = ended
        view.swiped = swiped
        view.swiping = swiping
        view.safeArea = safeArea
        view.tellSafeArea()
    }

    static func dismantleUIView(_ view: Watcher, coordinator: ()) {
        for recognizer in view.recognizers { recognizer.view?.removeGestureRecognizer(recognizer) }
    }

    /// Puts `watching` and the swipes on its window, through which every
    /// press and touch passes.
    final class Watcher: UIView {
        let watching = Watching.make()
        var swiped: (@MainActor (UIPress.PressType) -> Void)?
        var swiping: Set<UIPress.PressType> = [] {
            didSet { for (type, swipe) in swipes { swipe.isEnabled = swiping.contains(type) } }
        }
        /// By the arrow each stands for.
        private lazy var swipes: [UIPress.PressType: UISwipeGestureRecognizer] = {
            let directions: [(UIPress.PressType, UISwipeGestureRecognizer.Direction)] = [
                (.upArrow, .up), (.downArrow, .down), (.leftArrow, .left), (.rightArrow, .right),
            ]
            return Dictionary(
                uniqueKeysWithValues: directions.map { type, direction in
                    let recognizer = UISwipeGestureRecognizer(target: self, action: #selector(Watcher.swipe(_:)))
                    recognizer.direction = direction
                    recognizer.allowedTouchTypes = [NSNumber(value: UITouch.TouchType.indirect.rawValue)]
                    recognizer.allowedPressTypes = []
                    recognizer.cancelsTouchesInView = false
                    recognizer.isEnabled = false
                    return (type, recognizer)
                })
        }()

        var recognizers: [UIGestureRecognizer] { [watching] + Array(swipes.values) }
        var safeArea: (@MainActor (EdgeInsets) -> Void)?
        private var toldSafeArea: EdgeInsets?

        /// tvOS's safe area: the screen's edges a TV may hide.
        func tellSafeArea() {
            guard let insets = window?.safeAreaInsets else { return }
            let edges = EdgeInsets(top: insets.top, leading: insets.left, bottom: insets.bottom, trailing: insets.right)
            guard edges != toldSafeArea else { return }
            toldSafeArea = edges
            // Not while SwiftUI updates the view.
            Task { @MainActor [weak self] in self?.safeArea?(edges) }
        }

        override func safeAreaInsetsDidChange() {
            super.safeAreaInsetsDidChange()
            tellSafeArea()
        }

        override func didMoveToWindow() {
            super.didMoveToWindow()
            tellSafeArea()
            guard watching.view !== window else { return }
            for recognizer in recognizers {
                recognizer.view?.removeGestureRecognizer(recognizer)
                window?.addGestureRecognizer(recognizer)
            }
        }

        @objc private func swipe(_ recognizer: UISwipeGestureRecognizer) {
            guard recognizer.state == .ended, let type = swipes.first(where: { $0.value === recognizer })?.key
            else { return }
            swiped?(type)
        }
    }

    /// Never recognizes, so that nothing it sees is taken from the views,
    /// and nothing else stops it seeing a press end.
    final class Watching: UIGestureRecognizer {
        var began: (@MainActor (UIPress.PressType) -> Void)?
        var ended: (@MainActor (UIPress.PressType) -> Void)?
        private var down: Set<UIPress.PressType> = []

        static func make() -> Watching {
            let watching = Watching(target: nil, action: nil)
            watching.cancelsTouchesInView = false
            watching.delaysTouchesBegan = false
            watching.delaysTouchesEnded = false
            watching.allowedTouchTypes = []
            watching.allowedPressTypes = [UIPress.PressType.upArrow, .downArrow, .leftArrow, .rightArrow, .select]
                .map { NSNumber(value: $0.rawValue) }
            return watching
        }

        override func pressesBegan(_ presses: Set<UIPress>, with event: UIPressesEvent) {
            for press in presses where down.insert(press.type).inserted { began?(press.type) }
        }

        override func pressesEnded(_ presses: Set<UIPress>, with event: UIPressesEvent) { release(presses) }

        override func pressesCancelled(_ presses: Set<UIPress>, with event: UIPressesEvent) { release(presses) }

        private func release(_ presses: Set<UIPress>) {
            for press in presses where down.remove(press.type) != nil { ended?(press.type) }
            if down.isEmpty { state = .failed }
        }

        override func reset() {
            super.reset()
            for type in down { ended?(type) }
            down = []
        }

        override func canPrevent(_ preventedGestureRecognizer: UIGestureRecognizer) -> Bool { false }

        override func canBePrevented(by preventingGestureRecognizer: UIGestureRecognizer) -> Bool { false }
    }
}

/// The video while the controls are hidden: it draws nothing of its own.
struct CatcherStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View { configuration.label }
}

/// The scrub bar on Apple TV, where tvOS has no slider: a track the
/// remote's focus takes, whose thumb sits where the system slider's does.
/// Left and Right choose a position (`RemotePresses`), Select commits it.
/// Focused, it lifts and its thumb is highlighted, as tvOS shows focus.
struct ScrubTrack: View {
    @Environment(\.isFocused) private var focused
    /// Where the thumb is, from 0 to 1.
    let fraction: Double
    /// The thumb's radius, as the system slider's.
    static let radius: CGFloat = 14

    var body: some View {
        GeometryReader { space in
            let travel = max(0, space.size.width - 2 * Self.radius)
            let centre = Self.radius + travel * CGFloat(min(max(fraction, 0), 1))
            ZStack(alignment: .leading) {
                Capsule().fill(Palette.outline).frame(height: 6)
                Capsule().fill(Palette.primary).frame(width: centre, height: 6)
                Circle()
                    .fill(focused ? Color.white : Palette.primary)
                    .frame(width: 2 * Self.radius, height: 2 * Self.radius)
                    .scaleEffect(focused ? 1.3 : 1)
                    .shadow(color: .black.opacity(focused ? 0.5 : 0), radius: 6, y: 3)
                    .offset(x: centre - Self.radius)
            }
            .frame(maxHeight: .infinity)
        }
        .frame(height: 48)
        .background(Color.white.opacity(focused ? 0.15 : 0), in: RoundedRectangle(cornerRadius: 8))
        .scaleEffect(focused ? 1.02 : 1)
        .animation(.easeOut(duration: 0.15), value: focused)
        .contentShape(Rectangle())
    }
}
#endif
