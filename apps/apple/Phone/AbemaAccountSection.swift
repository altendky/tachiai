import SwiftUI
import TachiaiCore
import TachiaiHost

/// The ABEMA account section of a provider's page (Android's
/// `AbemaAccountConnectionScreen`): the status beside the main button
/// (Connect by email, Open account, or a pending sign-in's Cancel), the
/// actions menu with Sign in again, Check connection and Forget account…,
/// and the Forget and Finish connection dialogs. ABEMA's sign-in page covers
/// the app while it is open. Before iOS 18.4 sign-in is not offered (#1777).
struct AbemaAccountSection: View {
    let page: ProviderPage
    let account: AbemaAccountModel
    /// The page's front step, which alone presents the dialogs and the
    /// sign-in page.
    let front: Bool
    @State private var confirmingForget = false

    var body: some View {
        // Apple TV has no web view for ABEMA's email sign-in; its QR code
        // sign-in comes with its own section (#2039).
        #if canImport(WebKit)
        if account.available { section } else { unavailable }
        #endif
    }

    private var unavailable: some View {
        VStack(alignment: .leading, spacing: 4) {
            SettingsSection(title: settingsText(line: .abemaAccount).render())
            Text(abemaSignInUnavailableText().render())
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var section: some View {
        let enabled = page.accountEnabled
        let controls = account.controls(enabled: enabled)
        return VStack(alignment: .leading, spacing: 4) {
            SettingsSection(title: settingsText(line: .abemaAccount).render(), help: account.help) {
                Menu {
                    Button(settingsText(line: .signInAgain).render()) { page.signInAgain() }
                        .disabled(!controls.actionsEnabled)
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
                ActionButton(title: settingsText(line: controls.mainLine).render()) {
                    if controls.showCancel { page.cancel() } else { page.connect() }
                }
                .disabled(!controls.mainEnabled)
            }
            .padding(.bottom, 8)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .onChange(of: controls.menuEnabled) { _, open in if !open { confirmingForget = false } }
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
}
