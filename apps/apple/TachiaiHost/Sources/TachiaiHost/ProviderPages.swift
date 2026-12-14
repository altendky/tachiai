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

    public let records: RecordStore
    private let exchange: @Sendable (String) -> any TwitchExchange
    private let abema: AbemaParts
    private let lengths = ReplayLengths()
    private let clock: AccountClock

    convenience init(
        records: RecordStore, oauth: any TwitchOAuthExchange, api: any TwitchExchange, abema: AbemaParts,
        background: BackgroundTime = .none
    ) {
        self.init(
            accounts: TwitchAccounts(records: records, exchange: oauth, clock: .device, background: background),
            records: records, api: { _ in api }, abema: abema, clock: .device)
    }

    #if canImport(Network)
    /// With each instance's requests on its own route.
    public convenience init(records: RecordStore, routes: ProviderRoutes, abema: AbemaParts, background: BackgroundTime) {
        self.init(
            accounts: TwitchAccounts(
                records: records, exchange: { RoutedTwitch($0, routes: routes) }, clock: .device, background: background),
            records: records, api: { RoutedTwitch($0, routes: routes) }, abema: abema, clock: .device)
    }
    #endif

    init(
        accounts: TwitchAccounts, records: RecordStore, api: @escaping @Sendable (String) -> any TwitchExchange,
        abema: AbemaParts, clock: AccountClock
    ) {
        self.accounts = accounts
        self.records = records
        exchange = api
        self.abema = abema
        self.clock = clock
        routes = RoutesModel(records: records)
        let wallMs = clock.wallMs
        picker = PickerModel(
            records: records,
            live: LiveStatuses(wallMs: wallMs) {
                TwitchCatalog(instance: $0, accounts: accounts, exchange: api($0), wallMs: wallMs)
            })
    }

    /// Prepares ABEMA's streams for the viewer.
    public func abemaPlayback() -> AbemaPlayback { abema.playback(records, clock) }

    /// The Providers page (Android's `ProvidersActivity`).
    public func list() async -> ProviderList { await ProviderList(records) }

    /// A row's page; nil for one that does not open.
    public func page(_ row: ProviderList.Row) -> ProviderPage? { row.opens ? page(row.id, row.service) : nil }

    func page(_ instance: String, _ service: Service) -> ProviderPage {
        ProviderPage(
            instance: instance, account: service == .twitch ? TwitchAccountModel(instance: instance, accounts: accounts) : nil,
            records: records, lengths: lengths, wallMs: clock.wallMs
        ) { [exchange, accounts, records, abema, clock] checksAccount in
            guard service == .twitch else { return abema.listings(instance, records: records, clock) }
            return TwitchListings(
                catalog: TwitchCatalog(
                    instance: instance, accounts: accounts, exchange: exchange(instance), checksAccount: checksAccount, wallMs: clock.wallMs),
                monotonicMs: clock.monotonicMs)
        }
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

    func playback(_ records: RecordStore, _ clock: AccountClock) -> AbemaPlayback {
        AbemaPlayback(records: records, clock: clock) { instance in
            let system = AbemaSystemNetwork(instance: instance, records: records, parts: self)
            return AbemaEpisodes(helper: helper, code: system, pages: system, clock: clock)
        }
    }

    func listings(_ instance: String, records: RecordStore, _ clock: AccountClock) -> AbemaListings {
        let system = AbemaSystemNetwork(instance: instance, records: records, parts: self)
        return AbemaListings(
            guests: AbemaGuests(helper: helper, code: system, pages: system, clock: clock), connection: system, wallMs: clock.wallMs)
    }
}

/// The Providers page's rows.
public struct ProviderList: Equatable, Sendable {
    public struct Row: Equatable, Sendable, Identifiable {
        public let id: String
        public let name: String
        public let route: String
        /// What choosing the row does, for VoiceOver.
        public let action: String
        let service: Service
        /// The instance has a page here.
        public var opens: Bool { serviceKey(service) != nil }
    }

    public let rows: [Row]
    public let message: String?

    init(_ records: RecordStore) async {
        do {
            rows = try await records.providers().instances.compactMap { instance in
                guard serviceTitle(service: instance.service) != nil else { return nil }
                let name = instance.names.primary
                return Row(
                    id: instance.id, name: instance.inlineName, route: instance.routeTitle,
                    action: settingsText(line: .configureProvider(name: name)).render(), service: instance.service)
            }
            message = nil
        } catch {
            rows = []
            message = settingsText(line: .providerSetupUnreadable).render()
        }
    }
}

/// One instance's page (the provider part of Android's
/// `ManageStreamsActivity`): its account and its configured streams. The
/// account's own actions close the streams; once one ends, the account and the
/// streams are read again. After a cancelled check the account is not checked
/// again until the user returns to the page or chooses Validate.
@MainActor
@Observable
public final class ProviderPage {
    /// Nil for ABEMA, whose accounts come later (#1607).
    public let account: TwitchAccountModel?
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
    @ObservationIgnored private let wallMs: @Sendable () -> Int64
    /// What the instance finds, and whether reading its access checks the
    /// account.
    @ObservationIgnored private let catalog: (Bool) -> any StreamCatalog
    @ObservationIgnored private var reads = 0
    @ObservationIgnored private var acting = false
    /// Whether the account is checked again once that action ended.
    @ObservationIgnored private var checksAgain = true
    @ObservationIgnored private var foreground = false

    init(
        instance: String, account: TwitchAccountModel?, records: RecordStore, lengths: ReplayLengths,
        wallMs: @escaping @Sendable () -> Int64, catalog: @escaping (Bool) -> any StreamCatalog
    ) {
        self.instance = instance
        self.account = account
        self.records = records
        self.lengths = lengths
        self.wallMs = wallMs
        self.catalog = catalog
        message = settingsText(line: .readingConfiguredStreams).render()
        account?.finished = { [weak self] in self?.acted() }
    }

    /// Retry stands beside the message, except while the page is read. As on
    /// Android, it does nothing until an action under way has ended.
    public var offersRetry: Bool { message != nil && streams == nil && !reading }

    /// The account's actions may be used.
    public var accountEnabled: Bool { !reading && !leaving }

    /// Stands for the account until it can be shown.
    public var accountPending: String { accountActionsPendingText(checking: false).render() }

    // MARK: The page

    /// The page is on screen: it opened, or the app returned to it.
    public func enter() async {
        foreground = true
        if acting { account?.enter() } else { await read() }
    }

    /// The app left the screen. A sign-in goes on when the app returns.
    public func leave() {
        foreground = false
        account?.leave()
        if account?.busy != true { acting = false }
        if !acting { closeStreams() }
    }

    /// Closing the page waits for an accepted change, and is refused while a
    /// Forget has not cleared the account.
    public var holds: Bool {
        leaving || account?.forgetting == true || account?.unconfirmed == true || streams?.saving == true
    }

    /// Waits for accepted changes; false when the page must stay.
    public func close() async -> Bool {
        leaving = true
        defer { leaving = false }
        message = settingsText(line: .savingBeforeReturning).render()
        await streams?.settled()
        await account?.settled()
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
        closeStreams()
    }

    /// Reads the instance, then its account and its streams.
    public func read() async { await read(checksAccount: true) }

    private func read(checksAccount: Bool) async {
        guard foreground, !acting, !leaving else { return }
        closeStreams()
        if checksAccount { account?.reset() }
        accountRead = false
        reading = true
        let read = reads
        message = settingsText(line: .readingConfiguredStreams).render()
        do {
            let registry = try await records.providers()
            guard reads == read else { return }
            reading = false
            guard let saved = registry.instances.first(where: { $0.id == instance }) else {
                names = nil
                message = settingsText(line: .instanceUnavailableReturn).render()
                return
            }
            names = saved.names
            guard !saved.routes.isEmpty else {
                message = settingsText(line: .chooseRouteToUse).render()
                return
            }
            guard
                let streams = StreamManagement(
                    instance: saved, catalog: catalog(checksAccount), lengths: lengths, records: records, wallMs: wallMs)
            else {
                message = settingsText(line: .instanceUnavailableReturn).render()
                return
            }
            // The lists say nothing was checked, and their Retry checks it.
            if !checksAccount { streams.retries = { [weak self] in Task { await self?.read() } } }
            self.streams = streams
            message = nil
            streams.load()
            accountRead = true
            if checksAccount { account?.enter() } else { account?.showSaved() }
        } catch {
            guard reads == read else { return }
            reading = false
            message = settingsText(line: .streamSettingsUnreadable).render()
        }
    }

    // MARK: The account's actions

    public func connect() { act { $0.connect() } }
    public func validate() { act { $0.validate() } }
    public func forget() { act { $0.forget() } }
    public func cancel() { act { checksAgain = $0.cancel() } }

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
        if foreground { Task { await read(checksAccount: checks) } }
    }

    private func closeStreams() {
        reads += 1
        streams?.close()
        streams = nil
        reading = false
    }
}
