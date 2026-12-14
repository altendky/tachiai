import SwiftUI
import TachiaiCore
import TachiaiHost

/// A provider instance's page (Android's `StreamManagementScreen` with its
/// provider header). Its text settings, and ABEMA's account, come later (#1607).
/// A listing opened from another shows the page once more, as its next step,
/// so that Back and the edge swipe return from it.
struct ProviderInstancePage: View {
    private let page: ProviderPage
    private let step: Int
    private let importing: () -> Void
    private let close: () -> Void

    @State private var places: ListingPlaces
    @State private var height: CGFloat = 0

    init(page: ProviderPage, step: Int, importing: @escaping () -> Void, close: @escaping () -> Void) {
        self.page = page
        self.step = step
        self.importing = importing
        self.close = close
        _places = State(initialValue: ListingPlaces(step: step))
    }

    var body: some View {
        ScrollViewReader { scroll in
            ScrollView {
                sections
                    .padding(16)
                    .modifier(ListingPlace(places: places, height: height))
            }
            .coordinateSpace(name: ListingPlace.screen)
            .scrollDismissesKeyboard(.interactively)
            .background {
                GeometryReader { area in
                    Color.clear.onChange(of: area.size.height, initial: true) { _, now in height = now }
                }
            }
            .onChange(of: page.streams.map { ListingPlaces.Shown($0, listing: $0.listing(at: step).id) }, initial: true) { _, now in
                places.show(now)
            }
            .onChange(of: places.moves) { arrive(scroll) }
            // It may have moved behind a later step.
            .onAppear { if places.pending { arrive(scroll) } }
            // Only this page's own Connect shows a code: bring it into view.
            .onChange(of: page.account?.activation) { before, now in
                if before == nil, now != nil { withAnimation { scroll.scrollTo(TwitchAccountSection.activation) } }
            }
        }
        .overlay(alignment: .top) { if let streams = page.streams { StreamsProgress(streams: streams, saving: streams.saving || page.saving) } }
        .safeAreaInset(edge: .bottom) {
            if let streams = page.streams, streams.steps == step, let notice = streams.notice, !streams.noticeDismissed {
                NoticeBar(streams: streams, text: notice)
            }
        }
        .page(page.names?.primary ?? settingsText(line: .providerDetails).render())
        // An accepted change holds the page until it is saved.
        .navigationBarBackButtonHidden(page.holds)
        .toolbar {
            if page.holds {
                ToolbarItem(placement: .topBarLeading) {
                    Button {
                        back()
                    } label: {
                        Image(systemName: "chevron.backward")
                    }
                    .accessibilityLabel(
                        settingsText(line: page.streams?.listing(at: step).backLabel ?? .backToProviders).render())
                    .disabled(page.leaving)
                }
            }
        }
        .modifier(ProviderNameEditing(page: page, front: step == page.streams?.steps ?? 0, leave: leave))
    }

    /// Back, while an accepted change is being saved.
    private func back() {
        if step > 0 { page.streams?.back() } else { leave() }
    }

    /// Goes to the listing's place, once it is laid out.
    private func arrive(_ scroll: ScrollViewProxy) {
        Task { scroll.scrollTo(ListingPlace.place, anchor: .top) }
    }

    /// Closes the page once accepted changes are saved.
    private func leave() {
        Task { if await page.close() { close() } }
    }

    private var sections: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let service = page.names?.service {
                Text(service)
                    .font(.caption)
                    .foregroundStyle(Palette.muted)
            }
            if !page.naming.valid {
                Text(settingsText(line: .fixInvalidName).render())
                    .foregroundStyle(Palette.error)
            }
            if page.names != nil { ConnectionSection(page: page, importing: importing) }
            if page.accountRead {
                if let account = page.account { TwitchAccountSection(page: page, account: account) }
            } else if page.names != nil {
                Text(page.accountPending)
            }
            if let message = page.message {
                Text(message)
                if page.offersRetry {
                    ActionButton(title: settingsText(line: .retry).render()) { Task { await page.read() } }
                }
            }
            if let streams = page.streams {
                ConfiguredStreamsSection(streams: streams)
                    .disabled(page.saving)
                FindStreamsSection(streams: streams, step: step, places: places)
                    .id(ObjectIdentifier(streams))
                    .disabled(page.saving)
            }
        }
    }
}

/// The account's status and actions, and a sign-in's code (Android's
/// `TwitchCatalogConnectionScreen`).
private struct TwitchAccountSection: View {
    static let activation = "activation"

    let page: ProviderPage
    let account: TwitchAccountModel
    @Environment(\.openURL) private var openURL

    var body: some View {
        let controls = account.controls
        let enabled = page.accountEnabled
        VStack(alignment: .leading, spacing: 4) {
            SettingsSection(
                title: settingsText(line: .twitchAccount).render(), help: settingsText(line: .twitchAccountHelp).render())
            Text(account.status)
            HStack(spacing: 8) {
                ActionButton(title: settingsText(line: account.saved ? .reconnectTwitch : .connectTwitch).render()) { page.connect() }
                    .disabled(!enabled || !controls.connect)
                action(.validateAccount, enabled && controls.validate) { page.validate() }
            }
            HStack(spacing: 8) {
                action(.forgetAccount, enabled && controls.forget) { page.forget() }
                action(.cancel, enabled && controls.cancel) { page.cancel() }
            }
            if let activation = account.activation {
                VStack(alignment: .leading, spacing: 4) {
                    ActivationQR(link: activation.link)
                    Text(settingsText(line: .activationCode(code: activation.userCode)).render())
                        .textSelection(.enabled)
                    ActionButton(title: settingsText(line: .openTwitchActivation).render()) {
                        guard let url = URL(string: activation.link) else { return account.browserUnavailable() }
                        openURL(url) { opened in if !opened { account.browserUnavailable() } }
                    }
                    .disabled(!enabled)
                }
                .id(Self.activation)
            }
            if let progress = account.progressLine { Text(progress) }
            if let message = account.message { Text(message) }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func action(_ line: SettingsLine, _ enabled: Bool, _ act: @escaping () -> Void) -> some View {
        TextAction(line: line, action: act)
            .disabled(!enabled)
    }
}

private struct ConfiguredStreamsSection: View {
    let streams: StreamManagement
    /// The stream whose removal is asked about.
    @State private var removing: StreamManagement.Row?
    @State private var asking = false

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            SettingsSection(title: settingsText(line: .configuredStreams).render(), help: streams.help) {
                TextAction(line: .addLink, icon: "link") { streams.openLink() }
                    .disabled(!streams.canAddLink)
            }
            if let rows = streams.rows {
                if rows.isEmpty { Text(settingsText(line: .noConfiguredStreams).render()) }
                ForEach(Array(rows.enumerated()), id: \.element.id) { index, row in
                    ConfiguredStreamRow(streams: streams, row: row, index: index, count: rows.count) {
                        removing = row
                        asking = true
                    }
                    Divider()
                }
            }
        }
        .alert(settingsText(line: .removeStreamQuestion).render(), isPresented: $asking, presenting: removing) { row in
            Button(settingsText(line: .remove).render(), role: .destructive) {
                if streams.actions { streams.remove(row.id) }
            }
            .accessibilityLabel(settingsText(line: .confirmRemove(title: row.title)).render())
            Button(settingsText(line: .cancel).render(), role: .cancel) {}
        } message: { row in
            Text(settingsText(line: .removeStreamDetail(title: row.title)).render())
        }
    }
}

private struct ConfiguredStreamRow: View {
    let streams: StreamManagement
    let row: StreamManagement.Row
    let index: Int
    let count: Int
    let remove: () -> Void

    var body: some View {
        HStack(spacing: 0) {
            Menu {
                move(.moveEarlier, .moveStreamEarlier(title: row.title), by: -1)
                    .disabled(index == 0)
                move(.moveLater, .moveStreamLater(title: row.title), by: 1)
                    .disabled(index == count - 1)
            } label: {
                IconLabel(icon: "line.3.horizontal")
            }
            .disabled(!streams.actions || count < 2)
            .accessibilityLabel(settingsText(line: .reorderStream(title: row.title)).render())
            .accessibilityValue(settingsText(line: .listPosition(index: Int64(index), count: Int64(count))).render())
            if let browse = row.browse {
                Button { streams.browse(row) } label: { StreamRowText(title: row.title, details: row.details) }
                    .buttonStyle(.plain)
                    .accessibilityLabel(browse)
                    .accessibilityValue(row.details)
                    .disabled(!streams.actions)
            } else {
                StreamRowText(title: row.title, details: row.details)
                    .accessibilityElement(children: .combine)
            }
            IconButton(icon: "arrow.clockwise", label: .refreshMetadata(title: row.title)) { streams.refresh(row.id) }
                .disabled(!streams.canRefresh)
            IconButton(icon: "xmark", label: .removeStream(title: row.title), action: remove)
                .disabled(!streams.actions)
        }
        .frame(minHeight: 72)
    }

    private func move(_ line: SettingsLine, _ label: SettingsLine, by delta: Int) -> some View {
        Button(settingsText(line: line).render()) { streams.move(row.id, by: delta) }
            .accessibilityLabel(settingsText(line: label).render())
    }
}

/// Add by link. Its text is never saved: an address may hold a secret until
/// the core has read it.
struct AddLinkSheet: View {
    let streams: StreamManagement
    @State private var text = ""

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    if let link = streams.link { content(link) }
                }
                .padding(16)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .page(settingsText(line: .addByLink).render())
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(settingsText(line: .cancel).render()) { streams.dismissLink() }
                        .disabled(streams.link?.saving == true)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(settingsText(line: .add).render()) { streams.submit(text) }
                        .disabled(!canSubmit)
                }
            }
        }
        .tint(Palette.primary)
        .announces(streams.link?.error)
        .presentationDetents([.medium, .large])
        .interactiveDismissDisabled(streams.link?.saving == true)
    }

    private var canSubmit: Bool {
        streams.link?.canSubmit == true && !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    @ViewBuilder
    private func content(_ link: StreamManagement.Link) -> some View {
        let busy = link.loading || link.saving
        TextField(settingsText(line: .providerLink).render(), text: $text)
            .textFieldStyle(.roundedBorder)
            .keyboardType(.URL)
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled()
            .submitLabel(.done)
            .onSubmit { if canSubmit { streams.submit(text) } }
            .disabled(busy || link.title != nil)
            .limited($text, to: Int(modelLimits().maxLinkInput))
        if busy {
            ProgressView()
                .accessibilityLabel(settingsText(line: link.saving ? .savingStream : .resolvingStream).render())
        }
        if let title = link.title {
            Text(title)
                .font(.headline)
            if let details = link.details { Text(details) }
            TextAction(line: .editLink) { streams.editLink() }
                .disabled(busy)
        }
        if let error = link.error { Text(error) }
    }
}

private struct StreamsProgress: View {
    let streams: StreamManagement
    let saving: Bool

    var body: some View {
        if saving || streams.loading || streams.readingPage {
            ProgressView()
                .accessibilityLabel(settingsText(line: saving ? .savingConfiguredStreams : .readingStreams).render())
                .padding(8)
        }
    }
}

/// What the last action left to say (Android's snackbar).
private struct NoticeBar: View {
    let streams: StreamManagement
    let text: String

    var body: some View {
        HStack(spacing: 8) {
            Text(text)
                .frame(maxWidth: .infinity, alignment: .leading)
            if let retry = streams.retryLabel {
                Button(retry) { streams.retry() }
                    .foregroundStyle(streams.canRetry ? Palette.primary : Palette.muted)
                    .frame(minHeight: 48)
                    .disabled(!streams.canRetry)
            }
            if streams.canDismissNotice { IconButton(icon: "xmark", label: .dismissStreamNotice) { streams.dismissNotice() } }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 8)
        .background(Palette.surface, in: RoundedRectangle(cornerRadius: 12))
        .padding(16)
        .announces(text)
    }
}
