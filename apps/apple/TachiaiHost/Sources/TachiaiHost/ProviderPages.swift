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
    private let exchange: @Sendable (String) -> any TwitchExchange
    private let wallMs: @Sendable () -> Int64
    private let monotonicMs: @Sendable () -> Int64

    convenience init(
        records: RecordStore, oauth: any TwitchOAuthExchange, api: any TwitchExchange, background: BackgroundTime = .none
    ) {
        self.init(
            accounts: TwitchAccounts(records: records, exchange: oauth, clock: .device, background: background),
            records: records, api: api, clock: .device)
    }

    #if canImport(Network)
    /// With each instance's requests on its own route.
    public convenience init(records: RecordStore, routes: ProviderRoutes, background: BackgroundTime) {
        self.init(
            accounts: TwitchAccounts(
                records: records, exchange: { RoutedTwitch($0, routes: routes) }, clock: .device, background: background),
            records: records, api: { RoutedTwitch($0, routes: routes) }, clock: .device)
    }
    #endif

    convenience init(accounts: TwitchAccounts, records: RecordStore, api: any TwitchExchange, clock: AccountClock) {
        self.init(accounts: accounts, records: records, api: { _ in api }, clock: clock)
    }

    init(
        accounts: TwitchAccounts, records: RecordStore, api: @escaping @Sendable (String) -> any TwitchExchange,
        clock: AccountClock
    ) {
        self.accounts = accounts
        self.records = records
        exchange = api
        wallMs = clock.wallMs
        routes = RoutesModel(records: records)
        monotonicMs = clock.monotonicMs
        picker = PickerModel(
            records: records,
            live: LiveStatuses(wallMs: wallMs) { [wallMs] in
                TwitchCatalog(instance: $0, accounts: accounts, exchange: api($0), wallMs: wallMs)
            })
    }

    /// The Providers page (Android's `ProvidersActivity`).
    public func list() async -> ProviderList { await ProviderList(records) }

    /// One Twitch instance's page.
    public func page(_ instance: String) -> ProviderPage {
        ProviderPage(instance: instance, accounts: accounts, records: records, wallMs: wallMs) {
            [exchange, accounts, wallMs, monotonicMs] in
            TwitchListings(
                catalog: TwitchCatalog(
                    instance: instance, accounts: accounts, exchange: exchange(instance), checksAccount: $0, wallMs: wallMs),
                monotonicMs: monotonicMs)
        }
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
        /// The instance has a page here. ABEMA's comes later (#1607).
        public let opens: Bool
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
                    action: settingsText(line: .configureProvider(name: name)).render(), opens: instance.service == .twitch)
            }
            message = nil
        } catch {
            rows = []
            message = settingsText(line: .providerSetupUnreadable).render()
        }
    }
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
    @ObservationIgnored private let wallMs: @Sendable () -> Int64
    /// What the account finds, and whether reading its access checks the
    /// account.
    @ObservationIgnored private let listings: (Bool) -> TwitchListings
    @ObservationIgnored private var reads = 0
    @ObservationIgnored private var acting = false
    /// Whether the account is checked again once that action ended.
    @ObservationIgnored private var checksAgain = true
    @ObservationIgnored private var foreground = false

    init(
        instance: String, accounts: TwitchAccounts, records: RecordStore, wallMs: @escaping @Sendable () -> Int64,
        listings: @escaping (Bool) -> TwitchListings
    ) {
        self.instance = instance
        self.accounts = accounts
        self.records = records
        self.wallMs = wallMs
        self.listings = listings
        account = TwitchAccountModel(instance: instance, accounts: accounts)
        message = settingsText(line: .readingConfiguredStreams).render()
        account.finished = { [weak self] in self?.acted() }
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
        if acting { account.enter() } else { await read() }
    }

    /// The app left the screen. A sign-in goes on when the app returns.
    public func leave() {
        foreground = false
        account.leave()
        if !account.busy { acting = false }
        if !acting { closeStreams() }
    }

    /// Closing the page waits for an accepted change, and is refused while a
    /// Forget has not cleared the account.
    public var holds: Bool { leaving || account.forgetting || account.unconfirmed || streams?.saving == true }

    /// Waits for accepted changes; false when the page must stay.
    public func close() async -> Bool {
        leaving = true
        defer { leaving = false }
        message = settingsText(line: .savingBeforeReturning).render()
        await streams?.settled()
        await account.settled()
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
    }

    /// Reads the instance, then its account and its streams.
    public func read() async { await read(checksAccount: true) }

    private func read(checksAccount: Bool) async {
        guard foreground, !acting, !leaving else { return }
        closeStreams()
        if checksAccount { account.reset() }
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
            let streams = StreamManagement(instance: saved, listings: listings(checksAccount), records: records, wallMs: wallMs)
            // The lists say nothing was checked, and their Retry checks it.
            if !checksAccount { streams.retries = { [weak self] in Task { await self?.read() } } }
            self.streams = streams
            message = nil
            streams.load()
            accountRead = true
            if checksAccount { account.enter() } else { account.showSaved() }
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
        if foreground { Task { await read(checksAccount: checks) } }
    }

    private func closeStreams() {
        reads += 1
        streams?.close()
        streams = nil
        reading = false
    }
}
