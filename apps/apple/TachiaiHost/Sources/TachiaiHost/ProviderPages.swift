import Foundation
import Observation
import TachiaiCore

/// What the app's pages share: the encrypted records, the Twitch accounts and
/// the connections to Twitch.
@MainActor
public final class ProviderPages {
    public let accounts: TwitchAccounts
    public let picker: PickerModel
    /// The Routes page.
    public let routes: RoutesModel

    public let records: RecordStore
    private let paths: ProviderRoutes
    private let exchange: @Sendable (String) -> any TwitchExchange
    private let wallMs: @Sendable () -> Int64
    private let monotonicMs: @Sendable () -> Int64

    convenience init(
        records: RecordStore, oauth: any TwitchOAuthExchange, api: any TwitchExchange, routes: ProviderRoutes,
        background: BackgroundTime = .none
    ) {
        self.init(
            accounts: TwitchAccounts(records: records, exchange: oauth, clock: .device, background: background),
            records: records, routes: routes, api: api, clock: .device)
    }

    #if canImport(Network)
    /// With each instance's requests on its own route.
    public convenience init(records: RecordStore, routes: ProviderRoutes, background: BackgroundTime) {
        self.init(
            accounts: TwitchAccounts(
                records: records, exchange: { RoutedTwitch($0, routes: routes) }, clock: .device, background: background),
            records: records, routes: routes, api: { RoutedTwitch($0, routes: routes) }, clock: .device)
    }
    #endif

    convenience init(
        accounts: TwitchAccounts, records: RecordStore, routes: ProviderRoutes, api: any TwitchExchange, clock: AccountClock
    ) {
        self.init(accounts: accounts, records: records, routes: routes, api: { _ in api }, clock: clock)
    }

    init(
        accounts: TwitchAccounts, records: RecordStore, routes: ProviderRoutes,
        api: @escaping @Sendable (String) -> any TwitchExchange, clock: AccountClock
    ) {
        paths = routes
        self.accounts = accounts
        self.records = records
        exchange = api
        wallMs = clock.wallMs
        self.routes = RoutesModel(records: records)
        monotonicMs = clock.monotonicMs
        picker = PickerModel(
            records: records,
            live: LiveStatuses(wallMs: wallMs) { [wallMs] in
                TwitchCatalog(instance: $0, accounts: accounts, exchange: api($0), wallMs: wallMs)
            })
    }

    /// The Providers page (Android's `ProvidersActivity`).
    public func list() -> ProviderList { ProviderList(records: records, accounts: accounts) }

    /// One Twitch instance's page.
    public func page(_ instance: String) -> ProviderPage {
        ProviderPage(
            instance: instance, accounts: accounts, records: records, routes: paths, wallMs: wallMs, monotonicMs: monotonicMs
        ) {
            [exchange, accounts, wallMs, monotonicMs] in
            TwitchListings(
                catalog: TwitchCatalog(
                    instance: instance, accounts: accounts, exchange: exchange(instance), checksAccount: $0 != .unchecked,
                    wallMs: wallMs),
                refused: $0 == .refused, monotonicMs: monotonicMs)
        }
    }
}

/// How a page's lists read what the account allows.
enum ListingsAccess {
    /// It is checked with Twitch.
    case checked
    /// The user cancelled that: the saved account says it.
    case unchecked
    /// No route works: nothing is allowed until the page is read again.
    case refused
}

/// One Twitch instance's page (the provider part of Android's
/// `ManageStreamsActivity`): its account and its configured streams. The
/// account's own actions close the streams; once one ends, the account and the
/// streams are read again. After a cancelled check the account is not checked
/// again until the user returns to the page or chooses Validate.
@MainActor
@Observable
public final class ProviderPage {
    public let account: TwitchAccountModel
    public let naming: ProviderNaming
    /// Its routes.
    public let connection: ProviderConnection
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
    @ObservationIgnored private let accounts: TwitchAccounts
    @ObservationIgnored private let records: RecordStore
    @ObservationIgnored private let routes: ProviderRoutes
    @ObservationIgnored private let wallMs: @Sendable () -> Int64
    @ObservationIgnored private let monotonicMs: @Sendable () -> Int64
    /// The route its account and its lists use.
    @ObservationIgnored private var search: ViewerRoutes?
    /// What the account finds.
    @ObservationIgnored private let listings: (ListingsAccess) -> TwitchListings
    @ObservationIgnored private var reads = 0
    @ObservationIgnored private var acting = false
    /// Whether the account is checked again once that action ended.
    @ObservationIgnored private var checksAgain = true
    @ObservationIgnored private var foreground = false

    init(
        instance: String, accounts: TwitchAccounts, records: RecordStore, routes: ProviderRoutes,
        wallMs: @escaping @Sendable () -> Int64, monotonicMs: @escaping @Sendable () -> Int64,
        listings: @escaping (ListingsAccess) -> TwitchListings
    ) {
        self.instance = instance
        self.accounts = accounts
        self.records = records
        self.routes = routes
        self.wallMs = wallMs
        self.monotonicMs = monotonicMs
        self.listings = listings
        account = TwitchAccountModel(instance: instance, accounts: accounts)
        naming = ProviderNaming(instance: instance, records: records)
        connection = ProviderConnection(instance: instance, records: records)
        message = settingsText(line: .readingConfiguredStreams).render()
        account.finished = { [weak self] in self?.acted() }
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
        if acting { account.enter() } else { await read() }
    }

    /// The app left the screen. A sign-in goes on when the app returns.
    public func leave() {
        foreground = false
        account.leave()
        if !account.busy { acting = false }
        // An action keeps its route.
        if !acting {
            closeStreams()
            endSearch()
        }
    }

    /// Closing the page waits for an accepted change, and is refused while a
    /// Forget has not cleared the account.
    public var holds: Bool {
        leaving || account.forgetting || account.unconfirmed || streams?.saving == true || saving || unsaved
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
        await account.settled()
        await naming.settled()
        await connection.settled()
        guard !unsaved else {
            message = shown
            return false
        }
        guard !account.unconfirmed else {
            closeStreams()
            message = settingsText(line: .accountChangesUnconfirmed).render()
            return false
        }
        return true
    }

    /// The page closed.
    public func closed() {
        foreground = false
        account.close()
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
        if checksAccount { account.reset() }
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
            naming.read(registry)
            connection.read(saved, inventory)
            guard !saved.routes.isEmpty else {
                reading = false
                connectionStatus = settingsText(line: .chooseRoute).render()
                message = settingsText(line: .chooseRouteToUse).render()
                return
            }
            let search = ViewerRoutes(page: instance, routes: routes, nowMs: monotonicMs) { [accounts] in
                await accounts.startup($0)
            }
            self.search = search
            guard await look(search, keeps, asks: checksAccount), reads == read else { return }
            reading = false
            let streams = StreamManagement(
                instance: saved, listings: listings(!checksAccount ? .unchecked : search.failed ? .refused : .checked),
                records: records, wallMs: wallMs)
            // The lists say nothing was checked, and their Retry checks it.
            if !checksAccount { streams.retries = { [weak self] in Task { await self?.read() } } }
            self.streams = streams
            message = nil
            streams.load()
            accountRead = true
            if checksAccount { account.enter(checked: search.admitted) } else { account.showSaved() }
        } catch {
            guard reads == read else { return }
            reading = false
            message = settingsText(line: .streamSettingsUnreadable).render()
        }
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
        account.reset()
        accountRead = false
        endSearch()
        message = settingsText(line: .updatingProviderAccess).render()
    }

    private func rerouted() {
        guard foreground, streams == nil else { return }
        Task { await read() }
    }

    // MARK: The account's actions

    public func connect() { act { $0.connect() } }
    public func validate() { act { $0.validate() } }
    public func forget() { act { $0.forget() } }
    public func cancel() { act { checksAgain = $0.cancel() } }

    private func act(_ action: (TwitchAccountModel) -> Void) {
        guard accountEnabled else { return }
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
