import SwiftUI
import TachiaiCore
import TachiaiHost

/// A provider instance's page (Android's `StreamManagementScreen` with its
/// provider header). Opened for an item shared from another app (#1841), it
/// is Android's Manage streams without that header, and its Back is Done.
/// A listing opened from another shows the page once more, as its next step,
/// so that Back and the edge swipe return from it.
struct ProviderInstancePage: View {
    private let page: ProviderPage
    private let step: Int
    private let importing: () -> Void
    private let close: () -> Void

    @State private var places: ListingPlaces
    @State private var height: CGFloat = 0
    /// The name's dialog is open.
    @State private var editingName = false
    #if os(tvOS)
    /// The page opens with its name's button focused (UX-054). The button
    /// comes once the saved name is read, and takes the focus then, once.
    @FocusState private var nameFocused: Bool
    @State private var nameOffered = false
    #endif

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
            #if os(tvOS)
            .defaultFocus($nameFocused, true)
            .onChange(of: ProviderNameButton.offered(page), initial: true) { _, now in
                guard now, !nameOffered else { return }
                nameOffered = true
                nameFocused = true
            }
            #endif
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
            // As is ABEMA's TV sign-in's QR code and code (Android's
            // `AbemaDeviceSignInPanel`).
            .onChange(of: page.abemaAccount?.deviceSignIn?.activation != nil) { before, now in
                if !before, now { withAnimation { scroll.scrollTo(AbemaAccountSection.activation) } }
            }
        }
        .overlay(alignment: .top) { if let streams = page.streams { StreamsProgress(streams: streams, saving: streams.saving || page.saving) } }
        .safeAreaInset(edge: .bottom) {
            if let streams = page.streams, streams.steps == step, let notice = streams.notice, !streams.noticeDismissed {
                NoticeBar(streams: streams, text: notice)
            }
        }
        .headedPage(title)
        // An accepted change holds the page until it is saved.
        .navigationBarBackButtonHidden(page.holds)
        .toolbar {
            if page.holds || page.shared && step == 0 {
                ToolbarItem(placement: .topBarLeading) {
                    Button {
                        back()
                    } label: {
                        Image(systemName: "chevron.backward")
                    }
                    .accessibilityLabel(
                        settingsText(line: page.streams?.listing(at: step).backLabel ?? (page.shared ? SettingsLine.done : .backToProviders))
                            .render())
                    .disabled(page.leaving)
                }
            }
        }
        .modifier(ProviderNameEditing(page: page, front: step == page.streams?.steps ?? 0, editing: $editingName, leave: leave))
    }

    private var title: String {
        guard page.shared else { return page.names?.primary ?? settingsText(line: .providerDetails).render() }
        return settingsText(line: page.names.map { SettingsLine.manageStreamsTitle(provider: $0.primary) } ?? .manageStreams).render()
    }

    /// Back, while an accepted change is being saved, or Done.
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
            #if os(tvOS)
            TelevisionHeading(title: title, first: $nameFocused) { ProviderNameButton(page: page, editing: $editingName) }
            #endif
            if !page.shared { details }
            if let message = page.message {
                Text(message)
                if page.offersRetry {
                    ActionButton(title: settingsText(line: .retry).render()) { Task { await page.read() } }
                }
            }
            if let streams = page.streams {
                ConfiguredStreamsSection(streams: streams)
                    .disabled(page.saving)
                    // A stream being dragged shows above what is around them.
                    .zIndex(1)
                FindStreamsSection(streams: streams, step: step, places: places)
                    .id(ObjectIdentifier(streams))
                    .disabled(page.saving)
            }
        }
    }

    /// The provider's own details, which Manage streams leaves out.
    @ViewBuilder
    private var details: some View {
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
        if page.names != nil, let text = page.text { ProviderTextSection(text: text, enabled: !page.leaving) }
        if page.accountRead {
            if let account = page.account { TwitchAccountSection(page: page, account: account) }
            if let account = page.abemaAccount {
                AbemaAccountSection(page: page, account: account, front: step == page.streams?.steps ?? 0)
            }
        } else if page.names != nil {
            Text(page.accountPending)
        }
    }
}

/// The account's status and actions, and a sign-in's code (Android's
/// `TwitchCatalogConnectionScreen`). A TV shows the QR code and the code
/// without Open Twitch activation, and the remote's focus moves to Cancel
/// once they show, as on Android TV.
private struct TwitchAccountSection: View {
    static let activation = "activation"

    let page: ProviderPage
    let account: TwitchAccountModel
    @Environment(\.openURL) private var openURL
    @Environment(\.television) private var television
    #if os(tvOS)
    @FocusState private var cancelFocused: Bool
    #endif

    var body: some View {
        let controls = account.controls
        let enabled = page.accountEnabled
        VStack(alignment: .leading, spacing: 4) {
            SettingsSection(
                title: settingsText(line: .twitchAccount).render(), help: settingsText(line: .twitchAccountHelp).render())
            Text(account.status)
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 8) {
                    ActionButton(title: settingsText(line: account.saved ? .reconnectTwitch : .connectTwitch).render()) {
                        page.connect()
                    }
                    .disabled(!enabled || !controls.connect)
                    action(.validateAccount, enabled && controls.validate) { page.validate() }
                }
                HStack(spacing: 8) {
                    action(.forgetAccount, enabled && controls.forget) { page.forget() }
                    action(.cancel, enabled && controls.cancel) { page.cancel() }
                        #if os(tvOS)
                        .focused($cancelFocused)
                        #endif
                }
            }
            #if os(tvOS)
            // The remote's Down from the heading's ⓘ, at the far right,
            // reaches the actions below it on the left; tvOS's focus engine
            // otherwise follows the column of ⓘ buttons past them.
            .frame(maxWidth: .infinity, alignment: .leading)
            .focusSection()
            #endif
            if let activation = account.activation {
                VStack(alignment: .leading, spacing: 4) {
                    ActivationQR(link: activation.link)
                    Text(settingsText(line: .activationCode(code: activation.userCode)).render())
                        #if !os(tvOS)
                        .textSelection(.enabled)
                        #endif
                    if twitchActivationOffersOpen(television: television) {
                        ActionButton(title: settingsText(line: .openTwitchActivation).render()) {
                            guard let url = URL(string: activation.link) else { return account.browserUnavailable() }
                            openURL(url) { opened in if !opened { account.browserUnavailable() } }
                        }
                        .disabled(!enabled)
                    }
                }
                .id(Self.activation)
            }
            if let progress = account.progressLine { Text(progress) }
            if let message = account.message { Text(message) }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        #if os(tvOS)
        // Connect, which had the focus, is disabled: Cancel, the sign-in's
        // remaining action, takes it once the code shows.
        .onChange(of: account.activation != nil) { before, now in
            if !before, now { Task { cancelFocused = true } }
        }
        #endif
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
    @State private var heights: [String: CGFloat] = [:]
    @State private var drag: RowDrag?
    @Environment(\.isEnabled) private var enabled

    /// The streams may be changed, so also reordered.
    private var editable: Bool { enabled && streams.actions }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            SettingsSection(title: settingsText(line: .configuredStreams).render(), help: streams.help) {
                TextAction(line: .addLink, icon: "link") { streams.openLink() }
                    .disabled(!streams.canAddLink || drag != nil)
            }
            if let rows = streams.rows {
                if rows.isEmpty { Text(settingsText(line: .noConfiguredStreams).render()) }
                ForEach(Array(shown(rows).enumerated()), id: \.element.id) { index, row in line(row, index, rows.count) }
            }
        }
        // A drag ends if the streams change or can no longer be changed.
        .onChange(of: streams.rows?.map(\.id)) { drag = nil }
        .onChange(of: editable) { if !editable, drag?.dropped == false { drag = nil } }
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

    private func line(_ row: StreamManagement.Row, _ index: Int, _ count: Int) -> some View {
        let dragged = drag?.id == row.id && drag?.dropped == false
        return VStack(spacing: 0) {
            HStack(spacing: 0) {
                ReorderHandle(
                    label: settingsText(line: .reorderStream(title: row.title)).render(), index: index, count: count,
                    earlier: .moveStreamEarlier(title: row.title), later: .moveStreamLater(title: row.title),
                    enabled: editable && count > 1, dragging: drag != nil
                ) { streams.move(row.id, by: $0) } drag: { follow($0, row.id) }
                ConfiguredStreamRow(streams: streams, row: row, index: index, count: count, actions: editable && drag == nil) {
                    removing = row
                    asking = true
                }
            }
            .frame(minHeight: 72)
            .televisionRow()
            .background {
                Rectangle()
                    .fill(dragged ? Palette.surface : .clear)
                    .shadow(radius: dragged ? 8 : 0)
            }
            Divider()
        }
        .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { heights[row.id] = $0 }
        .offset(y: dragged ? drag?.offset ?? 0 : 0)
        .zIndex(dragged ? 1 : 0)
    }

    /// In the order a drag previews, until that is saved.
    private func shown(_ rows: [StreamManagement.Row]) -> [StreamManagement.Row] {
        guard let drag else { return rows }
        return drag.order.compactMap { id in rows.first { $0.id == id } }
    }

    private func follow(_ event: ReorderHandle.Drag, _ id: String) {
        switch event {
        case .began:
            guard editable, drag == nil, let rows = streams.rows else { return }
            drag = RowDrag(id, in: rows.map(\.id), heights: heights)
        case .moved(let distance):
            if drag?.id == id, drag?.dropped == false { drag?.move(distance) }
        case .dropped:
            guard let order = drag?.order, let steps = drag?.steps, drag?.id == id, steps != 0 else { return drag = nil }
            drag?.drop()
            Task {
                await streams.reorder(order)
                drag = nil
            }
        case .cancelled:
            if drag?.id == id { drag = nil }
        }
    }
}

/// What follows the handle: the stream and its own buttons.
private struct ConfiguredStreamRow: View {
    let streams: StreamManagement
    let row: StreamManagement.Row
    let index: Int
    let count: Int
    let actions: Bool
    let remove: () -> Void

    var body: some View {
        HStack(spacing: 0) {
            Group {
                if let browse = row.browse {
                    Button { streams.browse(row) } label: { StreamRowText(title: row.title, details: row.details) }
                        .buttonStyle(.plain)
                        .accessibilityLabel(browse)
                        .accessibilityValue(row.details)
                        .disabled(!actions)
                } else {
                    StreamRowText(title: row.title, details: row.details)
                        .accessibilityElement(children: .combine)
                }
            }
            .accessibilityActions {
                if actions, index > 0 {
                    Button(settingsText(line: .moveEarlier).render()) { streams.move(row.id, by: -1) }
                }
                if actions, index < count - 1 {
                    Button(settingsText(line: .moveLater).render()) { streams.move(row.id, by: 1) }
                }
            }
            IconButton(icon: "arrow.clockwise", label: .refreshMetadata(title: row.title)) { streams.refresh(row.id) }
                .disabled(!actions || !streams.canRefresh)
            IconButton(icon: "xmark", label: .removeStream(title: row.title), action: remove)
                .disabled(!actions)
        }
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
            #if !os(tvOS)
            .textFieldStyle(.roundedBorder)
            #endif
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
                    .labelColor(streams.canRetry ? Palette.primary : Palette.muted)
                    .frame(minHeight: 48)
                    .disabled(!streams.canRetry)
            }
            if streams.canDismissNotice { IconButton(icon: "xmark", label: .dismissStreamNotice) { streams.dismissNotice() } }
        }
        .televisionRow()
        .padding(.horizontal, 16)
        .padding(.vertical, 8)
        .background(Palette.surface, in: RoundedRectangle(cornerRadius: 12))
        .padding(16)
        .announces(text)
    }
}
