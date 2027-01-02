#if os(iOS)
import AVFoundation
import SwiftUI

/// The camera's view for Scan QR code (#2041, Android's
/// `RouteTransferScanner`): QR codes are read on the device, and each text goes
/// to `found`, which says whether it was taken. Nothing it sees is saved,
/// logged or sent anywhere.
struct RouteTransferScanner: UIViewRepresentable {
    let found: (String) -> Bool

    /// Whether the device has a camera, which Scan QR code needs.
    static let available = AVCaptureDevice.default(for: .video) != nil

    /// Whether the app may use the camera, asked for only now, when Scan QR
    /// code is chosen.
    static func allowed() async -> Bool {
        switch AVCaptureDevice.authorizationStatus(for: .video) {
        case .authorized: return true
        case .notDetermined: return await AVCaptureDevice.requestAccess(for: .video)
        default: return false
        }
    }

    func makeUIView(context: Context) -> Preview {
        let preview = Preview()
        preview.found = found
        preview.start()
        return preview
    }

    func updateUIView(_ preview: Preview, context: Context) { preview.found = found }

    static func dismantleUIView(_ preview: Preview, coordinator: ()) { preview.stop() }

    final class Preview: UIView, AVCaptureMetadataOutputObjectsDelegate {
        override class var layerClass: AnyClass { AVCaptureVideoPreviewLayer.self }

        var found: (String) -> Bool = { _ in false }
        private let capture = Capture()
        private var taken = false

        func start() {
            guard let layer = layer as? AVCaptureVideoPreviewLayer else { return }
            layer.videoGravity = .resizeAspectFill
            layer.session = capture.session
            if capture.configure(self) { capture.run() }
        }

        func stop() { capture.stop() }

        nonisolated func metadataOutput(
            _ output: AVCaptureMetadataOutput, didOutput metadataObjects: [AVMetadataObject], from connection: AVCaptureConnection
        ) {
            let texts = metadataObjects.compactMap { ($0 as? AVMetadataMachineReadableCodeObject)?.stringValue }
            // Its delegate queue is the main queue.
            MainActor.assumeIsolated { read(texts) }
        }

        private func read(_ texts: [String]) {
            guard !taken else { return }
            for text in texts where found(text) {
                taken = true
                stop()
                return
            }
        }
    }

    /// The capture session, which starts and stops on its own queue.
    final class Capture: @unchecked Sendable {
        let session = AVCaptureSession()
        private let queue = DispatchQueue(label: "route-transfer-scan")

        /// The back camera into a QR code reader that reports to `delegate` on
        /// the main queue.
        func configure(_ delegate: any AVCaptureMetadataOutputObjectsDelegate) -> Bool {
            guard let camera = AVCaptureDevice.default(for: .video), let input = try? AVCaptureDeviceInput(device: camera),
                session.canAddInput(input)
            else { return false }
            session.addInput(input)
            let output = AVCaptureMetadataOutput()
            guard session.canAddOutput(output) else { return false }
            session.addOutput(output)
            output.setMetadataObjectsDelegate(delegate, queue: .main)
            guard output.availableMetadataObjectTypes.contains(.qr) else { return false }
            output.metadataObjectTypes = [.qr]
            return true
        }

        func run() { queue.async { self.session.startRunning() } }

        func stop() { queue.async { self.session.stopRunning() } }
    }
}
#endif
