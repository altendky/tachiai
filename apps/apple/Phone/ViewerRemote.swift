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
    /// The open panel's Back to the controls and Fit video.
    case panelBack, fit
    /// Audio: the volume and the balance, the nudge toward a feed, a feed's
    /// mute and Centre mix.
    case volume, balance
    case nudge(FeedSide)
    case mute(FeedSide)
    case centre
    /// Timing: a step, by how much later it moves A relative to B, a feed's
    /// Mark and the pair offset.
    case step(Int64)
    case mark(FeedSide)
    case offset
    /// Quality: a field's choices, its Save and its Reset.
    case qualityChoose(FeedSide, QualityKind)
    case qualitySave(FeedSide, QualityKind)
    case qualityReset(FeedSide, QualityKind)
    /// Status: a place its text scrolls to, by its order, unseen as Android
    /// TV's scroll view's own focus is.
    case reading(Int)

    /// A control of the controls, whose focus keeps them shown.
    var holdsControls: Bool {
        switch self {
        case .catcher, .recovery: false
        default: true
        }
    }

    /// A control of the open panel, which the panel remembers (Android's
    /// `panelFocus`).
    var inPanel: Bool {
        switch self {
        case .panelBack, .fit, .volume, .balance, .nudge, .mute, .centre, .step, .mark, .offset, .qualityChoose,
            .qualitySave, .qualityReset:
            true
        default: false
        }
    }

    /// Revealing the controls may return to it: any of the bars' controls but
    /// Stop, so that a reflexive Select never asks to stop (Android's
    /// `overlayFocus`). Neither it nor the panel remembers Status's places,
    /// as Android's scroll view is no control.
    var remembered: Bool {
        if case .reading = self { return false }
        return holdsControls && !inPanel && self != .stop
    }

    /// It opens a menu, which takes the focus from the viewer while it is
    /// open.
    var opensMenu: Bool {
        switch self {
        case .more, .qualityChoose: true
        default: false
        }
    }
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
/// `panelFocus`, `panelReturnFocus`, `pendingFocus`, `startFocusPending` and
/// focus restoration). It is no state to draw.
final class ViewerRemote {
    /// The bars' control that last had the focus, never Stop.
    var last: ViewerFocus?
    /// Each panel's control that last had the focus.
    var panelLast: [ViewerPanel: ViewerFocus] = [:]
    /// What opened the open panel: it has the focus back once the panel
    /// closes.
    var opener: ViewerFocus?
    /// A control that lost the focus as it was disabled, and the panel then
    /// open: it takes the focus back whenever it is enabled again, until the
    /// remote moves the focus or presses it, and meanwhile Select presses
    /// nothing else.
    var pending: (focus: ViewerFocus, panel: ViewerPanel?)?
    /// Waits for `pending` to be enabled.
    var awaiting: Task<Void, Never>?
    /// The viewer opened while Play/Pause could not take the focus: it takes
    /// it once it can, unless a press came first.
    var startPending = true
    /// The next reveal puts the focus on Play/Pause: Select revealed them.
    var onPlay = false
    /// Counts the focus's moves, so that an older one does not retry.
    var placing = 0
    /// A held Left or Right on the scrub bar, the volume or the balance,
    /// stepping again, or a held Select on a nudge, nudging again.
    var holding: Task<Void, Never>?
    /// The held Select nudged again, so its release nudges no more (Android's
    /// long click).
    var nudged = false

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
    /// Whether a press is taken from the views as it starts, so that the
    /// focused control does not act on it.
    let takes: @MainActor (UIPress.PressType) -> Bool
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
        view.watching.takes = takes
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

    /// Recognizes only a press it takes, so that nothing else it sees is
    /// taken from the views, and nothing else stops it seeing a press end.
    final class Watching: UIGestureRecognizer {
        var takes: (@MainActor (UIPress.PressType) -> Bool)?
        var began: (@MainActor (UIPress.PressType) -> Void)?
        var ended: (@MainActor (UIPress.PressType) -> Void)?
        private var down: Set<UIPress.PressType> = []
        /// Presses taken from the views.
        private var taken: Set<UIPress.PressType> = []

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
            for press in presses where down.insert(press.type).inserted {
                if takes?(press.type) == true { taken.insert(press.type) }
                began?(press.type)
            }
            // Recognized, it cancels the press in the views.
            if !taken.isEmpty, state == .possible {
                cancelsTouchesInView = true
                state = .began
            }
        }

        override func pressesEnded(_ presses: Set<UIPress>, with event: UIPressesEvent) { release(presses) }

        override func pressesCancelled(_ presses: Set<UIPress>, with event: UIPressesEvent) { release(presses) }

        private func release(_ presses: Set<UIPress>) {
            for press in presses where down.remove(press.type) != nil { ended?(press.type) }
            if down.isEmpty { state = taken.isEmpty ? .failed : .ended }
        }

        override func reset() {
            super.reset()
            for type in down { ended?(type) }
            down = []
            taken = []
            cancelsTouchesInView = false
        }

        override func canPrevent(_ preventedGestureRecognizer: UIGestureRecognizer) -> Bool { !taken.isEmpty }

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
/// Focused, it lifts and its thumb is highlighted, as tvOS shows focus. The
/// Audio panel's volume and balance are the same, which Left and Right step.
struct ScrubTrack: View {
    @Environment(\.isFocused) private var focused
    /// Where the thumb is, from 0 to 1.
    let fraction: Double
    var tint = Palette.primary
    /// The thumb's radius, as the system slider's.
    static let radius: CGFloat = 14

    var body: some View {
        GeometryReader { space in
            let travel = max(0, space.size.width - 2 * Self.radius)
            let centre = Self.radius + travel * CGFloat(min(max(fraction, 0), 1))
            ZStack(alignment: .leading) {
                Capsule().fill(Palette.outline).frame(height: 6)
                Capsule().fill(tint).frame(width: centre, height: 6)
                Circle()
                    .fill(focused ? Color.white : tint)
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
