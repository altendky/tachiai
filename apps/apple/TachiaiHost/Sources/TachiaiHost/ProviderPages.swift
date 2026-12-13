import Foundation
import Observation
import TachiaiCore

/// What the app's pages share: the encrypted records, the Twitch accounts and
/// the connections to Twitch.
@MainActor
public final class ProviderPages {
    public let accounts: TwitchAccounts
    public let picker: PickerModel

    private let records: RecordStore
    private let exchange: any TwitchExchange
    private let wallMs: @Sendable () -> Int64

    public convenience init(records: RecordStore, oauth: any TwitchOAuthExchange, api: any TwitchExchange) {
        self.init(accounts: TwitchAccounts(records: records, exchange: oauth), records: records, api: api, clock: .device)
    }

    init(accounts: TwitchAccounts, records: RecordStore, api: any TwitchExchange, clock: AccountClock) {
        self.accounts = accounts
        self.records = records
        exchange = api
        wallMs = clock.wallMs
        picker = PickerModel(
            records: records,
            live: LiveStatuses(wallMs: wallMs) { [wallMs] in
                TwitchCatalog(instance: $0, accounts: accounts, exchange: api, wallMs: wallMs)
            })
    }

    /// The Providers page (Android's `ProvidersActivity`).
    public func list() async -> ProviderList { await ProviderList(records) }

    /// One Twitch instance's page.
    public func page(_ instance: String) -> ProviderPage {
        ProviderPage(instance: instance, accounts: accounts, records: records, wallMs: wallMs) { [exchange, accounts, wallMs] in
            TwitchCatalog(instance: instance, accounts: accounts, exchange: exchange, wallMs: wallMs)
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
/// account's own actions close the streams, which are read again afterwards
/// with what the account then allows.
@MainActor
@Observable
public final class ProviderPage {
    public let account: TwitchAccountModel
    /// The instance's names; nil until it is read.
    public private(set) var names: ProviderDisplayNames?
    /// Its configured streams, once they are being read.
    public private(set) var streams: StreamManagement?
    /// Shown in place of the streams.
    public private(set) var message: String?
    /// The message comes from a failed read, which can be repeated.
    public private(set) var canRetry = false
    /// The page is waiting for an accepted change before it closes.
    public private(set) var leaving = false

    @ObservationIgnored private let instance: String
    @ObservationIgnored private let accounts: TwitchAccounts
    @ObservationIgnored private let records: RecordStore
    @ObservationIgnored private let wallMs: @Sendable () -> Int64
    @ObservationIgnored private let catalog: () -> TwitchCatalog
    @ObservationIgnored private var reads = 0
    @ObservationIgnored private var acting = false
    @ObservationIgnored private var foreground = false

    init(
        instance: String, accounts: TwitchAccounts, records: RecordStore, wallMs: @escaping @Sendable () -> Int64,
        catalog: @escaping () -> TwitchCatalog
    ) {
        self.instance = instance
        self.accounts = accounts
        self.records = records
        self.wallMs = wallMs
        self.catalog = catalog
        account = TwitchAccountModel(instance: instance, accounts: accounts)
        message = settingsText(line: .readingConfiguredStreams).render()
        account.finished = { [weak self] in self?.acted() }
    }

    // MARK: The page

    /// The page is on screen: it opened, or the app returned to it.
    public func enter() async {
        foreground = true
        account.enter()
        if !acting { await read() }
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

    /// Reads the instance and its streams.
    public func read() async {
        closeStreams()
        let read = reads
        message = settingsText(line: .readingConfiguredStreams).render()
        do {
            let registry = try await records.providers()
            guard reads == read, foreground else { return }
            guard let saved = registry.instances.first(where: { $0.id == instance }) else {
                message = settingsText(line: .instanceUnavailableReturn).render()
                canRetry = true
                return
            }
            names = saved.names
            guard !saved.routes.isEmpty else {
                message = settingsText(line: .chooseRouteToUse).render()
                canRetry = true
                return
            }
            let streams = StreamManagement(instance: saved, catalog: catalog(), records: records, wallMs: wallMs)
            self.streams = streams
            message = nil
            streams.load()
        } catch {
            guard reads == read else { return }
            message = settingsText(line: .streamSettingsUnreadable).render()
            canRetry = true
        }
    }

    // MARK: The account's actions

    public func connect() { act { $0.connect() } }
    public func validate() { act { $0.validate() } }
    public func forget() { act { $0.forget() } }
    public func cancel() { account.cancel() }

    private func act(_ action: (TwitchAccountModel) -> Void) {
        acting = true
        closeStreams()
        message = settingsText(line: .updatingProviderAccess).render()
        action(account)
        if !account.busy { acted() }
    }

    private func acted() {
        guard acting else { return }
        acting = false
        if foreground { Task { await read() } }
    }

    private func closeStreams() {
        reads += 1
        streams?.close()
        streams = nil
        canRetry = false
    }
}
