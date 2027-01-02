import SwiftUI
import TachiaiCore
import TachiaiHost

/// The Routes page (Android's `ConnectionProfilesScreen`): importing a route,
/// naming and saving it, and deleting saved ones. Nothing here connects. An
/// import's preview shows the page once more, as its next step, so that Back
/// and the edge swipe discard it and stay on Routes, as Android's Back does.
/// Apple TV has no file picker or browser: its page has no Import file, Set up
/// Proton or Set up Windscribe, and its help gives their steps, which paste
/// the file from another device into manual entry (#2039, UX-053).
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
    /// TV: what has the remote's focus, and what had it last, which takes it
    /// back when the page returns or a change ends (Android TV's focus
    /// restorer).
    @FocusState private var focus: RoutesFocus?
    @State private var lastFocus: RoutesFocus?
    /// TV: what had the focus when the preview opened over the page, which
    /// gets it back when the preview closes. tvOS gives the page the control
    /// that had the focus as the preview opened, the heading's ⓘ while the
    /// change disabled the others.
    @State private var beforePreview: RoutesFocus?

    private var title: String { settingsText(line: .routes).render() }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                #if os(tvOS)
                TelevisionHeading(title: title) { help.remoteFocus($focus, .help) }
                #endif
                if let message = model.message { Text(message) }
                if model.busy { Text(text(.processing)) }
                if !previews { adding } else if let draft = model.draft { preview(draft) }
                savedRoutes
            }
            .padding(16)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .headedPage(title)
        // Android's Back button is disabled meanwhile.
        .navigationBarBackButtonHidden(model.busy)
        #if !os(tvOS)
        .toolbar {
            if model.busy {
                ToolbarItem(placement: .topBarLeading) {
                    Button {} label: { Image(systemName: "chevron.backward") }
                        .accessibilityLabel(settingsText(line: .back).render())
                        .disabled(true)
                }
            }
            ToolbarItem(placement: .topBarTrailing) { help }
        }
        #endif
        // Only the step in front speaks.
        .announces(previews == (model.draft != nil) ? model.message : nil)
        #if os(tvOS)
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
        // Not where tvOS moves it while a change disables the controls.
        .onChange(of: focus) { _, now in if let now, !model.busy { lastFocus = now } }
        // Focus starts on the heading's ⓘ, the page's first control, as
        // Android TV's starts on its first, Back, which tvOS does not show
        // (UX-054). Back from the preview, it returns to what had it.
        .task {
            guard lastFocus != nil else { return focus = .help }
            // The preview's close gives it back.
            guard beforePreview == nil else { return }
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
            if !previews, !closed { beforePreview = lastFocus }
            if closed, !previews {
                Task {
                    try? await Task.sleep(for: .milliseconds(700))
                    if let back = beforePreview { lastFocus = back }
                    beforePreview = nil
                    restoreFocus()
                }
            }
            #endif
        }
        // A file opened in another app comes before what is asked here.
        .onChange(of: model.busy) { _, busy in
            #if os(tvOS)
            // Disabled meanwhile, the control lost the focus, to the heading's
            // ⓘ or nothing: it gets it back once the change ends, as on
            // Android TV, on the step in front.
            if !busy, focus != lastFocus, previews == (model.draft != nil) { restoreFocus() }
            #endif
            guard busy else { return }
            choosing = false
            asking = false
        }
    }

    #if os(tvOS)
    /// Gives the focus back to what had it last, or to the first control
    /// once that has gone.
    private func restoreFocus() {
        guard let last = lastFocus else { return }
        if case .delete(let id) = last, !model.rows.contains(where: { $0.id == id }) {
            focus = .help
        } else {
            focus = last
        }
    }
    #endif

    private var help: some View { SettingsHelp(title: title, text: model.help) }

    // MARK: Importing

    @ViewBuilder
    private var adding: some View {
        SettingsSection(title: settingsText(line: .addRoute).render())
        // Not on Apple TV, which has no browser; its help has their steps.
        if model.setupOffered {
            setup(.proton, .setUpProton, .protonSetup, .protonSetupHelp)
            setup(.windscribe, .setUpWindscribe, .windscribeSetup, .windscribeSetupHelp)
        }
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
        .televisionRow()
        // Sending a route to another device (#2041).
        TextAction(title: text(.receiveFromAnotherDevice)) { model.openTransfer(.receive) }
            .disabled(model.busy)
            .remoteFocus($focus, .receive)
            .televisionRow()
        TextAction(title: text(.sendToAnotherDevice)) { model.openTransfer(.send) }
            .disabled(model.busy)
            .remoteFocus($focus, .send)
            .televisionRow()
        if editing {
            SettingsSection(title: text(.manualImport), help: text(.manualImportHelp))
            VStack(alignment: .leading, spacing: 4) {
                Text(model.formats)
                    .font(.caption)
                    .foregroundStyle(Palette.muted)
                    .accessibilityHidden(true)
                HiddenEntry(label: model.formats, limit: model.entryLimit, text: $entry)
            }
            .televisionRow()
            ActionButton(title: text(.previewImport)) {
                let configuration = entry
                entry = ""
                editing = false
                #if os(tvOS)
                // The button goes, and Paste / enter manually, which opened
                // the entry, takes the focus. Recorded here too: tvOS moves
                // the focus to the nearest control, Send to another device,
                // as the entry goes.
                focus = .manual
                lastFocus = .manual
                #endif
                model.enter(configuration)
            }
            .disabled(model.busy || entry.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            .televisionRow()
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
            .remoteFocus($focus, .name)
            .televisionRow()
        Text(text(.notConnected))
            .font(.caption)
        ActionButton(title: text(.saveRoute)) { model.save(as: name) }
            .disabled(!model.canSave(as: name))
            .remoteFocus($focus, .save)
            .televisionRow()
        TextAction(title: text(.discardImport)) { model.discard() }
            .disabled(model.busy)
            .remoteFocus($focus, .discard)
            .televisionRow()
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
            .televisionRow()
        }
    }

    private func text(_ line: RouteSettingsLine) -> String { model.text(line) }
}

/// What has a TV's focus on the Routes page.
private enum RoutesFocus: Hashable {
    case help, manual, receive, send, name, save, discard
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
}
