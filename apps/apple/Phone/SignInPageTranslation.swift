import SwiftUI
import TachiaiCore
import TachiaiHost
import UIKit
import WebKit

/// The sign-in header's Translate checkbox (#1936): off the first time, then
/// as this device last left it.
struct SignInTranslateCheckbox: View {
    let checked: Bool
    let toggle: (Bool) -> Void

    var body: some View {
        let label = signInTranslationText(line: .choice).render()
        Button {
            toggle(!checked)
        } label: {
            HStack(spacing: 4) {
                Image(systemName: checked ? "checkmark.square.fill" : "square")
                    .font(.title3)
                Text(label)
            }
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .fixedSize()
        .accessibilityLabel(label)
        .accessibilityAddTraits(checked ? [.isToggle, .isSelected] : .isToggle)
    }
}

/// The view a sign-in page's web view sits in, which says when its size
/// changes.
final class SignInPageHost: UIView {
    var resized: ((CGSize) -> Void)?
    private var size: CGSize = .zero

    override func layoutSubviews() {
        super.layoutSubviews()
        guard bounds.size != size else { return }
        size = bounds.size
        resized?(size)
    }
}

/// A sign-in page's translation (#1936): the chips over the page and its
/// pictures for the shared reader. The chips never take touches, which go
/// to the page. A picture is WebKit's snapshot of what the page shows:
/// nothing is injected into the page, no script runs in it, no handler is
/// added and its DOM is never read. Pictures, and the text read from them,
/// which can include the email being typed, stay in memory and go when
/// translation stops.
@MainActor
final class SignInPageTranslation: SignInPageCapturing {
    private weak var web: WKWebView?
    private let chips: FrameTextChips
    private let reader: SignInTextReader
    private var watching: [NSKeyValueObservation] = []

    init(web: WKWebView, in host: SignInPageHost, reader make: SignInPageReader) {
        self.web = web
        let chips = FrameTextChips()
        self.chips = chips
        reader = make { shown in chips.shown = shown }
        chips.frame = web.frame
        chips.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        chips.video = CGRect(origin: .zero, size: web.bounds.size)
        // Above the page; it never takes touches.
        host.addSubview(chips)
        host.resized = { [weak self] size in self?.resized(size) }
        // Scrolling, zooming and the keyboard move the page under the chips.
        watching = [
            web.scrollView.observe(\.contentOffset, options: [.old, .new]) { [weak self] _, change in
                guard change.oldValue != change.newValue else { return }
                Task { @MainActor [weak self] in self?.reader.pageChanged(.moved) }
            },
            web.scrollView.observe(\.zoomScale, options: [.old, .new]) { [weak self] _, change in
                guard change.oldValue != change.newValue else { return }
                Task { @MainActor [weak self] in self?.reader.pageChanged(.moved) }
            },
        ]
    }

    /// Translates the page while `on`.
    func set(_ on: Bool) {
        guard on else { return reader.stop() }
        guard !reader.running else { return }
        reader.start(self)
        if web?.isLoading == true { reader.pageChanged(.loadStarted) }
    }

    func loadStarted() { reader.pageChanged(.loadStarted) }

    func loaded() { reader.pageChanged(.loaded) }

    func close() {
        watching = []
        reader.close()
        chips.removeFromSuperview()
    }

    private func resized(_ size: CGSize) {
        chips.video = CGRect(origin: .zero, size: size)
        reader.pageChanged(.moved)
    }

    // MARK: SignInPageCapturing

    var pageSize: CGSize? {
        guard let web, web.window != nil, web.bounds.width > 0, web.bounds.height > 0 else { return nil }
        return web.bounds.size
    }

    func capture(width: Int) async -> CGImage? {
        guard let web, web.window != nil, web.bounds.width > 0 else { return nil }
        let configuration = WKSnapshotConfiguration()
        // In points: the picture is about `width` pixels wide.
        configuration.snapshotWidth = NSNumber(value: Double(width) / Double(max(1, web.traitCollection.displayScale)))
        return await withCheckedContinuation { continuation in
            web.takeSnapshot(with: configuration) { image, _ in continuation.resume(returning: image?.cgImage) }
        }
    }
}
