import SwiftUI
import TachiaiCore
import TachiaiHost

/// The handle at the start of a row (Android's). Dragging it moves the row;
/// tapping it opens Move earlier and Move later. They are in a popover, because
/// the system's menu opens as soon as its button is touched, which leaves
/// nothing to drag. On Apple TV, which has no drag, they are the system's
/// menu, as on Android TV.
struct ReorderHandle: View {
    enum Drag {
        case began
        /// How far the row is below where it began, in the page's content.
        case moved(CGFloat)
        case dropped
        case cancelled
    }

    let label: String
    /// The row's place among the `count` shown.
    let index: Int
    let count: Int
    /// What VoiceOver says for the two moves, when that is more than they show.
    var earlier: SettingsLine?
    var later: SettingsLine?
    /// The list can be changed and has another row.
    let enabled: Bool
    /// A row is being dragged.
    let dragging: Bool
    let move: (Int) -> Void
    let drag: (Drag) -> Void
    @State private var choosing = false

    private var usable: Bool { enabled && !dragging }

    #if os(tvOS)
    var body: some View {
        Menu {
            Button(settingsText(line: .moveEarlier).render()) { move(-1) }
                .disabled(index == 0)
                .accessibilityLabel(settingsText(line: earlier ?? .moveEarlier).render())
            Button(settingsText(line: .moveLater).render()) { move(1) }
                .disabled(index == count - 1)
                .accessibilityLabel(settingsText(line: later ?? .moveLater).render())
        } label: {
            IconLabel(icon: "line.3.horizontal")
        }
        .menuOrder(.fixed)
        .disabled(!usable)
        .accessibilityLabel(label)
        .accessibilityValue(settingsText(line: .listPosition(index: Int64(index), count: Int64(count))).render())
    }
    #else
    var body: some View {
        IconLabel(icon: "line.3.horizontal")
            .disabled(!usable)
            .accessibilityHidden(true)
            .allowsHitTesting(false)
            .overlay { Control(handle: self) { choosing = true } }
            .popover(isPresented: $choosing) {
                VStack(alignment: .leading, spacing: 0) {
                    choice(.moveEarlier, earlier, -1, possible: index > 0)
                    Divider()
                    choice(.moveLater, later, 1, possible: index < count - 1)
                }
                .fixedSize()
                .presentationCompactAdaptation(.popover)
            }
            .onChange(of: usable) { if !usable { choosing = false } }
    }
    #endif

    #if !os(tvOS)
    private func choice(_ line: SettingsLine, _ spoken: SettingsLine?, _ delta: Int, possible: Bool) -> some View {
        Button {
            choosing = false
            move(delta)
        } label: {
            Text(settingsText(line: line).render())
                .foregroundStyle(possible ? Palette.text : Palette.muted)
                .padding(.horizontal, 16)
                .frame(maxWidth: .infinity, minHeight: 48, alignment: .leading)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(settingsText(line: spoken ?? line).render())
        .disabled(!possible)
    }

    private struct Control: UIViewRepresentable {
        let handle: ReorderHandle
        let choose: () -> Void

        func makeUIView(context: Context) -> HandleButton {
            let button = HandleButton()
            button.prepare()
            return button
        }

        func updateUIView(_ button: HandleButton, context: Context) { button.show(handle, choose) }

        func sizeThatFits(_ proposal: ProposedViewSize, uiView: HandleButton, context: Context) -> CGSize? {
            proposal.replacingUnspecifiedDimensions(by: CGSize(width: 48, height: 48))
        }

        static func dismantleUIView(_ button: HandleButton, coordinator: ()) { button.stop() }
    }
    #endif
}

#if !os(tvOS)
private final class HandleButton: UIButton, UIGestureRecognizerDelegate {
    /// Android's: near an end of the page, the page scrolls.
    private static let edge: CGFloat = 64
    private static let speed: CGFloat = 720

    private let pan = UIPanGestureRecognizer()
    private var handle: ReorderHandle?
    private var choose: () -> Void = {}
    private weak var page: UIScrollView?
    private var scrolling: CADisplayLink?
    /// Where the finger began, and how far that was below the row's middle.
    private var start: CGFloat = 0
    private var grip: CGFloat = 0

    func prepare() {
        addTarget(self, action: #selector(tapped), for: .touchUpInside)
        pan.maximumNumberOfTouches = 1
        pan.delegate = self
        pan.addTarget(self, action: #selector(panned))
        addGestureRecognizer(pan)
    }

    func show(_ handle: ReorderHandle, _ choose: @escaping () -> Void) {
        self.handle = handle
        self.choose = choose
        if isEnabled != handle.enabled { isEnabled = handle.enabled }
        accessibilityLabel = handle.label
        accessibilityValue = settingsText(line: .listPosition(index: Int64(handle.index), count: Int64(handle.count))).render()
    }

    func stop() {
        scrolling?.invalidate()
        scrolling = nil
    }

    @objc private func tapped() {
        if let handle, handle.enabled, !handle.dragging { choose() }
    }

    override func accessibilityActivate() -> Bool {
        tapped()
        return true
    }

    // MARK: The drag

    override func gestureRecognizerShouldBegin(_ recognizer: UIGestureRecognizer) -> Bool {
        guard recognizer === pan else { return super.gestureRecognizerShouldBegin(recognizer) }
        return handle.map { $0.enabled && !$0.dragging } ?? false
    }

    /// The page scrolls, or goes back, only if the handle is not dragged.
    func gestureRecognizer(_ recognizer: UIGestureRecognizer, shouldBeRequiredToFailBy other: UIGestureRecognizer) -> Bool {
        recognizer === pan && other is UIPanGestureRecognizer && other.view !== self
    }

    /// In the page's content, so that it also moves as the page scrolls.
    private var finger: CGFloat { pan.location(in: page).y }

    @objc private func panned() {
        switch pan.state {
        case .began:
            var view = superview
            while let next = view, !(next is UIScrollView) { view = next.superview }
            page = view as? UIScrollView
            start = finger
            grip = finger - convert(CGPoint(x: bounds.midX, y: bounds.midY), to: page).y
            handle?.drag(.began)
            stop()
            let link = CADisplayLink(target: self, selector: #selector(scrollPage))
            link.add(to: .main, forMode: .common)
            scrolling = link
        case .changed:
            handle?.drag(.moved(finger - start))
        case .ended:
            stop()
            handle?.drag(.dropped)
        case .cancelled, .failed:
            stop()
            handle?.drag(.cancelled)
        default: break
        }
    }

    @objc private func scrollPage(_ link: CADisplayLink) {
        guard let page, let handle, handle.dragging else { return }
        let inset = page.adjustedContentInset
        let offset = page.contentOffset.y
        let above = offset + inset.top + Self.edge - (finger - grip)
        let below = finger - grip - (offset + page.bounds.height - inset.bottom - Self.edge)
        let rate: CGFloat =
            if handle.index > 0, above > 0 { -min(above / Self.edge, 1) }
            else if handle.index < handle.count - 1, below > 0 { min(below / Self.edge, 1) }
            else { 0 }
        let first = -inset.top
        let last = max(first, page.contentSize.height - page.bounds.height + inset.bottom)
        let next = min(max(offset + rate * Self.speed * min(link.targetTimestamp - link.timestamp, 0.05), first), last)
        guard rate != 0, next != offset else { return }
        page.contentOffset.y = next
        handle.drag(.moved(finger - start))
    }
}
#endif
