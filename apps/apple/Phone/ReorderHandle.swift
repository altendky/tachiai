import SwiftUI
import TachiaiCore
import TachiaiHost

/// The handle at the start of a row (Android's). Dragging it moves the row;
/// tapping it opens a menu with Move earlier and Move later. UIKit's button is
/// used because SwiftUI's menu opens as soon as it is touched, so it cannot
/// also be dragged.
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
    /// The list can be changed and has another row.
    let enabled: Bool
    /// A row is being dragged.
    let dragging: Bool
    let move: (Int) -> Void
    let drag: (Drag) -> Void

    var body: some View {
        IconLabel(icon: "line.3.horizontal")
            .disabled(!enabled || dragging)
            .accessibilityHidden(true)
            .allowsHitTesting(false)
            .overlay { Control(handle: self) }
    }

    private struct Control: UIViewRepresentable {
        let handle: ReorderHandle

        func makeUIView(context: Context) -> HandleButton {
            let button = HandleButton()
            button.prepare()
            return button
        }

        func updateUIView(_ button: HandleButton, context: Context) { button.show(handle) }

        func sizeThatFits(_ proposal: ProposedViewSize, uiView: HandleButton, context: Context) -> CGSize? {
            proposal.replacingUnspecifiedDimensions(by: CGSize(width: 48, height: 48))
        }

        static func dismantleUIView(_ button: HandleButton, coordinator: ()) { button.stop() }
    }
}

private final class HandleButton: UIButton, UIGestureRecognizerDelegate {
    /// Android's: near an end of the page, the page scrolls.
    private static let edge: CGFloat = 64
    private static let speed: CGFloat = 720

    private let pan = UIPanGestureRecognizer()
    private var handle: ReorderHandle?
    private weak var page: UIScrollView?
    private var scrolling: CADisplayLink?
    /// Where the finger began, and how far that was below the row's middle.
    private var start: CGFloat = 0
    private var grip: CGFloat = 0

    func prepare() {
        preferredMenuElementOrder = .fixed
        addTarget(self, action: #selector(tapped), for: .touchUpInside)
        pan.maximumNumberOfTouches = 1
        pan.delegate = self
        pan.addTarget(self, action: #selector(panned))
        addGestureRecognizer(pan)
    }

    func show(_ handle: ReorderHandle) {
        self.handle = handle
        if isEnabled != handle.enabled { isEnabled = handle.enabled }
        accessibilityLabel = handle.label
        accessibilityValue = settingsText(line: .listPosition(index: Int64(handle.index), count: Int64(handle.count))).render()
        if #unavailable(iOS 17.4) {
            // A menu cannot be opened from code, so the system opens it.
            menu = moves(handle)
            showsMenuAsPrimaryAction = true
        }
    }

    func stop() {
        scrolling?.invalidate()
        scrolling = nil
    }

    // MARK: The menu

    private func moves(_ handle: ReorderHandle) -> UIMenu {
        func item(_ line: SettingsLine, _ delta: Int, _ possible: Bool) -> UIAction {
            UIAction(title: settingsText(line: line).render(), attributes: possible ? [] : .disabled) { _ in handle.move(delta) }
        }
        return UIMenu(children: [
            item(.moveEarlier, -1, handle.index > 0),
            item(.moveLater, 1, handle.index < handle.count - 1),
        ])
    }

    @objc private func tapped() {
        guard let handle, handle.enabled, !handle.dragging, !showsMenuAsPrimaryAction else { return }
        if #available(iOS 17.4, *) {
            // It has a menu only while that is open: with one, a long press
            // would open it instead of beginning a drag.
            menu = moves(handle)
            showsMenuAsPrimaryAction = true
            performPrimaryAction()
        }
    }

    override func contextMenuInteraction(
        _ interaction: UIContextMenuInteraction, willEndFor configuration: UIContextMenuConfiguration,
        animator: (any UIContextMenuInteractionAnimating)?
    ) {
        super.contextMenuInteraction(interaction, willEndFor: configuration, animator: animator)
        guard #available(iOS 17.4, *) else { return }
        let close = { [self] in
            showsMenuAsPrimaryAction = false
            menu = nil
        }
        if let animator { animator.addCompletion(close) } else { close() }
    }

    override func accessibilityActivate() -> Bool {
        guard #available(iOS 17.4, *) else { return super.accessibilityActivate() }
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
