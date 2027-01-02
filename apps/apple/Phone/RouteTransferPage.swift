import Combine
import SwiftUI
import TachiaiCore
import TachiaiHost
import UIKit

/// Receive from another device or Send to another device (#2041, Android's
/// `RouteTransferReceiveScreen` and `RouteTransferSendScreen`), opened from the
/// Routes page as its next step. Back, the edge swipe, Menu on Apple TV and
/// Cancel close it, and so does the app leaving the screen while it receives.
struct RouteTransferPage: View {
    let model: RoutesModel
    let panel: RouteTransferPanel

    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        Group {
            switch panel {
            case .receive: RouteTransferReceivePage(model: model)
            case .send: RouteTransferSendPage(model: model)
            }
        }
        // Nothing listens or sends while the app is not showing.
        .onChange(of: scenePhase) { _, phase in if phase == .background { model.transfer.left() } }
        // iOS's local network access alert makes the app inactive, which
        // tells it from a refusal.
        .onAppear { model.transfer.activeChanged(UIApplication.shared.applicationState == .active) }
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.willResignActiveNotification)) { _ in
            model.transfer.activeChanged(false)
        }
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.didBecomeActiveNotification)) { _ in
            model.transfer.activeChanged(true)
        }
    }
}

/// The QR code, the code, the instruction and Waiting for a route…, or why it
/// stopped.
private struct RouteTransferReceivePage: View {
    let model: RoutesModel

    private var transfer: RouteTransferModel { model.transfer }
    private var title: String { model.text(.receiveFromAnotherDevice) }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                #if os(tvOS)
                TelevisionHeading(title: title)
                #endif
                if let message = transfer.receiveMessage { Text(message) }
                if transfer.receiveState?.phase == .exhausted { Text(model.text(.tooManyWrongCodes)) }
                if transfer.receiveAwaiting { Text(model.text(.waitingForRoute)) }
                if let state = transfer.receiveState, state.phase == .listening, let code = transfer.receiveCode {
                    if let qr = transfer.receiveQrText {
                        ActivationQR(link: qr, label: model.text(.transferQrCode), largest: 280)
                    }
                    if state.codeMismatched { Text(model.text(.receiveCodeMismatch)) }
                    Text(code.uppercased())
                        .font(.system(.largeTitle, design: .monospaced))
                        .tracking(8)
                        .frame(maxWidth: .infinity, alignment: .center)
                    Text(model.text(.receiveInstruction))
                    Text(model.text(.waitingForRoute))
                }
                ActionButton(title: settingsText(line: .cancel).render(), wide: true) { transfer.closePanel() }
                    .televisionRow()
            }
            .padding(16)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .headedPage(title)
    }
}

/// Choose a file, pasted text or a saved route, then type the code or scan
/// the other device's QR code.
private struct RouteTransferSendPage: View {
    let model: RoutesModel

    @State private var choosing = false
    @State private var editing = false
    /// What was entered, and the code typed. Neither is ever saved here.
    @State private var entry = ""
    @State private var code = ""

    private var transfer: RouteTransferModel { model.transfer }
    private var title: String { model.text(.sendToAnotherDevice) }

    /// Typed text the code field keeps: the code's four characters with room
    /// for spaces and hyphens; the core normalizes it.
    private static let codeFieldMax = 16

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                #if os(tvOS)
                TelevisionHeading(title: title)
                #endif
                if let message = transfer.sendMessage { Text(message) }
                switch transfer.sendStep {
                case .choose: choose
                case .code: if !transfer.sent { typing }
                case .scan: scanning
                }
                if transfer.sendStep != .scan {
                    if transfer.sent {
                        ActionButton(title: settingsText(line: .done).render(), wide: true) { transfer.closePanel() }
                            .televisionRow()
                    } else {
                        TextAction(line: .cancel) { transfer.closePanel() }
                            .televisionRow()
                    }
                }
            }
            .padding(16)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .headedPage(title)
        #if os(tvOS)
        // Cancel has the focus first, as Android TV's dialog gives it to its
        // first button. Its host is there only while it is asked.
        .overlay {
            if let route = transfer.warning {
                Color.clear
                    .televisionAlert(
                        "", message: model.text(.sendSavedWireGuardWarning), isPresented: true,
                        actions: [
                            TelevisionAlertAction(title: settingsText(line: .cancel).render(), cancel: true) {
                                transfer.dismissWarning()
                            },
                            TelevisionAlertAction(title: model.text(.sendAnyway)) { transfer.sendSaved(route) },
                        ])
                    .allowsHitTesting(false)
            }
        }
        #else
        // Back closes the scanner first, as on Android.
        .navigationBarBackButtonHidden(transfer.sendStep == .scan)
        .toolbar {
            if transfer.sendStep == .scan {
                ToolbarItem(placement: .topBarLeading) {
                    Button { transfer.closeScanner() } label: { Image(systemName: "chevron.backward") }
                        .accessibilityLabel(settingsText(line: .back).render())
                }
            }
        }
        .fileImporter(isPresented: $choosing, allowedContentTypes: [.item]) { chosen in
            switch chosen {
            case .success(let file): transfer.sendFile(file)
            case .failure: transfer.sendFileUnreadable()
            }
        }
        .alert(
            Text(verbatim: ""),
            isPresented: Binding(get: { transfer.warning != nil }, set: { if !$0 { transfer.dismissWarning() } }),
            presenting: transfer.warning
        ) { route in
            Button(model.text(.sendAnyway)) { transfer.sendSaved(route) }
            Button(settingsText(line: .cancel).render(), role: .cancel) { transfer.dismissWarning() }
        } message: { _ in
            Text(model.text(.sendSavedWireGuardWarning))
        }
        #endif
    }

    // MARK: Choosing what to send

    @ViewBuilder
    private var choose: some View {
        if transfer.sendBusy { Text(model.text(.processing)) }
        // tvOS has no file picker (#2039).
        #if !os(tvOS)
        ActionButton(title: model.text(.sendFile), wide: true) { choosing = true }
            .disabled(transfer.sendBusy)
        #endif
        TextAction(title: model.text(editing ? .closeManualEntry : .enterManually)) {
            editing.toggle()
            entry = ""
        }
        .disabled(transfer.sendBusy)
        .televisionRow()
        if editing {
            SettingsSection(title: model.text(.manualImport), help: model.text(.manualImportHelp))
            VStack(alignment: .leading, spacing: 4) {
                Text(model.formats)
                    .font(.caption)
                    .foregroundStyle(Palette.muted)
                    .accessibilityHidden(true)
                HiddenEntry(label: model.formats, limit: model.entryLimit, text: $entry)
            }
            .televisionRow()
            ActionButton(title: model.text(.sendNext)) {
                let configuration = entry
                entry = ""
                editing = false
                transfer.sendPasted(configuration)
            }
            .disabled(transfer.sendBusy || entry.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            .televisionRow()
        }
        SettingsSection(title: model.text(.savedRoutes))
        if model.rows.isEmpty { Text(model.text(.noSavedRoutes)) }
        ForEach(model.rows) { row in
            Text(row.sendDetails)
            TextAction(title: model.text(.sendSavedRoute(name: row.name))) { transfer.chooseSaved(row) }
                .disabled(transfer.sendBusy)
                .televisionRow()
        }
    }

    // MARK: The code

    @ViewBuilder
    private var typing: some View {
        if transfer.sendBusy { Text(model.text(.sending)) }
        Text(model.text(.sendCodeHelp))
        TextField(model.text(.transferCode), text: $code)
            #if !os(tvOS)
            .textFieldStyle(.roundedBorder)
            #endif
            .textInputAutocapitalization(.characters)
            .autocorrectionDisabled()
            .limited($code, to: Self.codeFieldMax)
            .disabled(transfer.sendBusy)
            .televisionRow()
        ActionButton(title: model.text(.send), wide: true) {
            let typed = code
            code = ""
            transfer.sendTyped(typed)
        }
        .disabled(transfer.sendBusy || !transfer.codeValid(code))
        .televisionRow()
        // Only where the device has a camera; Apple TV has none.
        #if os(iOS)
        if RouteTransferScanner.available {
            TextAction(title: model.text(.scanQrCode)) {
                Task { transfer.scan(allowed: await RouteTransferScanner.allowed()) }
            }
            .disabled(!transfer.scanOffered)
        }
        #endif
    }

    // MARK: Scanning

    @ViewBuilder
    private var scanning: some View {
        Text(model.text(.scanQrCodeHelp))
        #if os(iOS)
        RouteTransferScanner { transfer.scanned($0) }
            .aspectRatio(0.75, contentMode: .fit)
            .frame(maxWidth: 480)
            .frame(maxWidth: .infinity)
        #endif
        TextAction(line: .cancel) { transfer.closeScanner() }
    }
}
