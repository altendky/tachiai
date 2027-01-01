import SwiftUI
import TachiaiCore
import TachiaiHost

/// The ABEMA account section of a provider's page (Android's
/// `AbemaAccountConnectionScreen`): the status beside the main button
/// (Connect by email, Open account, or a pending sign-in's Cancel), the
/// actions menu with Sign in again, Check connection and Forget account…,
/// and the Forget and Finish connection dialogs. ABEMA's sign-in page covers
/// the app while it is open. Before iOS 18.4 sign-in is not offered (#1777).
///
/// Apple TV signs in by ABEMA's QR code (#1989) and by the account's ID and
/// a one-time password (#2040) as Android TV does, and has no web view for
/// ABEMA's email page, so the core's choices leave out its items (#2039):
/// the main button is Sign in with QR code, beside Sign in with ID and
/// one-time password, the menu's are Sign in again with either, and a
/// connected account has no main button. A TV sign-in shows its QR code,
/// code and progress below; the ID and password are entered in a dialog.
struct AbemaAccountSection: View {
    /// Where a TV sign-in's QR code and code are, for the page to bring them
    /// into view.
    static let activation = "abema-activation"

    let page: ProviderPage
    let account: AbemaAccountModel
    /// The page's front step, which alone presents the dialogs and the
    /// sign-in page.
    let front: Bool
    @Environment(\.television) private var television
    @State private var confirmingForget = false
    /// The ID and one-time password dialog is open.
    @State private var enteringOneTime = false
    #if os(tvOS)
    @FocusState private var focus: Focus?

    /// What holds the remote's focus while a TV sign-in is pending.
    private enum Focus: Hashable {
        case status
        case main
    }
    #endif

    var body: some View {
        // A TV signs in by QR code without a web view.
        if account.available || television { section } else { unavailable }
    }

    private var unavailable: some View {
        VStack(alignment: .leading, spacing: 4) {
            SettingsSection(title: settingsText(line: .abemaAccount).render())
            Text(abemaSignInUnavailableText().render())
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    /// Starts the sign-in `method`: ABEMA's QR code, or its email page, for a
    /// first connection or `again`.
    private func start(_ method: AbemaSignInMethod?, again: Bool) {
        switch method {
        case .deviceQr: page.connectDevice()
        case .email: if again { page.signInAgain() } else { page.connect() }
        case .oneTimePassword: enteringOneTime = true
        case nil: break
        }
    }

    private var section: some View {
        let enabled = page.accountEnabled
        let controls = account.controls(enabled: enabled)
        // A TV offers ABEMA's QR code first, then the ID and one-time
        // password; ABEMA's email page needs a web view (the shared core's
        // choices).
        let choices = abemaSignInChoices(
            mainLine: controls.mainLine, television: television, webView: account.available,
            oneTimePassword: account.oneTimeAvailable)
        return VStack(alignment: .leading, spacing: 4) {
            SettingsSection(title: settingsText(line: .abemaAccount).render(), help: television ? account.deviceHelp : account.help) {
                Menu {
                    ForEach(Array(choices.again.enumerated()), id: \.offset) { _, choice in
                        Button(settingsText(line: choice.line).render()) { start(choice.method, again: true) }
                            .disabled(!controls.actionsEnabled)
                    }
                    Button(settingsText(line: .checkConnection).render()) { page.validate() }
                        .disabled(!controls.actionsEnabled)
                    Button(settingsText(line: .forgetAccountEllipsis).render(), role: .destructive) { confirmingForget = true }
                        .disabled(!controls.forgetEnabled)
                } label: {
                    IconLabel(icon: "ellipsis")
                }
                .disabled(!controls.menuEnabled)
                .accessibilityLabel(settingsText(line: .abemaAccountActions).render())
            }
            HStack(spacing: 12) {
                HStack(spacing: 8) {
                    Text(account.compact)
                        .lineLimit(2)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    if controls.showCancel, !account.offersFinish { ProgressView() }
                }
                #if os(tvOS)
                .focusable(holdsFocus(controls))
                .focused($focus, equals: .status)
                #endif
                if choices.mainShown {
                    ActionButton(title: settingsText(line: choices.mainLine).render()) {
                        if controls.showCancel { page.cancel() } else { start(choices.mainMethod, again: false) }
                    }
                    .disabled(!controls.mainEnabled)
                    #if os(tvOS)
                    .focused($focus, equals: .main)
                    #endif
                }
            }
            .padding(.bottom, 8)
            if !choices.more.isEmpty {
                HStack(spacing: 8) {
                    Spacer(minLength: 0)
                    ForEach(Array(choices.more.enumerated()), id: \.offset) { _, choice in
                        TextAction(line: choice.line) { start(choice.method, again: false) }
                            .disabled(!controls.mainEnabled)
                    }
                }
            }
            if let device = account.deviceSignIn { AbemaDeviceSignInPanel(device: device) }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        #if os(tvOS)
        // Starting a QR sign-in disables the button that had the focus: the
        // status holds it until Cancel shows, which then takes it, as on
        // Android TV. Back cancels the pending sign-in.
        .onChange(of: pendingFocus(controls)) { _, now in
            guard let now else { return }
            Task { focus = now }
        }
        .onExitCommand(perform: cancelsOnBack(controls) ? { page.cancel() } : nil)
        #endif
        .onChange(of: controls.menuEnabled) { _, open in
            if !open {
                confirmingForget = false
                enteringOneTime = false
            }
        }
        .sheet(isPresented: Binding(get: { front && enteringOneTime }, set: { enteringOneTime = $0 })) {
            AbemaOneTimeSignInSheet(enabled: controls.actionsEnabled || controls.mainEnabled) { id, password in
                enteringOneTime = false
                page.connectOneTime(id: id, password: password)
            }
        }
        .alert(settingsText(line: .forgetAbemaAccount).render(), isPresented: $confirmingForget) {
            Button(settingsText(line: .forgetAccount).render(), role: .destructive) { page.forget() }
                .disabled(!controls.forgetEnabled)
            Button(settingsText(line: .cancel).render(), role: .cancel) {}
        } message: {
            Text(settingsText(line: .forgetAbemaAccountDetail).render())
        }
        .alert(
            abemaSignInFinishText(line: .title).render(),
            isPresented: Binding(get: { front && account.offersFinish }, set: { _ in })
        ) {
            Button(abemaSignInFinishText(line: .finish).render()) { page.finishSignIn() }
                .disabled(!enabled)
            Button(abemaSignInFinishText(line: .cancel).render(), role: .cancel) { page.cancel() }
        } message: {
            Text(account.detail + "\n\n" + abemaSignInFinishText(line: .instructions).render())
        }
        #if canImport(WebKit)
        .fullScreenCover(item: Binding(get: { front ? account.signIn : nil }, set: { _ in })) { signIn in
            AbemaSignInScreen(signIn: signIn, text: page.text)
        }
        #endif
    }

    #if os(tvOS)
    /// A TV sign-in this section started is pending in the foreground
    /// (Android's `deviceActive`).
    private func devicePending(_ controls: AbemaAccountControls) -> Bool {
        account.deviceSigningIn && (controls.showCancel || controls.pendingRevealMs != nil)
    }

    /// The status holds the focus while a pending TV sign-in's Cancel is not
    /// shown yet.
    private func holdsFocus(_ controls: AbemaAccountControls) -> Bool {
        devicePending(controls) && !controls.showCancel
    }

    private func pendingFocus(_ controls: AbemaAccountControls) -> Focus? {
        guard devicePending(controls) else { return nil }
        return controls.showCancel ? .main : .status
    }

    /// Back cancels a pending sign-in in the foreground (Android's
    /// `BackHandler` in `AbemaAccountConnectionHost`), unless it waits for
    /// Finish connection or Forget.
    private func cancelsOnBack(_ controls: AbemaAccountControls) -> Bool {
        devicePending(controls) && !account.offersFinish && controls.forgetEnabled
    }
    #endif
}

/// A TV sign-in's instruction, QR code and code, laid out as Twitch's
/// activation (#1989), while the shared core shows them, and its progress
/// line (Android's `AbemaDeviceSignInPanel`). The QR code is drawn only for a
/// verification link the core accepts as ABEMA's. Nothing offers to open the
/// link on this device: it is approved in ABEMA's phone app.
private struct AbemaDeviceSignInPanel: View {
    let device: AbemaDeviceSignInView

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            if let activation = device.activation {
                VStack(alignment: .leading, spacing: 4) {
                    if abemaVerificationUriValid(text: activation.verificationUri) {
                        ActivationQR(
                            link: activation.verificationUri, label: .abemaActivationQr, help: .abemaActivationQrHelp,
                            unavailable: .abemaActivationQrUnavailable)
                    } else {
                        Text(settingsText(line: .abemaActivationQrUnavailable).render())
                    }
                    Text(settingsText(line: .activationCode(code: activation.userCode)).render())
                }
                .id(AbemaAccountSection.activation)
            }
            if let progress = device.progress { Text(abemaDeviceSignInProgressText(progress: progress).render()) }
            if let oneTime = device.oneTime { Text(abemaOneTimeSignInProgressText(progress: oneTime).render()) }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// The ID and one-time password dialog (#2040; Android's
/// `AbemaOneTimeSignInDialog`): where to issue the password, the ABEMA ID and
/// the password, and Sign in, offered once both have the core's shape. The
/// password is hidden as it is typed. What was typed is sent once and
/// dropped when the dialog closes; it is never saved or shown again.
private struct AbemaOneTimeSignInSheet: View {
    /// The section accepts a sign-in.
    let enabled: Bool
    let signIn: (_ id: String, _ password: String) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var id = ""
    @State private var password = ""

    private var valid: Bool {
        abemaOneTimeSignInFieldValid(field: .id, value: id) && abemaOneTimeSignInFieldValid(field: .password, value: password)
    }

    var body: some View {
        NavigationStack {
            VStack(alignment: .leading, spacing: 12) {
                Text(abemaOneTimeSignInText(line: .instructions).render())
                TextField(abemaOneTimeSignInText(line: .id).render(), text: $id)
                    #if !os(tvOS)
                    .textFieldStyle(.roundedBorder)
                    .textInputAutocapitalization(.never)
                    #endif
                    .autocorrectionDisabled()
                SecureField(abemaOneTimeSignInText(line: .password).render(), text: $password)
                    #if !os(tvOS)
                    .textFieldStyle(.roundedBorder)
                    #endif
                HStack(spacing: 12) {
                    Spacer(minLength: 0)
                    Button(abemaOneTimeSignInText(line: .cancel).render()) { dismiss() }
                    ActionButton(title: abemaOneTimeSignInText(line: .signIn).render()) { signIn(id, password) }
                        .disabled(!enabled || !valid)
                }
            }
            .padding(16)
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            .page(abemaOneTimeSignInText(line: .title).render())
        }
        .tint(Palette.primary)
        .presentationDetents([.large])
    }
}
