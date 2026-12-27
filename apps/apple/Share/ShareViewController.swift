import SwiftUI
import TachiaiCore
import TachiaiHost
import UIKit
import UniformTypeIdentifiers
#if canImport(os)
import os
#endif

// The core's bindings declare their own Text. In this module a plain Text is
// SwiftUI's; the core's is TachiaiCore.Text.
typealias Text = SwiftUI.Text

/// The Share extension's sheet (#1841): Android's `AbemaShareActivity` and the
/// Manage streams it opens, over the app that shared. Done and Cancel end the
/// request, which returns to that app.
@objc(ShareViewController)
final class ShareViewController: UIViewController {
    /// The sheet on screen, whose window holds ABEMA's hidden pages.
    static weak var shown: ShareViewController?

    private var model: ShareModel?

    override func viewDidLoad() {
        super.viewDidLoad()
        Self.shown = self
        let model = ShareModel { [weak self] action in self?.finish(action) }
        self.model = model
        let host = UIHostingController(rootView: ShareScreen(model: model))
        addChild(host)
        host.view.frame = view.bounds
        host.view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        view.addSubview(host.view)
        host.didMove(toParent: self)
        let attachments = (extensionContext?.inputItems ?? []).compactMap { $0 as? NSExtensionItem }.flatMap { $0.attachments ?? [] }
        Task { await model.start(Self.text(of: attachments)) }
        let center = NotificationCenter.default
        center.addObserver(self, selector: #selector(left), name: .NSExtensionHostDidEnterBackground, object: nil)
        center.addObserver(self, selector: #selector(returned), name: .NSExtensionHostWillEnterForeground, object: nil)
    }

    @objc private func left() { model?.background() }

    @objc private func returned() { model?.foreground() }

    private func finish(_ action: ShareModel.Ending) {
        ShareLog.line("END", [ShareLog.name(.action, action.rawValue), ShareLog.number(.peak, ShareLog.peakMb())])
        extensionContext?.completeRequest(returningItems: [])
    }

    // MARK: The shared item

    /// Kinds that make an attachment rich content or a file, which Android's
    /// share entry refuses, whatever plain text it also offers.
    private static let refused: [UTType] = [.fileURL, .html, .rtf, .rtfd, .flatRTFD, .image, .audiovisualContent, .pdf]

    /// The text of the one attachment shared: a web address, or plain text.
    /// Nil for anything else; the sender's other metadata is never read.
    private static func text(of attachments: [NSItemProvider]) async -> String? {
        guard attachments.count == 1, let attachment = attachments.first else { return nil }
        let kinds = attachment.registeredTypeIdentifiers.compactMap { UTType($0) }
        guard !kinds.contains(where: { kind in refused.contains { kind.conforms(to: $0) } }) else { return nil }
        if kinds.contains(where: { $0.conforms(to: .url) }) {
            let url: URL? = await withCheckedContinuation { continuation in
                _ = attachment.loadObject(ofClass: URL.self) { @Sendable url, _ in continuation.resume(returning: url) }
            }
            return url.flatMap { $0.isFileURL ? nil : $0.absoluteString }
        }
        if kinds.contains(where: { $0.conforms(to: .plainText) }) {
            return await withCheckedContinuation { continuation in
                _ = attachment.loadObject(ofClass: String.self) { @Sendable text, _ in continuation.resume(returning: text) }
            }
        }
        return nil
    }
}

/// The extension's lines in the device's log, in Debug builds only: names,
/// counts and its peak memory, never the shared text or a provider's data.
enum ShareLog {
    static func line(_ event: String, _ fields: [DiagnosticField] = []) {
        #if DEBUG && canImport(os)
        let line = diagnosticEventLine(tag: .share, event: event, fields: fields)
        Logger(subsystem: "net.fstab.tachiai", category: "share").notice("\(line, privacy: .public)")
        #endif
    }

    static func name(_ key: DiagnosticKey, _ value: String) -> DiagnosticField {
        DiagnosticField(key: key, value: .name(value: value))
    }

    static func number(_ key: DiagnosticKey, _ value: Int) -> DiagnosticField {
        DiagnosticField(key: key, value: .number(value: Int64(value)))
    }

    /// The process's peak resident memory so far, in MB: the extension's limit
    /// is about 120 MB.
    static func peakMb() -> Int {
        var usage = rusage()
        guard getrusage(RUSAGE_SELF, &usage) == 0 else { return -1 }
        // Darwin reports bytes.
        return Int(usage.ru_maxrss) / (1024 * 1024)
    }
}
