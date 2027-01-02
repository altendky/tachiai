import SwiftUI
import TachiaiCore
import TachiaiHost

/// A page opened from the streams screen.
enum Page: Hashable {
    case routes
    /// An import's preview, on the Routes page.
    case routePreview(UUID)
    /// Receive from another device or Send to another device, from the Routes
    /// page (#2041).
    case routeTransfer(RouteTransferPanel)
    case providers
    /// The open provider instance's page: 0, and one more for each listing that
    /// was opened from another.
    case provider(step: Int)
    case licenses
    case notice(path: String, label: String)
}

/// What has a TV's focus on the streams screen (Android's focus requesters
/// in `PrototypeSourcePicker`).
enum PickerFocus: Hashable {
    case more, routes, providers, watch, recoveryOptions
    /// A stream's Episodes button, by the stream's id.
    case episodes(String)
    /// A stream's button for a feed: the stream's id and the feed's letter.
    case assignment(String, String)
    /// The Episodes page's Back.
    case back
    /// An episode's button for a feed.
    case episode(CatalogResourceKey, String)
    /// The button below the episodes.
    case footer
}

extension View {
    /// On a TV, ties this control's focus to `focus`; elsewhere focus stays
    /// the system's own.
    func tvFocus(_ focus: FocusState<PickerFocus?>.Binding, _ value: PickerFocus) -> some View {
        modifier(TelevisionFocus(focus: focus, value: value))
    }
}

private struct TelevisionFocus: ViewModifier {
    @Environment(\.television) private var television
    let focus: FocusState<PickerFocus?>.Binding
    let value: PickerFocus

    @ViewBuilder
    func body(content: Content) -> some View {
        if television { content.focused(focus, equals: value) } else { content }
    }
}

/// The streams screen (Android's `PrototypeSourcePicker`), the pages opened
/// from it, and the viewer in its place while playing.
struct StreamsScreen: View {
    private static let providers: ProviderPages = {
        #if DEBUG
        if Viewing.testAccounts != nil || Viewing.test != nil {
            return onDevice(withAbemaSignIn(.test(helper: .bundled, pages: abemaPages())))
        }
        #endif
        let pages = ProviderPages(
            records: records, routes: routes,
            abema: AbemaParts(
                helper: .bundled, pages: abemaPages(), connection: AbemaConnection(),
                directory: .cachesDirectory.appending(path: "abema")),
            background: .phone)
        if UIDevice.current.userInterfaceIdiom == .pad { pages.routes.platform = .ipad }
        return onDevice(withAbemaSignIn(pages))
    }()
    /// On Apple TV the Routes page uses its words (#2039), also in UI tests.
    private static func onDevice(_ pages: ProviderPages) -> ProviderPages {
        #if os(tvOS)
        pages.routes.platform = .appleTv
        #endif
        return pages
    }
    /// ABEMA's sign-in needs iOS 18.4 for its extension; before that it is
    /// not offered (#1777). Apple TV has no web view for it (#2039).
    private static func withAbemaSignIn(_ pages: ProviderPages) -> ProviderPages {
        #if canImport(WebKit)
        if #available(iOS 18.4, *) {
            pages.abemaSignIn = true
            pages.abemaRenewals.pages = { AbemaRenewalPage.open($0) }
        }
        pages.clearAbemaSignIn = { await AbemaSignInBrowser.clear($0) }
        #endif
        return pages
    }
    /// In the App Group, which the records are moved to first (#1841).
    private static let records: RecordStore = {
        let location = RecordLocation.app()
        return RecordStore(directory: location.directory, keys: location.keys)
    }()
    private static let engines = RouteEngineOwner(bridge: NativeRoutes())
    private static let routes = ProviderRoutes(records: records, owner: engines, failures: Failures(Viewing.journals))

    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.television) private var television
    /// The app is on screen, and the accounts know it.
    @State private var foreground = false
    @State private var pages: [Page] = []
    /// The provider whose page is open.
    @State private var provider: ProviderPage?
    @State private var addingLink = false
    @State private var viewer: ViewerModel?
    /// Tries the providers' routes before the viewer opens.
    @State private var checking: Task<Void, Never>?
    /// The series whose episodes are in the streams' place.
    @State private var browsing: PickerState.Stream?
    /// What playback returned with, or what that is doing.
    @State private var returned: String?
    /// TV: what has the focus here, and what had it last, which takes it back
    /// when a page closes (Android's focus restorer).
    @FocusState private var focus: PickerFocus?
    @State private var lastFocus: PickerFocus?
    /// TV: the series whose Episodes page closed, whose Episodes button takes
    /// the focus back.
    @State private var closedEpisodes: String?
    /// TV: where the focus goes when what had it goes away: Routes, or Back
    /// on a series' Episodes page that just opened, or the series' Episodes
    /// button once that page closed.
    @State private var entry = PickerFocus.routes
    /// TV: Back while Watch still checks the connections asks "Stop playback?".
    @State private var confirmingStop = false

    private var routes: RoutesModel { Self.providers.routes }

    /// The streams screen itself is in front.
    private var front: Bool { foreground && pages.isEmpty && viewer == nil }

    var body: some View {
        ZStack {
            if let viewer { ViewerScreen(model: viewer) } else { picking }
        }
        .environment(\.inForeground, foreground)
        // The accounts first: a request made while the app is away is refused.
        .task(id: scenePhase == .background) {
            // Nothing starts again in an app that is about to end.
            let here = scenePhase != .background && !recovery.restarting
            if here {
                let accounts = Self.providers.accounts
                await Self.engines.closeAll { await accounts.refreshed() }
                // The app may have left again meanwhile.
                guard !Task.isCancelled else { return }
            }
            await Self.providers.accounts.setForeground(here)
            Self.providers.abemaRenewals.setForeground(here)
            if !here { await Self.engines.closeIdle() }
            if !Task.isCancelled { foreground = here }
        }
        // The JSA names list is checked about once a day while the app is in
        // the foreground (#1796), as Android checks it while resumed. A
        // passing overlay (Control Center, a call's banner) does not stop it.
        .onChange(of: scenePhase == .background, initial: true) { _, away in
            if away { JsaNamesUpdates.app.pause() } else { JsaNamesUpdates.app.resume() }
        }
        // Read again each time it is returned to, as Android does.
        .task(id: front) {
            Self.providers.picker.visible(front, watching: viewer != nil)
            if front { await Self.providers.picker.refresh() } else if viewer == nil { abandon() }
        }
        // A route's configuration, opened or shared in another app.
        .onOpenURL { if $0.isFileURL { importRoute($0) } }
        .task {
            #if DEBUG
            // Streams a UI test asks for, in the records that end with the launch.
            if Viewing.testAccounts != nil, UserDefaults.standard.bool(forKey: "test-streams") {
                await Self.providers.addTestStreams()
                await Self.providers.picker.refresh()
            }
            #endif
            await Self.providers.routes.launched()
            await Self.providers.startAbemaRenewals()
        }
        .onChange(of: pages.contains(.routes)) { _, open in if open { routes.opened() } else { routes.closed() } }
        // An import's preview is in front until Back discards it.
        .onChange(of: routes.draft?.id) { before, draft in
            if let before { pages.removeAll { $0 == .routePreview(before) } }
            if let draft, pages.contains(.routes) { pages.append(.routePreview(draft)) }
        }
        .onChange(of: pages) { before, now in
            if let draft = routes.draft?.id, before.contains(.routePreview(draft)), !now.contains(.routePreview(draft)) {
                routes.discard()
            }
            // Back from Receive or Send closes it.
            if let panel = routes.transfer.panel, before.contains(.routeTransfer(panel)), !now.contains(.routeTransfer(panel)) {
                routes.transfer.closePanel()
            }
        }
        // Receive or Send is in front until it closes.
        .onChange(of: routes.transfer.panel) { before, panel in
            if let before { pages.removeAll { $0 == .routeTransfer(before) } }
            if let panel, pages.contains(.routes) { pages.append(.routeTransfer(panel)) }
        }
        #if DEBUG
        .onAppear {
            if let viewing = Viewing.test { watch(viewing) }
            if UserDefaults.standard.bool(forKey: "test-recovery") { recovery.fail() }
        }
        #endif
    }

    /// Opens the viewer once each provider answered on one of its routes, or
    /// has none that works.
    private func watch(_ viewing: Viewing) {
        guard checking == nil else { return }
        confirmingStop = false
        guard let routes = viewing.routes else { return open(viewing) }
        returned = playbackNoticeText(notice: .checkingConnections).render()
        checking = Task {
            let ready = await routes.prepare { returned = $0 }
            guard !Task.isCancelled else { return routes.stop() }
            // Each ABEMA account is ready first, renewed if it expired.
            let refused = ready ? await Self.providers.abemaRenewals.viewer(routes.abemaInstances) { returned = $0 } : nil
            guard !Task.isCancelled else { return routes.stop() }
            checking = nil
            if let refused {
                routes.stop()
                returned = refused
            } else if ready {
                open(viewing)
            }
        }
    }

    /// Another page or app came to the front meanwhile.
    private func abandon() {
        guard let checking else { return }
        checking.cancel()
        self.checking = nil
        if case .shown(let notice) = watchBackground(phase: .starting).line {
            returned = playbackNoticeText(notice: notice).render()
        }
    }

    private func open(_ viewing: Viewing) {
        returned = nil
        browsing = nil
        // Back from the viewer, focus starts where it does for a new screen.
        lastFocus = nil
        entry = .routes
        viewer = viewing.viewer(
            memory: Self.providers.records, recovery: Self.providers.picker.recovery, translation: Self.providers.translation
        ) { line in
            returned = line
            viewer = nil
        }
    }

    /// Reads the file with the Routes page in front, as Android opens its own
    /// over whatever is there. That ends the viewer, as leaving the app does.
    private func importRoute(_ file: URL) {
        viewer?.background()
        addingLink = false
        routes.open(file)
        if !pages.contains(.routes) { pages.append(.routes) }
    }

    private var picking: some View {
        NavigationStack(path: $pages) {
            streams
                .navigationDestination(for: Page.self) { page in
                    switch page {
                    case .routes: RoutesPage(model: routes, previews: false)
                    case .routePreview(let draft): RoutesPage(model: routes, previews: true).id(draft)
                    case .routeTransfer(let panel): RouteTransferPage(model: routes, panel: panel)
                    case .providers:
                        ProvidersPage(list: Self.providers.list(), routes: { pages.append(.routes) }) {
                            openProvider(Self.providers.page($0))
                        }
                    case .provider(let step): if let provider { steps(provider, step) }
                    case .licenses: LicensesPage()
                    case .notice(let path, let label): NoticePage(path: path, label: label)
                    }
                }
        }
        .tint(Palette.primary)
        #if os(tvOS)
        // It goes once the check has ended, as on Android. Keep watching has
        // the focus first, as on Android TV.
        .televisionAlert(
            pickerText(line: .stopPlayback).render(), message: pickerText(line: .stopPlaybackDetail).render(),
            isPresented: confirmingStop && checking != nil,
            actions: [
                TelevisionAlertAction(title: pickerText(line: .keepWatching).render(), cancel: true) {
                    confirmingStop = false
                },
                TelevisionAlertAction(title: pickerText(line: .stop).render()) {
                    confirmingStop = false
                    stopStarting()
                },
            ])
        #endif
        // The session decides which listings Back returns to.
        .onChange(of: provider?.streams?.steps ?? 0) { _, steps in
            guard let first = pages.firstIndex(of: .provider(step: 0)) else { return }
            // The Routes page may have opened over them for a file.
            let over: ArraySlice<Page> = pages.firstIndex(of: .routes).map { $0 > first ? pages[$0...] : [] } ?? []
            pages = Array(pages[..<first]) + (0...steps).map { Page.provider(step: $0) } + over
        }
        .onChange(of: pages) { before, now in
            if case .provider(let step)? = now.last {
                provider?.streams?.back(to: step)
                // The Routes page may have changed what it shows.
                if let provider, before.contains(.routes) { Task { await provider.enter() } }
            } else if now.contains(.provider(step: 0)), case .provider? = before.last {
                provider?.leave()
            }
        }
        .onChange(of: foreground) { _, here in
            guard let provider else { return }
            guard here else { return provider.leave() }
            // Behind the Routes page it waits for that to close.
            if case .provider? = pages.last { Task { await provider.enter() } }
        }
        .onChange(of: provider?.streams?.link != nil) { _, open in addingLink = open }
        .sheet(isPresented: $addingLink, onDismiss: { provider?.streams?.dismissLink() }) {
            if let streams = provider?.streams { AddLinkSheet(streams: streams) }
        }
    }

    private func openProvider(_ page: ProviderPage) {
        provider = page
        pages.append(.provider(step: 0))
        Task { await page.enter() }
    }

    private func steps(_ page: ProviderPage, _ step: Int) -> some View {
        ProviderInstancePage(page: page, step: step, importing: { pages.append(.routes) }) { pages = [.providers] }
            .onDisappear {
                // Another step may be in front of this one.
                if provider === page, pages.contains(.provider(step: 0)) { return }
                page.closed()
                if provider === page { provider = nil }
            }
    }

    private var streams: some View {
        let picker = Self.providers.picker.state
        return Group {
            // With Recovery options the whole screen scrolls, as on Android.
            if picker.recoveryOptions { ScrollView { content(picker) } } else { content(picker) }
        }
        .screen()
        #if os(tvOS)
        // Ignore has the focus first, as Android TV's dialog gives it to its
        // first button.
        .televisionAlert(
            pickerText(line: .recoveryRequired).render(), message: recovery.explanation,
            isPresented: front && recovery.asking,
            actions: [
                TelevisionAlertAction(title: pickerText(line: .ignore).render(), cancel: true) { recovery.ignore() },
                TelevisionAlertAction(title: settingsText(line: .restart).render()) { restart() },
            ])
        #else
        .alert(
            pickerText(line: .recoveryRequired).render(),
            isPresented: Binding(get: { front && recovery.asking }, set: { _ in })
        ) {
            Button(pickerText(line: .ignore).render(), role: .cancel) { recovery.ignore() }
            Button(settingsText(line: .restart).render()) { restart() }
        } message: {
            Text(recovery.explanation)
        }
        #endif
        .navigationTitle(pickerText(line: .tachiai).render())
        // The screen's own heading row takes the bar's place.
        .toolbar(.hidden, for: .navigationBar)
        #if os(tvOS)
        // Focus starts on Routes, which is always offered, as on Android TV.
        .defaultFocus($focus, entry)
        .onChange(of: focus) { _, now in
            guard let now else { return }
            lastFocus = now
            if now == entry { entry = .routes }
        }
        .onChange(of: browsing?.id) { _, open in
            if let open { entry = .back } else if let closedEpisodes { entry = .episodes(closedEpisodes) }
        }
        // Back from a page, focus returns to where it was.
        .task { if let lastFocus { focus = lastFocus } }
        .onExitCommand(perform: exitCommand)
        #endif
    }

    #if os(tvOS)
    /// What Back does here, as on Android TV: while Watch still checks the
    /// connections it asks "Stop playback?"; then it closes the Episodes page;
    /// otherwise it leaves the app, as tvOS does.
    private var exitCommand: (() -> Void)? {
        let action = viewerBackAction(viewerHandled: false, viewerOpen: false, viewerShown: false, starting: checking != nil)
        if action == .confirmStop { return { confirmingStop = true } }
        if browsing != nil { return { closeEpisodes() } }
        return nil
    }
    #endif

    /// Abandons Watch's check of the connections, as leaving the app does.
    private func stopStarting() {
        guard let checking else { return }
        checking.cancel()
        self.checking = nil
        returned = playbackStoppedText(notice: .stopped, cleanupFailed: false)?.render()
    }

    private func closeEpisodes() {
        closedEpisodes = browsing?.id
        browsing = nil
    }

    private var recovery: PlaybackRecovery { Self.providers.picker.recovery }

    /// Ends the app, which iOS and tvOS do not let start itself again
    /// (UX-037). What did not stop ends with it.
    private func restart() {
        guard recovery.restart() else { return }
        Task {
            await Self.providers.finish()
            await Self.engines.closeAll(within: .seconds(1))
            Viewing.journals.flushBeforeEnd()
            // An ordinary end, which iOS does not record as a crash.
            exit(0)
        }
    }

    private func content(_ picker: PickerState) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            heading
            actions(picker)
            ForEach(picker.messages(playback: returned), id: \.self) { Text($0) }
            if let blocked = picker.blocked {
                if picker.recoveryOptions {
                    HStack(spacing: 8) {
                        Text(blocked)
                            .font(.caption)
                            .frame(maxWidth: .infinity, alignment: .leading)
                        ActionButton(title: pickerText(line: .recoveryOptions).render()) { recovery.ask() }
                            .tvFocus($focus, .recoveryOptions)
                    }
                    #if os(tvOS)
                    .focusSection()
                    #endif
                } else {
                    Text(blocked)
                }
            }
            if let browsing, let episodes = Self.providers.picker.episodes(of: browsing) {
                EpisodesPage(
                    picker: Self.providers.picker, stream: browsing, episodes: episodes, focus: $focus,
                    scrolls: !picker.recoveryOptions, back: closeEpisodes)
            } else if picker.recoveryOptions {
                streams(of: picker)
            } else {
                ScrollView { streams(of: picker) }
            }
            ForEach(picker.status, id: \.self) { Text($0) }
        }
        .padding(16)
    }

    private func streams(of picker: PickerState) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            ForEach(picker.providers) { provider in
                ProviderStreams(provider: provider, focus: $focus, browse: { browsing = $0 }) { stream, side, checked in
                    Self.providers.picker.assign(stream, to: side, checked: checked)
                }
            }
        }
        // TV: Back from a series' episodes returns the focus to its Episodes
        // button.
        .task {
            guard let closed = closedEpisodes else { return }
            closedEpisodes = nil
            if television { focus = .episodes(closed) }
        }
    }

    private var heading: some View {
        HStack(spacing: 8) {
            Text(pickerText(line: .tachiai).render())
                .font(.title2)
                .foregroundStyle(Palette.primary)
                .lineLimit(1)
                .frame(maxWidth: .infinity, alignment: .leading)
            Menu {
                Button(pickerText(line: .openSourceLicenses).render()) { pages.append(.licenses) }
            } label: {
                Image(systemName: "ellipsis")
                    .frame(width: 48, height: 48)
                    .contentShape(Rectangle())
            }
            .accessibilityLabel(pickerText(line: .moreOptions).render())
            .tvFocus($focus, .more)
        }
        #if os(tvOS)
        // tvOS moves the focus only to what is in line with it; as sections,
        // the rows are reached from anywhere above or below, as on Android
        // TV: Up from the actions reaches ⋯ at the row's other end.
        .focusSection()
        #endif
    }

    private func actions(_ picker: PickerState) -> some View {
        HStack(spacing: 8) {
            ActionButton(title: settingsText(line: .routes).render()) { pages.append(.routes) }
                .tvFocus($focus, .routes)
            ActionButton(title: settingsText(line: .providers).render()) { pages.append(.providers) }
                .disabled(!picker.setupReady)
                .tvFocus($focus, .providers)
            Spacer(minLength: 0)
            ActionButton(title: pickerText(line: .watch).render()) {
                if let chosen = picker.chosen {
                    watch(
                        .chosen(
                            chosen, access: Self.providers.accounts, abema: Self.providers.abemaPlayback(), routes: Self.routes))
                }
            }
            .disabled(!picker.watch)
            .tvFocus($focus, .watch)
        }
        #if os(tvOS)
        .focusSection()
        #endif
    }
}

/// A provider instance's heading row and its configured streams, or the line
/// that says there are none.
private struct ProviderStreams: View {
    @Environment(\.television) private var television
    let provider: PickerState.Provider
    let focus: FocusState<PickerFocus?>.Binding
    let browse: (PickerState.Stream) -> Void
    let assign: (PickerState.Stream, FeedSide, Bool) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 0) {
                Text(provider.name)
                    .font(.headline)
                    .lineLimit(1)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .accessibilityAddTraits(.isHeader)
                if let route = provider.route {
                    Text(route)
                        .font(.caption)
                        .lineLimit(1)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                // Above each feed's column of choices: on a TV its heading
                // (Android TV's Feed A/B columns), elsewhere marked once a
                // feed has one of the instance's streams.
                ForEach(provider.feeds) { feed in
                    ZStack {
                        if television {
                            Text(pickerText(line: .feedSlot(feed: feed.id)).render())
                                .font(.callout)
                                .lineLimit(1)
                        } else if feed.selected {
                            Text(pickerText(line: .feedSelectedMark).render())
                                .font(.caption2)
                                .foregroundStyle(Palette.outline)
                                .frame(width: 18, height: 18)
                                .overlay { RoundedRectangle(cornerRadius: 4).strokeBorder(Palette.outline) }
                        }
                    }
                    .frame(width: television ? televisionFeedColumn : 48, height: 48)
                    .accessibilityElement()
                    .accessibilityLabel(feed.label)
                }
            }
            .padding(.leading, 12)
            if provider.streams.isEmpty {
                Text(pickerText(line: .noConfiguredStreams).render())
                    .font(.caption)
                    .padding(.leading, 24)
            }
            ForEach(provider.streams) { stream in
                StreamRow(stream: stream, focus: focus, browse: { browse(stream) }) { assign(stream, $0, $1) }
            }
        }
    }
}

/// A configured stream with a checkbox for each feed, and its episodes when it
/// is a series.
private struct StreamRow: View {
    let stream: PickerState.Stream
    let focus: FocusState<PickerFocus?>.Binding
    let browse: () -> Void
    let assign: (FeedSide, Bool) -> Void

    var body: some View {
        PickerRow(feeds: stream.feeds, focus: focus, target: { .assignment(stream.id, $0) }, assign: assign) {
            VStack(alignment: .leading, spacing: 0) {
                Text(stream.title)
                    .font(.headline)
                ForEach(stream.lines, id: \.self) {
                    Text($0)
                        .font(.caption)
                        .lineLimit(stream.episodes ? 1 : nil)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            if stream.episodes {
                Button(pickerText(line: .episodes).render(), action: browse)
                    .foregroundStyle(Palette.primary)
                    .frame(minHeight: 48)
                    .padding(.horizontal, 8)
                    .tvFocus(focus, .episodes(stream.id))
                    #if os(tvOS)
                    // Android TV's text button: the label alone, in the
                    // primary colour.
                    .buttonStyle(.borderless)
                    #endif
            }
        }
        .padding(.leading, 24)
    }
}

/// A TV's feed column: as wide as its heading and its A/B buttons.
private let televisionFeedColumn: CGFloat = 150

/// What can be chosen, with a checkbox for each feed, or on a TV a labelled
/// button (Android TV's A/B assignment buttons).
struct PickerRow<Content: View>: View {
    @Environment(\.television) private var television
    let feeds: [PickerState.Feed]
    let focus: FocusState<PickerFocus?>.Binding
    /// A TV's focus on a feed's button, by the feed's letter.
    let target: (String) -> PickerFocus
    let assign: (FeedSide, Bool) -> Void
    @ViewBuilder let content: Content

    var body: some View {
        HStack(spacing: 0) {
            content
            ForEach(feeds) { feed in
                if television {
                    FeedButton(feed: feed) { assign(feed.side, !feed.selected) }
                        .tvFocus(focus, target(feed.id))
                        .frame(width: televisionFeedColumn)
                } else {
                    Button {
                        assign(feed.side, !feed.selected)
                    } label: {
                        Image(systemName: feed.selected ? "checkmark.square.fill" : "square")
                            .font(.title2)
                            .frame(width: 48, height: 48)
                            .contentShape(Rectangle())
                    }
                    .accessibilityLabel(feed.label)
                    .accessibilityAddTraits(feed.selected ? [.isToggle, .isSelected] : .isToggle)
                }
            }
        }
        .padding(.leading, 12)
        .padding(.vertical, 4)
        .background(Palette.surface, in: RoundedRectangle(cornerRadius: 12))
        #if os(tvOS)
        .focusSection()
        #endif
    }
}

/// A TV's button for a feed: "A", or "✓ A" filled in the primary colour while
/// the feed has it, as on Android TV. One button whichever it shows, so it
/// keeps the focus; the screen's background colour sets it off the row.
private struct FeedButton: View {
    let feed: PickerState.Feed
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Text(pickerText(line: .feedButton(feed: feed.id, chosen: feed.selected)).render())
                .foregroundStyle(feed.selected ? Palette.onPrimary : Palette.text)
                .lineLimit(1)
        }
        .buttonStyle(.borderedProminent)
        .tint(feed.selected ? Palette.primary : Palette.background)
        .accessibilityLabel(feed.label)
        .accessibilityAddTraits(feed.selected ? .isSelected : [])
    }
}

#if os(tvOS)
/// A button of a TV's alert.
struct TelevisionAlertAction {
    let title: String
    /// Menu chooses it.
    var cancel = false
    let action: @MainActor () -> Void
}

extension View {
    /// tvOS's alert, with its first action focused first, as Android TV's
    /// dialogs do. SwiftUI's alert cannot choose the focused button on tvOS,
    /// which has no keyboard shortcuts; UIKit's preferred action does.
    func televisionAlert(
        _ title: String, message: String, isPresented: Bool, actions: [TelevisionAlertAction]
    ) -> some View {
        background(TelevisionAlert(title: title, message: message, isPresented: isPresented, actions: actions))
    }
}

private struct TelevisionAlert: UIViewControllerRepresentable {
    let title: String
    let message: String
    let isPresented: Bool
    let actions: [TelevisionAlertAction]

    @MainActor
    final class Coordinator {
        var alert: UIAlertController?
    }

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeUIViewController(context: Context) -> UIViewController { UIViewController() }

    func updateUIViewController(_ host: UIViewController, context: Context) {
        let coordinator = context.coordinator
        if isPresented, coordinator.alert == nil {
            let alert = UIAlertController(title: title, message: message, preferredStyle: .alert)
            for item in actions {
                alert.addAction(UIAlertAction(title: item.title, style: item.cancel ? .cancel : .default) { _ in
                    coordinator.alert = nil
                    item.action()
                })
            }
            alert.preferredAction = alert.actions.first
            coordinator.alert = alert
            // Once the host is in the window.
            Task { @MainActor in if coordinator.alert === alert { host.present(alert, animated: true) } }
        } else if !isPresented, let alert = coordinator.alert {
            coordinator.alert = nil
            alert.dismiss(animated: true)
        }
    }
}
#endif
