import Dispatch
import Foundation
import Network
import Observation
import TachiaiCore

/// Which panel of the Routes page is open in its place.
public enum RouteTransferPanel: Hashable, Sendable {
    case receive, send
}

/// Where Send to another device is.
public enum RouteTransferSendStep: Hashable, Sendable {
    /// Choosing a file, pasted text or a saved route.
    case choose
    /// Typing the code, or choosing to scan it.
    case code
    /// Scanning the other device's QR code.
    case scan
}

/// The Routes page's Receive from another device and Send to another device
/// (#2041, Android's `RouteTransferController`). Connections, browsing and
/// file reads run off the main actor. The code, the QR text and the
/// configuration live only in memory while a panel is open: never in stored
/// state or logs.
@MainActor
@Observable
public final class RouteTransferModel {
    /// The receivers a typed code tries, at most; each wrong one costs that
    /// receiver a code (route-transfer.md, "Finding the receiver").
    static let maxReceivers = 3

    public private(set) var panel: RouteTransferPanel?

    // MARK: Receive

    /// The code shown, in upper case, while listening.
    public private(set) var receiveCode: String?
    public private(set) var receiveState: RouteTransferReceiveState?
    /// The QR code's text: the code and this device's address.
    public private(set) var receiveQrText: String?
    /// Why Receive could not start or stopped.
    public private(set) var receiveMessage: String?
    /// iOS is asking for local network access before Receive can listen:
    /// Waiting for a route… shows meanwhile.
    public private(set) var receiveAwaiting = false

    // MARK: Send

    public private(set) var sendStep = RouteTransferSendStep.choose
    public private(set) var sendBusy = false
    public private(set) var sendMessage: String?
    public private(set) var sent = false
    /// The saved WireGuard route whose warning is asked about.
    public private(set) var warning: RoutesModel.Row?

    /// The device whose wording import refusals use.
    @ObservationIgnored var platform = RouteTextPlatform.iphone
    /// Gets a received configuration, exactly as sent, for the import preview.
    @ObservationIgnored var received: (String) -> Void = { _ in }
    @ObservationIgnored private let saved: SavedRoutes
    @ObservationIgnored private let files: RouteFiles
    @ObservationIgnored private let importMs: Int64
    @ObservationIgnored private let limits = routeTransferLimits()
    @ObservationIgnored private let access: RouteTransferAccess
    @ObservationIgnored private var receiveGeneration = 0
    @ObservationIgnored private var receiver: RouteTransferReceiver?
    @ObservationIgnored private var receiveAddress: String?
    /// The configuration to send: dropped once sent, cancelled or the panel
    /// closes.
    @ObservationIgnored private var configuration: String?
    @ObservationIgnored private var sendGeneration = 0
    @ObservationIgnored private var choosing: Task<Void, Never>?
    @ObservationIgnored private var readingFile = false
    @ObservationIgnored private var sending: Task<Void, Never>?

    init(saved: SavedRoutes, files: RouteFiles, importMs: Int64, access: RouteTransferAccess = RouteTransferAccess()) {
        self.saved = saved
        self.files = files
        self.importMs = importMs
        self.access = access
    }

    /// The app became active or inactive, which tells a refusal of local
    /// network access from iOS asking for it.
    public func activeChanged(_ active: Bool) { access.activeChanged(active) }

    /// `action` on the main queue after what was posted before it, as
    /// Android's handler posts keep their order.
    private nonisolated static func post(_ action: @escaping @MainActor @Sendable () -> Void) {
        DispatchQueue.main.async { MainActor.assumeIsolated(action) }
    }

    private static func line(_ line: RouteSettingsLine) -> String { routeSettingsText(line: line).render() }

    // MARK: Receive from another device

    public func openReceive() {
        closePanel()
        panel = .receive
        startReceive()
    }

    private func startReceive() {
        let generation = receiveGeneration
        let limits = limits
        let access = access
        Task {
            let address = await routeTransferLanAddress()
            guard generation == receiveGeneration, panel == .receive else { return }
            guard let address else {
                receiveMessage = Self.line(.receiveUnavailable)
                return
            }
            let receiver: RouteTransferReceiver
            do {
                receiver = try RouteTransferReceiver(
                    limits: limits, service: RouteTransferReceiver.service(), access: access,
                    onView: { [weak self] view in
                        guard let self else { return }
                        Self.post { self.showReceive(view, generation) }
                    },
                    onReceived: { [weak self] configuration in
                        guard let self else { return }
                        Self.post { self.finishReceive(configuration, generation) }
                    },
                    onFailed: { [weak self] failure in
                        guard let self else { return }
                        Self.post { self.receiveFailed(failure, generation) }
                    },
                    onAwaiting: { [weak self] in
                        guard let self else { return }
                        Self.post { self.receiveAwaited(generation) }
                    })
            } catch {
                receiveMessage = Self.line(.receiveUnavailable)
                return
            }
            self.receiver = receiver
            receiveAddress = address
            if case .failure(let failure) = await receiver.start() { receiveFailed(failure, generation) }
        }
    }

    private func showReceive(_ view: RouteTransferReceiver.View, _ generation: Int) {
        guard generation == receiveGeneration, panel == .receive, let receiver, let receiveAddress else { return }
        receiveAwaiting = false
        receiveCode = view.code
        receiveState = view.state
        receiveQrText = view.code.flatMap { routeTransferQrText(code: $0, host: receiveAddress, port: Int32(receiver.port)) }
    }

    private func receiveAwaited(_ generation: Int) {
        guard generation == receiveGeneration, panel == .receive else { return }
        receiveAwaiting = true
    }

    private func finishReceive(_ configuration: String, _ generation: Int) {
        guard generation == receiveGeneration, panel == .receive else { return }
        closePanel()
        received(configuration)
    }

    private func receiveFailed(_ failure: RouteTransferReceiver.Failure, _ generation: Int) {
        guard generation == receiveGeneration, panel == .receive else { return }
        stopReceive()
        receiveMessage = Self.line(failure == .localNetworkDenied ? .localNetworkDenied : .receiveUnavailable)
    }

    private func stopReceive() {
        receiveGeneration += 1
        receiver?.close()
        receiver = nil
        receiveAddress = nil
        receiveCode = nil
        receiveState = nil
        receiveQrText = nil
        receiveAwaiting = false
    }

    // MARK: Send to another device

    public func openSend() {
        closePanel()
        panel = .send
    }

    /// Reads the file the user chose, the way an import reads it.
    public func sendFile(_ file: URL) {
        guard panel == .send else { return }
        files.expect(file)
        let platform = platform
        let own = choose(file: true) { [files] in
            guard let read = try? await files.read(file) else { return .failure(Self.unreadable) }
            return Self.admitted(read, on: platform)
        }
        let importMs = importMs
        Task {
            try? await Task.sleep(for: .milliseconds(importMs))
            guard own == sendGeneration, readingFile else { return }
            cancelAttempt()
            sendMessage = Self.line(.fileImportTimedOut)
        }
    }

    /// The system could not hand over the chosen file.
    public func sendFileUnreadable() {
        guard panel == .send, !sendBusy else { return }
        sendMessage = Self.unreadable.text
    }

    public func sendPasted(_ text: String) {
        let platform = platform
        choose { Self.admitted(Data(text.utf8), on: platform) }
    }

    /// A saved WireGuard route asks first.
    public func chooseSaved(_ route: RoutesModel.Row) {
        if route.kind == .wireguard { warning = route } else { sendSaved(route) }
    }

    public func dismissWarning() { warning = nil }

    public func sendSaved(_ route: RoutesModel.Row) {
        warning = nil
        let id = route.id
        choose { [saved] in
            guard let stored = try? await saved.route(id) else { return .failure(Self.unreadable) }
            return .success(revealRouteConfiguration(route: stored))
        }
    }

    struct Refusal: Error, Sendable {
        let text: String
    }

    private nonisolated static var unreadable: Refusal { Refusal(text: routeImportUnreadableText().render()) }

    /// A file or pasted text is checked the way an import checks it, so a
    /// configuration the other device cannot preview is refused here with the
    /// import's message; the text sent is exactly as given.
    private nonisolated static func admitted(_ configuration: Data, on platform: RouteTextPlatform) -> Result<String, Refusal> {
        do {
            _ = try SavedRoutes.admit(configuration)
        } catch {
            return .failure(Refusal(text: SavedRoutes.refusal(error, of: configuration, on: platform).render()))
        }
        guard let text = String(data: configuration, encoding: .utf8) else { return .failure(unreadable) }
        return .success(text)
    }

    @discardableResult
    private func choose(file: Bool = false, _ read: @escaping @Sendable () async -> Result<String, Refusal>) -> Int {
        cancelAttempt()
        sendGeneration += 1
        let own = sendGeneration
        sendBusy = true
        readingFile = file
        sendMessage = nil
        choosing = Task {
            let result = await read()
            guard own == sendGeneration, panel == .send else { return }
            sendBusy = false
            readingFile = false
            choosing = nil
            switch result {
            case .success(let text):
                configuration = text
                sent = false
                sendStep = .code
            case .failure(let refusal):
                sendMessage = refusal.text
            }
        }
        return own
    }

    /// Whether `typed` is a code, in either case, with spaces and hyphens.
    public func codeValid(_ typed: String) -> Bool { routeTransferCodeNormalize(text: typed) != nil }

    public func sendTyped(_ typed: String) {
        guard let code = routeTransferCodeNormalize(text: typed) else { return }
        attempt(code, nil)
    }

    /// Whether Scan QR code can be chosen now: a configuration is waiting to
    /// be sent and nothing is being sent.
    public var scanOffered: Bool { panel == .send && configuration != nil && !sendBusy }

    /// The camera was asked for, after Scan QR code was chosen.
    public func scan(allowed: Bool) {
        guard scanOffered else { return }
        if allowed {
            sendMessage = nil
            sendStep = .scan
        } else {
            sendMessage = Self.line(.cameraDenied)
        }
    }

    public func closeScanner() { if sendStep == .scan { sendStep = .code } }

    /// A text the camera read; anything but a route transfer QR code is
    /// ignored and scanning goes on.
    @discardableResult
    public func scanned(_ text: String) -> Bool {
        guard sendStep == .scan, let qr = routeTransferQrParse(text: text) else { return false }
        sendStep = .code
        attempt(qr.code, qr)
        return true
    }

    private func attempt(_ code: String, _ qr: RouteTransferQr?) {
        guard let text = configuration, !sendBusy, panel == .send else { return }
        sendGeneration += 1
        let own = sendGeneration
        sendBusy = true
        sendMessage = nil
        let limits = limits
        let access = access
        let address: NWEndpoint? = qr.flatMap { qr in
            NWEndpoint.Port(rawValue: UInt16(clamping: qr.port)).map { NWEndpoint.hostPort(host: NWEndpoint.Host(qr.host), port: $0) }
        }
        sending = Task {
            // A scanned QR code's address, or the receivers Bonjour finds.
            var browsing: BonjourRouteTransferCandidates?
            let candidates: any RouteTransferCandidates
            if let address {
                candidates = RouteTransferAddresses([address])
            } else if qr != nil {
                candidates = RouteTransferAddresses([])
            } else {
                let bonjour = BonjourRouteTransferCandidates(access: access)
                browsing = bonjour
                candidates = bonjour
            }
            let outcome = await sendRouteTransferToFirst(
                candidates, discoveryMs: limits.stepTimeoutMs, maxReceivers: Self.maxReceivers
            ) { endpoint in
                await sendRouteTransfer(to: endpoint, code: code, configuration: text, limits: limits, access: access)
            }
            browsing?.close()
            guard own == sendGeneration, panel == .send else { return }
            sendBusy = false
            sending = nil
            switch outcome {
            case .sent:
                // Keep nothing new: the file or pasted text is dropped.
                configuration = nil
                sent = true
                sendMessage = Self.line(.routeSent)
            case .codeMismatch: sendMessage = Self.line(.sendCodeMismatch)
            case .notFound: sendMessage = Self.line(.receiverNotFound)
            case .localNetworkDenied: sendMessage = Self.line(.localNetworkDenied)
            }
        }
    }

    /// Stops what is being read or sent: its connection closes.
    private func cancelAttempt() {
        sendGeneration += 1
        choosing?.cancel()
        choosing = nil
        sending?.cancel()
        sending = nil
        readingFile = false
        sendBusy = false
    }

    // MARK: The panel

    /// Cancel, Back, or the Routes page left.
    public func closePanel() {
        stopReceive()
        receiveMessage = nil
        cancelAttempt()
        configuration = nil
        sendStep = .choose
        sendMessage = nil
        sent = false
        warning = nil
        panel = nil
    }

    /// The app left the screen: nothing listens or sends meanwhile. A file
    /// being read keeps the Send panel as it is.
    public func left() {
        if panel == .receive {
            closePanel()
        } else if sendBusy, !readingFile {
            cancelAttempt()
            sendMessage = nil
        }
    }
}
