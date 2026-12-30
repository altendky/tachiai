import SwiftUI
import TachiaiCore
import TachiaiHost

/// The Routes page (Android's `ConnectionProfilesScreen`): importing a route,
/// naming and saving it, and deleting saved ones. Nothing here connects. An
/// import's preview shows the page once more, as its next step, so that Back
/// and the edge swipe discard it and stay on Routes, as Android's Back does.
/// On Apple TV, which has no file picker or browser, Set up Proton and Set up
/// Windscribe show their help, which says to paste the file from another
/// device into manual entry (#2039).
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
    /// TV: the service whose help its Set up button shows.
    @State private var setupHelp: RouteSetupService?
    /// TV: what has the remote's focus, and what had it last, which takes it
    /// back when the page returns or a change ends (Android TV's focus
    /// restorer).
    @FocusState private var focus: RoutesFocus?
    @State private var lastFocus: RoutesFocus?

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
            #if os(tvOS)
            // Down from the top bar's ⓘ enters the page, past the lines above
            // its first control.
            .focusSection()
            #endif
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
        #if os(tvOS)
        .alert(
            setupHelp.map { text($0 == .proton ? .protonSetup : .windscribeSetup) } ?? "",
            isPresented: Binding(get: { setupHelp != nil }, set: { if !$0 { setupHelp = nil } }), presenting: setupHelp
        ) { _ in
            Button(settingsText(line: .close).render()) {}
        } message: { service in
            Text(text(service == .proton ? .protonSetupHelp : .windscribeSetupHelp))
        }
        // Cancel has the focus first, as Android TV's dialog gives it to its
        // first button. Its host is there only while it is asked.
        .overlay {
            if asking, let deleting {
                Color.clear
                    .televisionAlert(
                        text(.deleteRouteQuestion), message: text(.deleteRouteDetail(name: deleting.name)), isPresented: true,
                        actions: [
                            TelevisionAlertAction(title: settingsText(line: .cancel).render(), cancel: true) {
                                asking = false
                                // tvOS gives the focus to the page's first
                                // control as the dialog goes; it returns to
                                // Delete, as on Android TV.
                                let back = RoutesFocus.delete(deleting.id)
                                Task {
                                    try? await Task.sleep(for: .milliseconds(300))
                                    focus = back
                                }
                            },
                            TelevisionAlertAction(title: settingsText(line: .delete).render()) {
                                asking = false
                                model.delete(deleting.id)
                            },
                        ])
                    .allowsHitTesting(false)
            }
        }
        .onChange(of: focus) { _, now in if let now { lastFocus = now } }
        // Focus starts on the page's first control, as Android TV's starts on
        // its first, Back, which tvOS does not show; the preview's on the
        // route's name. Back from the preview, it returns to what had it.
        .task {
            guard lastFocus != nil else { return focus = previews ? .name : .proton }
            // Once tvOS has moved the focus onto the page.
            try? await Task.sleep(for: .milliseconds(300))
            restoreFocus()
        }
        #else
        .fileImporter(isPresented: $choosing, allowedContentTypes: [.item]) { chosen in
            switch chosen {
            case .success(let file): model.open(file)
            case .failure: model.unreadable()
            }
        }
        .alert(text(.deleteRouteQuestion), isPresented: $asking, presenting: deleting) { row in
            Button(settingsText(line: .delete).render(), role: .destructive) { model.delete(row.id) }
            Button(settingsText(line: .cancel).render(), role: .cancel) {}
        } message: { row in
            Text(text(.deleteRouteDetail(name: row.name)))
        }
        #endif
        .onChange(of: model.draft == nil) { _, closed in
            entry = ""
            editing = false
            #if os(tvOS)
            // Back from the preview, or saved: once the page is in front
            // again, the focus returns to what had it.
            if closed, !previews {
                Task {
                    try? await Task.sleep(for: .milliseconds(700))
                    restoreFocus()
                }
            }
            #endif
        }
        // A file opened in another app comes before what is asked here.
        .onChange(of: model.busy) { _, busy in
            #if os(tvOS)
            // Disabled meanwhile, the control lost the focus: it gets it back
            // once the change ends, as on Android TV.
            if !busy, focus == nil { restoreFocus() }
            #endif
            guard busy else { return }
            choosing = false
            asking = false
            setupHelp = nil
        }
    }

    #if os(tvOS)
    /// Gives the focus back to what had it last, or to the first control
    /// once that has gone.
    private func restoreFocus() {
        guard let last = lastFocus else { return }
        if case .delete(let id) = last, !model.rows.contains(where: { $0.id == id }) {
            focus = previews ? .name : .proton
        } else {
            focus = last
        }
    }
    #endif

    // MARK: Importing

    @ViewBuilder
    private var adding: some View {
        SettingsSection(title: settingsText(line: .addRoute).render())
        setup(.proton, .setUpProton, .protonSetup, .protonSetupHelp, focus: .proton)
        setup(.windscribe, .setUpWindscribe, .windscribeSetup, .windscribeSetupHelp, focus: .windscribe)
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
        .remoteFocus($focus, .manual)
        .remoteRow()
        if editing {
            SettingsSection(title: text(.manualImport), help: text(.manualImportHelp))
                .remoteRow()
            VStack(alignment: .leading, spacing: 4) {
                Text(model.formats)
                    .font(.caption)
                    .foregroundStyle(Palette.muted)
                    .accessibilityHidden(true)
                HiddenEntry(label: model.formats, limit: model.entryLimit, text: $entry)
            }
            .remoteRow()
            ActionButton(title: text(.previewImport)) {
                let configuration = entry
                entry = ""
                editing = false
                #if os(tvOS)
                // The button goes, and Paste / enter manually, which opened
                // the entry, takes the focus.
                focus = .manual
                #endif
                model.enter(configuration)
            }
            .disabled(model.busy || entry.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            .remoteRow()
        }
    }

    /// Opens a provider's page that makes a configuration, beside its help.
    /// Apple TV has no browser, so there it shows the help instead.
    private func setup(
        _ service: RouteSetupService, _ action: RouteSettingsLine, _ title: RouteSettingsLine, _ help: RouteSettingsLine,
        focus value: RoutesFocus
    ) -> some View {
        HStack(spacing: 0) {
            ActionButton(title: text(action), wide: true) {
                #if os(tvOS)
                setupHelp = service
                #else
                guard let page = model.setupPage(service) else { return model.setupUnavailable(service) }
                openURL(page) { opened in if !opened { model.setupUnavailable(service) } }
                #endif
            }
            .disabled(model.busy)
            .remoteFocus($focus, value)
            SettingsHelp(title: text(title), text: text(help))
        }
        .remoteRow()
    }

    @ViewBuilder
    private func preview(_ draft: RoutesModel.Draft) -> some View {
        SettingsSection(title: text(.importPreview), help: nil) {
            SettingsHelp(title: text(.savingRoute), text: text(.savingRouteHelp))
        }
        .remoteRow()
        Text(draft.details)
        TextField(text(.routeName), text: $name)
            #if !os(tvOS)
            .textFieldStyle(.roundedBorder)
            #endif
            .submitLabel(.done)
            .remoteFocus($focus, .name)
            .remoteRow()
        Text(text(.notConnected))
            .font(.caption)
        ActionButton(title: text(.saveRoute)) { model.save(as: name) }
            .disabled(!model.canSave(as: name))
            .remoteFocus($focus, .save)
            .remoteRow()
        TextAction(title: text(.discardImport)) { model.discard() }
            .disabled(model.busy)
            .remoteFocus($focus, .discard)
            .remoteRow()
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
            .remoteFocus($focus, .delete(row.id))
            .remoteRow()
        }
    }

    private func text(_ line: RouteSettingsLine) -> String { model.text(line) }
}

/// What has a TV's focus on the Routes page.
private enum RoutesFocus: Hashable {
    case proton, windscribe, manual, name, save, discard
    /// A saved route's Delete, by the route's id.
    case delete(String)
}

private extension View {
    /// On Apple TV, ties this control's focus to `focus`; elsewhere focus
    /// stays the system's own.
    @ViewBuilder
    func remoteFocus(_ focus: FocusState<RoutesFocus?>.Binding, _ value: RoutesFocus) -> some View {
        #if os(tvOS)
        focused(focus, equals: value)
        #else
        self
        #endif
    }

    /// On Apple TV, one row the remote's focus reaches from anywhere above or
    /// below: tvOS moves the focus only to what is in line with it, where
    /// Android TV searches the whole direction. Elsewhere it changes nothing.
    @ViewBuilder
    func remoteRow() -> some View {
        #if os(tvOS)
        frame(maxWidth: .infinity, alignment: .leading).focusSection()
        #else
        self
        #endif
    }
}
