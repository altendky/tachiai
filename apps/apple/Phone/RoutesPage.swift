import SwiftUI
import TachiaiCore
import TachiaiHost

/// The Routes page (Android's `ConnectionProfilesScreen`): importing a route,
/// naming and saving it, and deleting saved ones. Nothing here connects. An
/// import's preview shows the page once more, as its next step, so that Back
/// and the edge swipe discard it and stay on Routes, as Android's Back does.
struct RoutesPage: View {
    let model: RoutesModel
    /// This is the preview's step.
    let previews: Bool

    @Environment(\.openURL) private var openURL
    @State private var choosing = false
    @State private var editing = false
    /// What was entered, or the new route's name. Neither is ever saved here.
    @State private var entry = ""
    @State private var name = ""
    /// The route whose deletion is asked about.
    @State private var deleting: RoutesModel.Row?
    @State private var asking = false

    private var title: String { settingsText(line: .routes).render() }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                if let message = model.message { Text(message) }
                if model.busy { Text(text(.processing)) }
                if !previews { adding } else if let draft = model.draft { preview(draft) }
                savedRoutes
            }
            .padding(16)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .page(title)
        // Android's Back button is disabled meanwhile.
        .navigationBarBackButtonHidden(model.busy)
        .toolbar {
            if model.busy {
                ToolbarItem(placement: .topBarLeading) {
                    Button {} label: { Image(systemName: "chevron.backward") }
                        .accessibilityLabel(settingsText(line: .back).render())
                        .disabled(true)
                }
            }
            ToolbarItem(placement: .topBarTrailing) { SettingsHelp(title: title, text: model.help) }
        }
        // Only the step in front speaks.
        .announces(previews == (model.draft != nil) ? model.message : nil)
        #if !os(tvOS)
        .fileImporter(isPresented: $choosing, allowedContentTypes: [.item]) { chosen in
            switch chosen {
            case .success(let file): model.open(file)
            case .failure: model.unreadable()
            }
        }
        #endif
        .alert(text(.deleteRouteQuestion), isPresented: $asking, presenting: deleting) { row in
            Button(settingsText(line: .delete).render(), role: .destructive) { model.delete(row.id) }
            Button(settingsText(line: .cancel).render(), role: .cancel) {}
        } message: { row in
            Text(text(.deleteRouteDetail(name: row.name)))
        }
        .onChange(of: model.draft == nil) {
            entry = ""
            editing = false
        }
        // A file opened in another app comes before what is asked here.
        .onChange(of: model.busy) { _, busy in
            guard busy else { return }
            choosing = false
            asking = false
        }
    }

    // MARK: Importing

    @ViewBuilder
    private var adding: some View {
        SettingsSection(title: settingsText(line: .addRoute).render())
        setup(.proton, .setUpProton, .protonSetup, .protonSetupHelp)
        setup(.windscribe, .setUpWindscribe, .windscribeSetup, .windscribeSetupHelp)
        // tvOS has no file picker (#2039).
        #if !os(tvOS)
        ActionButton(title: text(.importFile), wide: true) { choosing = true }
            .disabled(model.busy)
        #endif
        TextAction(title: text(editing ? .closeManualEntry : .enterManually)) {
            editing.toggle()
            entry = ""
        }
        .disabled(model.busy)
        if editing {
            SettingsSection(title: text(.manualImport), help: text(.manualImportHelp))
            VStack(alignment: .leading, spacing: 4) {
                Text(model.formats)
                    .font(.caption)
                    .foregroundStyle(Palette.muted)
                    .accessibilityHidden(true)
                HiddenEntry(label: model.formats, limit: model.entryLimit, text: $entry)
            }
            ActionButton(title: text(.previewImport)) {
                let configuration = entry
                entry = ""
                editing = false
                model.enter(configuration)
            }
            .disabled(model.busy || entry.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        }
    }

    /// Opens a provider's page that makes a configuration, beside its help.
    private func setup(
        _ service: RouteSetupService, _ action: RouteSettingsLine, _ title: RouteSettingsLine, _ help: RouteSettingsLine
    ) -> some View {
        HStack(spacing: 0) {
            ActionButton(title: text(action), wide: true) {
                guard let page = model.setupPage(service) else { return model.setupUnavailable(service) }
                openURL(page) { opened in if !opened { model.setupUnavailable(service) } }
            }
            .disabled(model.busy)
            SettingsHelp(title: text(title), text: text(help))
        }
    }

    @ViewBuilder
    private func preview(_ draft: RoutesModel.Draft) -> some View {
        SettingsSection(title: text(.importPreview), help: nil) {
            SettingsHelp(title: text(.savingRoute), text: text(.savingRouteHelp))
        }
        Text(draft.details)
        TextField(text(.routeName), text: $name)
            #if !os(tvOS)
            .textFieldStyle(.roundedBorder)
            #endif
            .submitLabel(.done)
        Text(text(.notConnected))
            .font(.caption)
        ActionButton(title: text(.saveRoute)) { model.save(as: name) }
            .disabled(!model.canSave(as: name))
        TextAction(title: text(.discardImport)) { model.discard() }
            .disabled(model.busy)
    }

    // MARK: The saved routes

    @ViewBuilder
    private var savedRoutes: some View {
        SettingsSection(title: text(.savedRoutes))
        if model.rows.isEmpty { Text(text(.noSavedRoutes)) }
        ForEach(model.rows) { row in
            Text(row.details)
            TextAction(title: text(.deleteRoute(name: row.name))) {
                deleting = row
                asking = true
            }
            .disabled(model.busy)
        }
    }

    private func text(_ line: RouteSettingsLine) -> String { model.text(line) }
}
