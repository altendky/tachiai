import Foundation
import Observation
import TachiaiCore

extension RecordStore {
    /// Makes one of the model's changes to the saved provider setup and
    /// returns it. The first change also saves the default instances.
    func changeProviders<Change: Sendable>(
        _ change: @Sendable (ProviderRegistry) throws -> (ProviderRegistry, Change)
    ) throws -> (registry: ProviderRegistry, change: Change) {
        try update(.providerRegistry) { stored in
            let registry = try stored.get().map { try providerRegistryFromJson(json: $0) } ?? providerRegistryUncommittedDefault()
            let (changed, result) = try change(registry)
            return (try providerRegistryToJson(registry: changed), (changed, result))
        }
    }
}

/// The Providers page (Android's `ProvidersActivity`): the provider instances,
/// with adding, reordering and deleting them.
@MainActor
@Observable
public final class ProviderList {
    public struct Row: Equatable, Sendable, Identifiable {
        public let id: String
        public let name: String
        /// Its name alone, as the actions say it.
        public let primary: String
        public let route: String
        /// What choosing the row does, for VoiceOver.
        public let action: String
        let service: Service
    }

    /// Adds an instance of a service.
    public struct Addition: Equatable, Sendable, Identifiable {
        public let id: String
        public let title: String
        public let enabled: Bool
        let service: Service
    }

    /// Nil until they are read.
    public private(set) var rows: [Row]?
    public private(set) var message: String?
    /// A change is being saved, which holds the page.
    public private(set) var changing = false
    private var reading = true

    @ObservationIgnored private let records: RecordStore
    @ObservationIgnored private let accounts: TwitchAccounts
    /// Clears a deleted instance's ABEMA sign-in page data.
    @ObservationIgnored private let clearSignIn: @MainActor (String) async -> Void
    /// The text settings, which keep a choice per instance.
    @ObservationIgnored private let translation: ProviderTextTranslation?
    @ObservationIgnored private var revision = 0
    @ObservationIgnored private var change: Task<Void, Never>?

    init(
        records: RecordStore, accounts: TwitchAccounts, clearSignIn: @escaping @MainActor (String) async -> Void = { _ in },
        translation: ProviderTextTranslation? = nil
    ) {
        self.translation = translation
        self.records = records
        self.accounts = accounts
        self.clearSignIn = clearSignIn
    }

    public var actions: Bool { !reading && !changing }

    public var additions: [Addition] {
        let room = actions && (rows?.count ?? 0) < Int(modelLimits().maxProviderInstances)
        return [Service.abema, .twitch].compactMap { service in
            guard let key = serviceKey(service), let title = serviceTitle(service: service) else { return nil }
            return Addition(
                id: key, title: settingsText(line: .addInstance(service: title)).render(), enabled: room, service: service)
        }
    }

    /// The page is on screen: it opened, or the user returned to it.
    public func read() async {
        revision += 1
        let current = revision
        reading = true
        await change?.value
        // As on Android, the page also needs the saved routes to be readable.
        let routes = try? await SavedRoutes(records: records).list()
        let registry = try? await records.providers()
        guard revision == current else { return }
        if let registry, routes != nil {
            show(registry)
            message = nil
            reading = false
        } else {
            // What was read before stays, and cannot be changed.
            message = settingsText(line: .providerSetupUnreadable).render()
        }
    }

    public func add(_ addition: Addition) {
        guard addition.enabled else { return }
        mutate { [service = addition.service] registry in
            (try providerRegistryCreate(registry: registry, service: service, id: UUID().uuidString.lowercased()), [])
        }
    }

    /// Moves an instance by `delta` places. It stays there while that is saved.
    public func move(_ id: String, by delta: Int) {
        guard let from = rows?.firstIndex(where: { $0.id == id }) else { return }
        let to = from + delta
        guard actions, var moved = rows, moved.indices.contains(to), from != to else { return }
        moved.insert(moved.remove(at: from), at: to)
        let order = moved.map(\.id)
        let before = rows
        rows = moved
        mutate { registry in (try providerRegistryReorderShown(registry: registry, order: order), []) } refused: { self.rows = before }
    }

    /// Deletes an instance with its streams and its account.
    public func delete(_ id: String) {
        mutate(of: id) { registry in
            let removal = try providerRegistryRemove(registry: registry, id: id)
            return (removal.registry, removal.records)
        }
    }

    /// Waits for an accepted change.
    func settled() async { await change?.value }

    private func mutate(
        of id: String = "", _ make: @escaping @Sendable (ProviderRegistry) throws -> (ProviderRegistry, [InstanceRecord]),
        refused: @escaping @MainActor () -> Void = {}
    ) {
        guard actions else { return }
        changing = true
        change = Task {
            do {
                let (registry, unused) = try await records.changeProviders(make)
                await forget(unused, of: id)
                show(registry)
                message = nil
            } catch {
                refused()
                message = settingsText(line: .providerSetupUnchanged).render()
            }
            changing = false
        }
    }

    /// What a deleted instance leaves does not outlive it. The setup is saved
    /// by now, so a record that cannot be deleted is one nothing reads.
    private func forget(_ unused: [InstanceRecord], of id: String) async {
        for record in unused {
            switch record {
            case .streamList: try? await records.delete(.streamList(id))
            case .twitchGrant:
                let account = await accounts.account(id)
                // It also asks Twitch to revoke the token, which may take long.
                Task { _ = await account.forget() }
            // Its sign-in page's remembered login goes too, as on desktop.
            case .abemaGrant:
                try? await AbemaGrantStore(instance: id, records: records).delete()
                await clearSignIn(id)
            case .textSettings: await translation?.forget(id)
            }
        }
    }

    private func show(_ registry: ProviderRegistry) {
        rows = registry.instances.compactMap { instance in
            guard serviceTitle(service: instance.service) != nil else { return nil }
            let primary = instance.names.primary
            return Row(
                id: instance.id, name: instance.inlineName, primary: primary, route: instance.routeTitle,
                action: settingsText(line: .configureProvider(name: primary)).render(), service: instance.service)
        }
    }
}
