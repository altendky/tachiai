import SwiftUI
import TachiaiCore
import TachiaiHost

/// Editing a provider's name (the name of Android's `ProviderDetailHeading`):
/// the button in the page's bar, or on Apple TV in its heading row
/// (`ProviderNameButton`), its dialog, and what is asked when a name or the
/// page's routes could not be saved.
struct ProviderNameEditing: ViewModifier {
    let page: ProviderPage
    /// No later step of the page is in front, which would ask, too.
    let front: Bool
    /// The dialog is open.
    @Binding var editing: Bool
    /// Leaves the page, without the change that could not be saved.
    let leave: () -> Void

    /// The dialog has closed, so a question may take its place.
    @State private var closed = true

    func body(content: Content) -> some View {
        content
            #if !os(tvOS)
            .toolbar {
                if ProviderNameButton.offered(page) {
                    ToolbarItem(placement: .topBarTrailing) { ProviderNameButton(page: page, editing: $editing) }
                }
            }
            #endif
            .onChange(of: editing) { _, now in if now { closed = false } }
            .sheet(isPresented: $editing, onDismiss: { closed = true }) { ProviderNameSheet(naming: page.naming) }
            .alert(
                settingsText(line: .changesNotSaved).render(),
                isPresented: Binding(get: { page.unsaved && front && closed && !page.leaving }, set: { _ in })
            ) {
                Button(settingsText(line: .retrySaving).render()) { page.retryUnsaved() }
                Button(settingsText(line: .discardUnsavedChanges).render(), role: .destructive) {
                    page.discardUnsaved()
                    leave()
                }
            } message: {
                Text(settingsText(line: .changesNotSavedRetry).render())
            }
    }
}

/// The button that opens the name's dialog. Manage streams, opened for a
/// shared item, has no name to edit.
struct ProviderNameButton: View {
    let page: ProviderPage
    @Binding var editing: Bool

    static func offered(_ page: ProviderPage) -> Bool { page.names != nil && !page.shared }

    var body: some View {
        if Self.offered(page) {
            IconButton(icon: "pencil", label: .editProviderName) { editing = true }
                .disabled(page.leaving)
        }
    }
}

private struct ProviderNameSheet: View {
    let naming: ProviderNaming
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            VStack(alignment: .leading, spacing: 8) {
                TextField(
                    settingsText(line: .name).render(), text: Binding(get: { naming.draft }, set: { naming.change($0) }),
                    prompt: Text(naming.defaultName ?? "")
                )
                #if !os(tvOS)
                .textFieldStyle(.roundedBorder)
                #endif
                .autocorrectionDisabled()
                .submitLabel(.done)
                .onSubmit { dismiss() }
                Text(naming.note)
                    .font(.caption)
                    .foregroundStyle(naming.valid ? Palette.muted : Palette.error)
            }
            .padding(16)
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            .page(settingsText(line: .editProviderName).render())
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button(settingsText(line: .done).render()) { dismiss() }
                }
            }
        }
        .tint(Palette.primary)
        .presentationDetents([.medium, .large])
    }
}
