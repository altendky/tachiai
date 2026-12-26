import SwiftUI
import TachiaiCore
import TachiaiHost

/// A page opened from the streams screen.
enum Page: Hashable {
    case routes
    /// An import's preview, on the Routes page.
    case routePreview(UUID)
    case providers
    /// The open provider instance's page: 0, and one more for each listing that
    /// was opened from another.
    case provider(step: Int)
    case licenses
    case notice(path: String, label: String)
}

/// The streams screen (Android's `PrototypeSourcePicker`), the pages opened
/// from it, and the viewer in its place while playing.
struct StreamsScreen: View {
    private static let providers: ProviderPages = {
        #if DEBUG
        if Viewing.testAccounts != nil || Viewing.test != nil {
            return withAbemaSignIn(.test(helper: .bundled, pages: AbemaWebPages()))
        }
        #endif
        let pages = ProviderPages(
            records: records, routes: routes,
            abema: AbemaParts(
                helper: .bundled, pages: abemaPages, connection: AbemaConnection(),
                directory: .cachesDirectory.appending(path: "abema")),
            background: .phone)
        if UIDevice.current.userInterfaceIdiom == .pad { pages.routes.platform = .ipad }
        return withAbemaSignIn(pages)
    }()
    /// ABEMA's pages: in web views, or, in a debug build launched with
    /// `TACHIAI_ABEMA_PAGES=script`, in the core's page without a browser,
    /// Apple TV's (#1980), to compare the two on a phone.
    private static var abemaPages: any AbemaPages {
        #if DEBUG
        if ProcessInfo.processInfo.environment["TACHIAI_ABEMA_PAGES"] == "script" { return AbemaScriptPages() }
        #endif
        return AbemaWebPages()
    }
    /// ABEMA's sign-in needs iOS 18.4 for its extension; before that it is
    /// not offered (#1777).
    private static func withAbemaSignIn(_ pages: ProviderPages) -> ProviderPages {
        if #available(iOS 18.4, *) {
            pages.abemaSignIn = true
            pages.abemaRenewals.pages = { AbemaRenewalPage.open($0) }
        }
        pages.clearAbemaSignIn = { await AbemaSignInBrowser.clear($0) }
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
        .alert(
            pickerText(line: .recoveryRequired).render(),
            isPresented: Binding(get: { front && recovery.asking }, set: { _ in })
        ) {
            Button(pickerText(line: .ignore).render(), role: .cancel) { recovery.ignore() }
            Button(settingsText(line: .restart).render()) { restart() }
        } message: {
            Text(recovery.explanation)
        }
        .navigationTitle(pickerText(line: .tachiai).render())
        // The screen's own heading row takes the bar's place.
        .toolbar(.hidden, for: .navigationBar)
    }

    private var recovery: PlaybackRecovery { Self.providers.picker.recovery }

    /// Ends the app, which iOS does not let start itself again (UX-037). What
    /// did not stop ends with it.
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
                    }
                } else {
                    Text(blocked)
                }
            }
            if let browsing, let episodes = Self.providers.picker.episodes(of: browsing) {
                EpisodesPage(
                    picker: Self.providers.picker, stream: browsing, episodes: episodes, scrolls: !picker.recoveryOptions
                ) { self.browsing = nil }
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
                ProviderStreams(provider: provider, browse: { browsing = $0 }) { stream, side, checked in
                    Self.providers.picker.assign(stream, to: side, checked: checked)
                }
            }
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
        }
    }

    private func actions(_ picker: PickerState) -> some View {
        HStack(spacing: 8) {
            ActionButton(title: settingsText(line: .routes).render()) { pages.append(.routes) }
            ActionButton(title: settingsText(line: .providers).render()) { pages.append(.providers) }
                .disabled(!picker.setupReady)
            Spacer(minLength: 0)
            ActionButton(title: pickerText(line: .watch).render()) {
                if let chosen = picker.chosen {
                    watch(
                        .chosen(
                            chosen, access: Self.providers.accounts, abema: Self.providers.abemaPlayback(), routes: Self.routes))
                }
            }
            .disabled(!picker.watch)
        }
    }
}

/// A provider instance's heading row and its configured streams, or the line
/// that says there are none.
private struct ProviderStreams: View {
    let provider: PickerState.Provider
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
                // Above each feed's column of choices; marked once a feed has
                // one of the instance's streams.
                ForEach(provider.feeds) { feed in
                    ZStack {
                        if feed.selected {
                            Text(pickerText(line: .feedSelectedMark).render())
                                .font(.caption2)
                                .foregroundStyle(Palette.outline)
                                .frame(width: 18, height: 18)
                                .overlay { RoundedRectangle(cornerRadius: 4).strokeBorder(Palette.outline) }
                        }
                    }
                    .frame(width: 48, height: 48)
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
                StreamRow(stream: stream, browse: { browse(stream) }) { assign(stream, $0, $1) }
            }
        }
    }
}

/// A configured stream with a checkbox for each feed, and its episodes when it
/// is a series.
private struct StreamRow: View {
    let stream: PickerState.Stream
    let browse: () -> Void
    let assign: (FeedSide, Bool) -> Void

    var body: some View {
        PickerRow(feeds: stream.feeds, assign: assign) {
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
            }
        }
        .padding(.leading, 24)
    }
}

/// What can be chosen, with a checkbox for each feed.
struct PickerRow<Content: View>: View {
    let feeds: [PickerState.Feed]
    let assign: (FeedSide, Bool) -> Void
    @ViewBuilder let content: Content

    var body: some View {
        HStack(spacing: 0) {
            content
            ForEach(feeds) { feed in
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
        .padding(.leading, 12)
        .padding(.vertical, 4)
        .background(Palette.surface, in: RoundedRectangle(cornerRadius: 12))
    }
}
