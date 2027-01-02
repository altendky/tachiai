import Foundation
import Observation
import TachiaiCore

/// What the app's pages share: the encrypted records, the Twitch accounts and
/// the ways to the providers.
@MainActor
public final class ProviderPages {
    public let accounts: TwitchAccounts
    public let picker: PickerModel
    /// The Routes page.
    public let routes: RoutesModel
    /// Each provider's text settings, and what its text shows (#643).
    public let translation: ProviderTextTranslation

    public let records: RecordStore
    private let paths: ProviderRoutes
    private let exchange: @Sendable (String) -> any TwitchExchange
    private let abema: AbemaParts
    private let lengths = ReplayLengths()
    /// What Tachiai last read from providers, which every page's reads go
    /// through (#1995).
    private let providerData: ProviderDataFile
    private let clock: AccountClock
    /// ABEMA's sign-in can run on this device (iOS 18.4 or later, #1777).
    public var abemaSignIn = false
    /// The ABEMA sign-in page's first page in place of ABEMA's (UI tests).
    var abemaSignInStart: URL? {
        didSet { abemaRenewals.start = abemaSignInStart }
    }
    /// A TV sign-in's challenge, the guest an ID and one-time password
    /// sign-in sends with, and ABEMA's account answers in place of ABEMA's
    /// (UI tests).
    var abemaDeviceStandIn: (
        links: @Sendable () async -> AbemaPreparedDeviceLink?, guests: @Sendable () async -> AbemaSignInGuest?,
        exchange: any AbemaAccountExchange
    )?
    /// The saved ABEMA accounts' automatic renewal, while the app runs.
    public let abemaRenewals: AbemaRenewals
    private var renewalsStarted = false
    /// Clears an instance's ABEMA sign-in page data when it is deleted.
    public var clearAbemaSignIn: @MainActor (String) async -> Void = { _ in }

    convenience init(
        records: RecordStore, oauth: any TwitchOAuthExchange, api: any TwitchExchange, routes: ProviderRoutes, abema: AbemaParts,
        background: BackgroundTime = .none, translation: ProviderTextTranslation? = nil
    ) {
        self.init(
            accounts: TwitchAccounts(records: records, exchange: oauth, clock: .device, background: background),
            records: records, routes: routes, api: { _ in api }, abema: abema, clock: .device, translation: translation)
    }

    #if canImport(Network)
    /// With each instance's requests on its own route.
    public convenience init(records: RecordStore, routes: ProviderRoutes, abema: AbemaParts, background: BackgroundTime) {
        self.init(
            accounts: TwitchAccounts(
                records: records, exchange: { RoutedTwitch($0, routes: routes) }, clock: .device, background: background),
            records: records, routes: routes, api: { RoutedTwitch($0, routes: routes) }, abema: abema, clock: .device)
    }
    #endif

    /// Without `translation`, provider text is translated with the shared
    /// translator, its models kept in the app's Application Support.
    init(
        accounts: TwitchAccounts, records: RecordStore, routes: ProviderRoutes,
        api: @escaping @Sendable (String) -> any TwitchExchange, abema: AbemaParts, clock: AccountClock,
        translation: ProviderTextTranslation? = nil
    ) {
        paths = routes
        self.accounts = accounts
        self.records = records
        let translation = translation ?? ProviderTextTranslation(records: records, engine: { BergamotEngine() })
        self.translation = translation
        exchange = api
        self.abema = abema
        self.clock = clock
        self.routes = RoutesModel(records: records)
        let renewing = routes.separate()
        abemaRenewals = AbemaRenewals(
            records: records, exchange: RoutedAbemaAccount(routes: renewing), route: { await renewing.signIn($0) }, clock: clock)
        let wallMs = clock.wallMs
        let providerData = ProviderDataFile(records: records, wallMs: wallMs)
        self.providerData = providerData
        let record = Self.recording(providerData, records)
        picker = PickerModel(
            records: records,
            live: LiveStatuses(wallMs: wallMs, record: record) {
                TwitchCatalog(instance: $0, accounts: accounts, exchange: api($0), failures: routes.failures, wallMs: wallMs)
            },
            series: SeriesEpisodes(lengths: lengths, record: record, wallMs: wallMs) {
                let channels = AbemaChannels(instance: $0, routes: routes, connection: abema.connection, wallMs: wallMs)
                return abema.listings($0, routes, channels, refused: false, clock)
            }, failures: routes.failures, translation: translation)
    }

    /// The picker's provider reads (episode pages, replay lengths, live
    /// status) go through the provider-data store (#1995), and its newer reads
    /// into the instance's saved streams, which the picker shows from its next
    /// setup read. A failure changes nothing shown.
    private static func recording(
        _ providerData: ProviderDataFile, _ records: RecordStore
    ) -> (_ instance: String, _ reads: [ProviderDataRead]) -> Void {
        { instance, reads in
            Task {
                guard let saved = try? await records.providers().instances.first(where: { $0.id == instance }) else { return }
                await providerData.merge(reads, into: ConfiguredStreamStore(saved, records: records))
            }
        }
    }

    /// Prepares ABEMA's streams for the viewer, with each instance's saved
    /// account if it has one (#1777).
    public func abemaPlayback() -> AbemaPlayback {
        let routes = paths.separate()
        let renewals = abemaRenewals
        return abema.playback(
            routes, clock,
            accounts: AbemaAccountAccess(
                records: records, exchange: RoutedAbemaAccount(routes: routes), clock: clock,
                renewed: { await renewals.succeeds($1, $2, of: $0) }))
    }

    /// Each saved ABEMA account's renewal schedule, once, as the app starts.
    public func startAbemaRenewals() async {
        guard !renewalsStarted else { return }
        renewalsStarted = true
        guard let registry = try? await records.providers() else { return }
        await abemaRenewals.start(registry.instances.filter { $0.service == .abema }.map(\.id))
    }

    /// Prepares the end of the app: no new token is asked for, a refresh that
    /// has begun ends, because one that is cut off costs its account, and what
    /// is still being saved is written.
    public func finish() async {
        await accounts.setForeground(false)
        await accounts.refreshed()
        await picker.finish()
        await records.settled()
    }

    /// The Providers page (Android's `ProvidersActivity`).
    public func list() -> ProviderList {
        let renewals = abemaRenewals
        let clear = clearAbemaSignIn
        return ProviderList(
            records: records, accounts: accounts,
            clearSignIn: {
                await renewals.removed($0)
                await clear($0)
            }, translation: translation)
    }

    /// A row's page.
    public func page(_ row: ProviderList.Row) -> ProviderPage { page(row.id, row.service) }

    func page(_ instance: String, _ service: Service) -> ProviderPage {
        // The page's failures belong together.
        let paths = paths.separate()
        let account: TwitchAccountModel?
        var abemaAccount: AbemaAccountModel?
        let attempt: ViewerRoutes.Attempt
        let catalog: (ListingsAccess) -> any StreamCatalog
        if service == .abema {
            account = nil
            let standIn = abemaDeviceStandIn
            abemaAccount = AbemaAccountModel(
                instance: instance, store: AbemaGrantStore(instance: instance, records: records),
                exchange: standIn?.exchange ?? RoutedAbemaAccount(routes: paths), route: { await paths.signIn($0) },
                clock: clock, available: abemaSignIn, signInStart: abemaSignInStart, renewals: abemaRenewals,
                deviceLinks: standIn?.links ?? abema.deviceLinks(instance, paths, clock),
                oneTimeGuests: standIn?.guests ?? abema.signInGuests(instance, paths, clock))
            let parts = abema.page(
                instance, paths, records: records, clock: clock,
                renew: { [renewals = abemaRenewals] in await renewals.renewsExpired($0) })
            attempt = parts.attempt
            catalog = parts.catalog
        } else {
            account = TwitchAccountModel(instance: instance, accounts: accounts, failures: paths.failures)
            attempt = { [accounts] in await accounts.startup($0) }
            catalog = { [exchange, accounts, clock] in
                TwitchListings(
                    catalog: TwitchCatalog(
                        instance: instance, accounts: accounts, exchange: exchange(instance), checksAccount: $0 != .unchecked,
                        failures: paths.failures, wallMs: clock.wallMs),
                    refused: $0 == .refused, monotonicMs: clock.monotonicMs)
            }
        }
        return ProviderPage(
            instance: instance, service: service == .abema ? .abema : .twitch, account: account, abemaAccount: abemaAccount,
            records: records, lengths: lengths, routes: paths, clock: clock, attempt: attempt, catalog: catalog,
            text: ProviderTextPage(translation: translation, instance: instance, service: service), providerData: providerData)
    }
}

/// How the app reaches ABEMA.
public struct AbemaParts: Sendable {
    let helper: AbemaHelper
    let code: any AbemaCodeSource
    let pages: any AbemaPages
    let connection: any AbemaConnecting

    init(helper: AbemaHelper, code: any AbemaCodeSource, pages: any AbemaPages, connection: any AbemaConnecting) {
        self.helper = helper
        self.code = code
        self.pages = pages
        self.connection = connection
    }

    /// ABEMA's public code is kept in `directory`, in the caches.
    public init(helper: AbemaHelper, pages: any AbemaPages, connection: any AbemaConnecting, directory: URL) {
        self.init(helper: helper, code: AbemaBundles(directory: directory, connection: connection), pages: pages, connection: connection)
    }

    /// Without `accounts`, every feed plays as a guest.
    func playback(_ routes: ProviderRoutes, _ clock: AccountClock, accounts: AbemaAccountAccess? = nil) -> AbemaPlayback {
        AbemaPlayback(
            episodes: AbemaEpisodes(helper: helper, code: code, pages: pages, clock: clock),
            channels: AbemaLiveChannels(helper: helper, code: code, pages: pages, connection: connection, clock: clock),
            routes: routes, clock: clock, accounts: accounts,
            guests: { [helper, code, pages] instance in
                AbemaGuests(instance: instance, routes: routes, helper: helper, code: code, pages: pages, clock: clock)
            })
    }

    /// A TV sign-in's challenge for the instance (#1989), prepared on
    /// ABEMA's page over `paths` by a fresh guest.
    func deviceLinks(
        _ instance: String, _ paths: ProviderRoutes, _ clock: AccountClock
    ) -> @Sendable () async -> AbemaPreparedDeviceLink? {
        { [helper, code, pages] in
            await AbemaGuests(instance: instance, routes: paths, helper: helper, code: code, pages: pages, clock: clock)
                .deviceLink()
        }
    }

    /// The fresh guest a TV's ID and one-time password sign-in sends with
    /// for the instance (#2040), prepared on ABEMA's page over `paths`.
    func signInGuests(
        _ instance: String, _ paths: ProviderRoutes, _ clock: AccountClock
    ) -> @Sendable () async -> AbemaSignInGuest? {
        { [helper, code, pages] in
            await AbemaGuests(instance: instance, routes: paths, helper: helper, code: code, pages: pages, clock: clock)
                .signInGuest()
        }
    }

    /// What an instance's page tries its routes with, and what its lists read
    /// over `paths`: with the account's My List and History (#1838) when the
    /// page checks the account, validated as a feed's is. `renew` renews an
    /// expired saved account first; nil renews none.
    func page(
        _ instance: String, _ paths: ProviderRoutes, records: RecordStore, clock: AccountClock,
        renew: (@Sendable (String) async -> Bool)?
    ) -> (attempt: ViewerRoutes.Attempt, catalog: (ListingsAccess) -> any StreamCatalog) {
        let channels = AbemaChannels(instance: instance, routes: paths, connection: connection, wallMs: clock.wallMs)
        let lists = {
            AbemaAccountLists(
                instance: instance,
                accounts: AbemaAccountAccess(
                    records: records, exchange: RoutedAbemaAccount(routes: paths), clock: clock, log: AbemaAccountLists.debugLog),
                exchange: RoutedAbemaCollections(routes: paths), clock: clock, renew: renew)
        }
        return (
            { _ in await channels.attempt() },
            { [self] in listings(instance, paths, channels, refused: $0 == .refused, clock, lists: $0 == .checked ? lists() : nil) }
        )
    }

    /// `lists`: the account's My List and History, when the page checks the
    /// account.
    func listings(
        _ instance: String, _ routes: ProviderRoutes, _ channels: AbemaChannels, refused: Bool, _ clock: AccountClock,
        lists: AbemaAccountLists? = nil
    ) -> AbemaListings {
        AbemaListings(
            guests: AbemaGuests(instance: instance, routes: routes, helper: helper, code: code, pages: pages, clock: clock),
            channels: channels, refused: refused, lists: lists)
    }
}

/// How a page's lists read what the account allows.
enum ListingsAccess {
    /// The provider checks it.
    case checked
    /// The user cancelled that: the saved account says it.
    case unchecked
    /// No route works: nothing is allowed until Retry finds one.
    case refused
}

/// One instance's page (the provider part of Android's
/// `ManageStreamsActivity`): its account and its configured streams. The
/// account's own actions close the streams; once one ends, the account and the
/// streams are read again. After a cancelled check the account is not checked
/// again until the user returns to the page or chooses Validate.
@MainActor
@Observable
public final class ProviderPage {
    /// Twitch's account; nil for ABEMA.
    public let account: TwitchAccountModel?
    /// ABEMA's account; nil for Twitch.
    public let abemaAccount: AbemaAccountModel?
    public let naming: ProviderNaming
    /// Its routes.
    public let connection: ProviderConnection
    /// Its Provider text and Source language.
    public let text: ProviderTextPage?
    /// Opened for an item shared from another app (#1841): Android's Manage
    /// streams without the provider's details, which previews the item and
    /// whose Back is Done.
    public let shared: Bool
    /// What its routes do.
    public private(set) var connectionStatus = routeStartupStatusText(status: .waitingForRoute).render()
    /// The instance's names; nil until it is read.
    public private(set) var names: ProviderDisplayNames?
    /// The instance was read since the page opened or an action ended, so its
    /// account can be shown.
    public private(set) var accountRead = false
    /// Its configured streams, once they are being read.
    public private(set) var streams: StreamManagement?
    /// Shown in place of the streams.
    public private(set) var message: String?
    /// The page is waiting for an accepted change before it closes.
    public private(set) var leaving = false
    /// The instance is being read.
    private var reading = true

    @ObservationIgnored private let instance: String
    @ObservationIgnored private let records: RecordStore
    @ObservationIgnored private let lengths: ReplayLengths
    @ObservationIgnored private let providerData: ProviderDataFile?
    @ObservationIgnored private let routes: ProviderRoutes
    @ObservationIgnored private let clock: AccountClock
    /// The route its account and its lists use.
    @ObservationIgnored private var search: ViewerRoutes?
    @ObservationIgnored private let service: RouteService
    /// Asks the provider on a route, without changing anything there.
    @ObservationIgnored private let attempt: ViewerRoutes.Attempt
    /// What the instance finds.
    @ObservationIgnored private let catalog: (ListingsAccess) -> any StreamCatalog
    @ObservationIgnored private var reads = 0
    @ObservationIgnored private var acting = false
    /// Whether the account is checked again once that action ended.
    @ObservationIgnored private var checksAgain = true
    @ObservationIgnored private var foreground = false
    /// The shared item, until its streams are first read.
    @ObservationIgnored private var sharing: FindStreamsEntry?

    init(
        instance: String, service: RouteService, account: TwitchAccountModel?, abemaAccount: AbemaAccountModel? = nil,
        records: RecordStore, lengths: ReplayLengths,
        routes: ProviderRoutes, clock: AccountClock, attempt: @escaping ViewerRoutes.Attempt,
        catalog: @escaping (ListingsAccess) -> any StreamCatalog, text: ProviderTextPage? = nil,
        sharing: FindStreamsEntry? = nil, providerData: ProviderDataFile? = nil
    ) {
        self.text = text
        self.sharing = sharing
        shared = sharing != nil
        self.instance = instance
        self.account = account
        self.abemaAccount = abemaAccount
        self.records = records
        self.lengths = lengths
        self.providerData = providerData
        self.routes = routes
        self.clock = clock
        self.service = service
        self.attempt = attempt
        self.catalog = catalog
        naming = ProviderNaming(instance: instance, records: records)
        connection = ProviderConnection(instance: instance, records: records)
        message = settingsText(line: .readingConfiguredStreams).render()
        account?.finished = { [weak self] in self?.acted() }
        abemaAccount?.finished = { [weak self] in self?.acted() }
        naming.renamed = { [weak self] in self?.names = $0 }
        connection.changing = { [weak self] in self?.rerouting() }
        connection.settling = { [weak self] in self?.rerouted() }
    }

    /// Retry stands beside the message, except while the page is read. As on
    /// Android, it does nothing until an action under way has ended.
    public var offersRetry: Bool { message != nil && streams == nil && !reading }

    /// The account's actions may be used.
    public var accountEnabled: Bool { !reading && !leaving && !saving }

    /// Its name or its routes are being saved.
    public var saving: Bool { naming.saving || connection.saving }

    /// Stands for the account until it can be shown.
    public var accountPending: String { accountActionsPendingText(checking: false).render() }

    // MARK: The page

    /// The page is on screen: it opened, or the app returned to it.
    public func enter() async {
        foreground = true
        if acting {
            account?.enter()
            abemaAccount?.enter()
        } else {
            await read()
        }
    }

    /// The app left the screen. A sign-in goes on when the app returns. A
    /// shared item not yet previewed is discarded, as on Android.
    public func leave() {
        foreground = false
        sharing = nil
        account?.leave()
        abemaAccount?.leave()
        if account?.busy != true, abemaAccount?.holds != true { acting = false }
        // An action keeps its route.
        if !acting {
            closeStreams()
            endSearch()
        }
    }

    /// Closing the page waits for an accepted change, and is refused while a
    /// Forget has not cleared the account.
    public var holds: Bool {
        leaving || account?.forgetting == true || abemaAccount?.forgetting == true || account?.unconfirmed == true
            || streams?.saving == true || saving || unsaved
    }

    /// A change of the name or the routes could not be saved.
    public var unsaved: Bool { !saving && (naming.failed || connection.failed) }

    public func retryUnsaved() {
        naming.retry()
        connection.retry()
    }

    public func discardUnsaved() {
        naming.discard()
        connection.discard()
    }

    /// Waits for accepted changes; false when the page must stay.
    public func close() async -> Bool {
        leaving = true
        defer { leaving = false }
        let shown = message
        message = settingsText(line: .savingBeforeReturning).render()
        await streams?.settled()
        await account?.settled()
        await abemaAccount?.settled()
        await naming.settled()
        await connection.settled()
        guard !unsaved else {
            message = shown
            return false
        }
        guard account?.unconfirmed != true else {
            closeStreams()
            message = settingsText(line: .accountChangesUnconfirmed).render()
            return false
        }
        return true
    }

    /// The page closed.
    public func closed() {
        foreground = false
        account?.close()
        abemaAccount?.close()
        closeStreams()
        endSearch()
    }

    /// Reads the instance, then its account and its streams.
    public func read() async { await read(checksAccount: true, keeps: nil) }

    /// Tries its routes in order, or goes on with the one an action `keeps`.
    private func read(checksAccount: Bool, keeps: RouteCandidate?) async {
        guard foreground, !acting, !leaving else { return }
        closeStreams()
        endSearch()
        if checksAccount { account?.reset() }
        abemaAccount?.reset()
        accountRead = false
        connectionStatus = routeStartupStatusText(status: .waitingForRoute).render()
        reading = true
        let read = reads
        message = settingsText(line: .readingConfiguredStreams).render()
        do {
            await connection.settled()
            let registry = try await records.providers()
            let inventory = try await SavedRoutes(records: records).list()
            guard reads == read else { return }
            guard let saved = registry.instances.first(where: { $0.id == instance }) else {
                reading = false
                names = nil
                message = settingsText(line: .instanceUnavailableReturn).render()
                return
            }
            names = saved.names
            text?.existing = registry.instances.map(\.id)
            text?.translation.refresh()
            naming.read(registry)
            connection.read(saved, inventory)
            guard !saved.routes.isEmpty else {
                reading = false
                connectionStatus = settingsText(line: .chooseRoute).render()
                message = settingsText(line: .chooseRouteToUse).render()
                return
            }
            let search = walk()
            self.search = search
            guard await look(search, keeps, asks: checksAccount), reads == read else { return }
            reading = false
            guard
                let streams = StreamManagement(
                    instance: saved, catalog: catalog(!checksAccount ? .unchecked : search.failed ? .refused : .checked),
                    lengths: lengths, records: records, failures: routes.failures, wallMs: clock.wallMs,
                    translation: text?.translation, providerData: providerData)
            else {
                message = settingsText(line: .instanceUnavailableReturn).render()
                return
            }
            // The lists say nothing was checked, and their Retry checks it.
            if !checksAccount { streams.retries = { [weak self] in Task { await self?.read() } } }
            if checksAccount, search.failed { streams.noRoute { [weak self] in await self?.findRoute() } }
            self.streams = streams
            message = nil
            streams.load()
            if let entry = sharing { preview(entry, in: streams) }
            accountRead = true
            if checksAccount { account?.enter(checked: search.admitted) } else { account?.showSaved() }
            abemaAccount?.enter(checks: checksAccount)
        } catch {
            guard reads == read else { return }
            routes.failures.report(.configuredSourcesRead, settings: error)
            reading = false
            message = settingsText(line: .streamSettingsUnreadable).render()
        }
    }

    /// Shows the shared item once the streams are read, as Android's handoff
    /// does once: a page read again later lists as usual.
    private func preview(_ entry: FindStreamsEntry, in streams: StreamManagement) {
        sharing = nil
        streams.preview(entry) { [weak self, weak streams] shown in
            guard !shown, let self, let streams, self.streams === streams else { return }
            closeStreams()
            message = settingsText(line: .sharedPreviewFailed).render()
        }
    }

    /// Retry in the lists, when no route worked: the page tries its routes
    /// again as when it opened. Nil when none works, or when the user chose
    /// another list meanwhile, which leaves the page as it was.
    private func findRoute() async -> (any StreamCatalog)? {
        let (read, last, status) = (reads, search, connectionStatus)
        account?.reset()
        abemaAccount?.reset()
        accountRead = false
        let search = walk()
        self.search = search
        await noteUnreadable()
        let ended = await look(search, nil, asks: true)
        guard reads == read else { return nil }
        if !ended {
            last?.choose()
            self.search = last
            connectionStatus = status
        }
        accountRead = true
        account?.enter(checked: search.admitted)
        abemaAccount?.enter(checks: true)
        return ended && !search.failed ? catalog(.checked) : nil
    }

    /// Settings that cannot be read fail every route, and are noted as when the
    /// page opens.
    private func noteUnreadable() async {
        do {
            _ = try await records.providers()
            _ = try await SavedRoutes(records: records).list()
        } catch {
            if !Task.isCancelled { routes.failures.report(.configuredSourcesRead, settings: error) }
        }
    }

    private func walk() -> ViewerRoutes {
        ViewerRoutes(page: instance, service: service, routes: routes, nowMs: clock.monotonicMs, attempt: attempt)
    }

    private func look(_ search: ViewerRoutes, _ keeps: RouteCandidate?, asks: Bool) async -> Bool {
        let show: (String) -> Void = { [weak self] in self?.connectionStatus = $0 }
        if let keeps, let now = await routes.current(keeps, of: instance) { return await search.keep(now, asks: asks, show) }
        return await search.prepare(show)
    }

    private func endSearch() {
        search?.stop()
        search = nil
    }

    // MARK: Its routes

    /// What uses the old routes ends, also an action under way.
    private func rerouting() {
        closeStreams()
        acting = false
        account?.reset()
        abemaAccount?.cancel()
        abemaAccount?.reset()
        accountRead = false
        endSearch()
        message = settingsText(line: .updatingProviderAccess).render()
    }

    private func rerouted() {
        guard foreground, streams == nil else { return }
        Task { await read() }
    }

    // MARK: The account's actions

    public func connect() {
        if abemaAccount != nil { return actAbema { $0.connect(fresh: false) } }
        act { $0.connect() }
    }
    public func validate() {
        if abemaAccount != nil { return actAbema { $0.check() } }
        act { $0.validate() }
    }
    public func forget() {
        if abemaAccount != nil { return actAbema { $0.forget() } }
        act { $0.forget() }
    }
    public func cancel() {
        if abemaAccount != nil { return actAbema { $0.cancel() } }
        act { checksAgain = $0.cancel() }
    }
    /// ABEMA's Sign in again.
    public func signInAgain() { actAbema { $0.connect(fresh: true) } }
    /// ABEMA's Sign in with QR code (#1989), which a TV offers.
    public func connectDevice() { actAbema { $0.connectDevice() } }
    /// ABEMA's Sign in with ID and one-time password (#2040), which a TV
    /// offers.
    public func connectOneTime(id: String, password: String) { actAbema { $0.connectOneTime(id: id, password: password) } }
    /// ABEMA's Finish connection.
    public func finishSignIn() { actAbema { $0.finish() } }

    /// ABEMA's actions end in the section, which says when (`acted`). A
    /// sign-in's Cancel and Finish connection are its own.
    private func actAbema(_ action: (AbemaAccountModel) -> Void) {
        guard let abemaAccount, accountEnabled else { return }
        acting = true
        checksAgain = true
        closeStreams()
        message = settingsText(line: .updatingProviderAccess).render()
        action(abemaAccount)
    }

    private func act(_ action: (TwitchAccountModel) -> Void) {
        guard accountEnabled, let account else { return }
        acting = true
        checksAgain = true
        closeStreams()
        message = settingsText(line: .updatingProviderAccess).render()
        action(account)
        if !account.busy { acted() }
    }

    private func acted() {
        guard acting else { return }
        acting = false
        let checks = checksAgain
        let route = search?.route
        if foreground { Task { await read(checksAccount: checks, keeps: route) } }
    }

    private func closeStreams() {
        reads += 1
        streams?.close()
        streams = nil
        reading = false
    }
}
